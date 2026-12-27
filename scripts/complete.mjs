import { request as httpsRequest } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const COMPLETION_TIMEOUT_MS = 60 * 60 * 1000;

const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_PLAN_TIMEOUT_MS = 30_000;
const DEFAULT_LONG_WAIT_MS = 15_000;
const DEFAULT_DETACHED_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_TRANSIENT_ERRORS = 4;
const MAX_RETRY_AFTER_MS = 30_000;
const MAX_PLAN_BODY_BYTES = 256 * 1024;

const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const ALLOWED_ERROR_CODES = new Set([
  "task_not_active",
  "conflict",
  "invalid_request",
  "not_found",
  "unavailable",
  "forbidden",
]);
const ALLOWED_TASK_STATUSES = new Set([
  "pending",
  "dispatching",
  "dispatched",
  "running",
  "failed",
  "succeeded",
  "canceled",
]);
const ACTIVE_TASK_STATUSES = new Set(["pending", "dispatching", "dispatched", "running"]);

function headerValue(headers, name) {
  if (!headers) return "";
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(raw)) return String(raw[0] ?? "").trim();
  return typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : "";
}

function safeErrorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return /^[A-Z0-9_]{2,32}$/.test(code) ? code : "";
}

function formatStatusError(statusCode, headers) {
  const details = [];
  const code = headerValue(headers, "x-mybuddy-error-code");
  if (ALLOWED_ERROR_CODES.has(code)) details.push(code);
  const status = headerValue(headers, "x-mybuddy-task-status");
  if (ALLOWED_TASK_STATUSES.has(status)) details.push(`task=${status}`);
  const requestId = headerValue(headers, "x-request-id");
  if (/^[A-Za-z0-9_-]{1,128}$/.test(requestId)) details.push(`request=${requestId}`);
  return details.length
    ? `task completion callback failed (${statusCode}; ${details.join("; ")})`
    : `task completion callback failed (${statusCode})`;
}

function parseRetryAfterMs(headers, fallbackMs) {
  const raw = headerValue(headers, "retry-after");
  if (!/^\d{1,4}$/.test(raw)) return fallbackMs;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 1) return fallbackMs;
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}

function sendHttps({ url, method, headers, body = "", timeoutMs, collectBody = false, request = httpsRequest }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const req = request(url, { method, headers }, (res) => {
      const chunks = [];
      let totalBytes = 0;
      let overflowed = false;
      res.on("error", (err) => finish({ kind: "interrupted", code: safeErrorCode(err) }));
      if (collectBody) {
        res.on("data", (chunk) => {
          if (overflowed) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_PLAN_BODY_BYTES) {
            overflowed = true;
            chunks.length = 0;
            return;
          }
          chunks.push(buf);
        });
      }
      res.on("end", () => {
        finish(null, {
          statusCode: res.statusCode,
          headers: res.headers || {},
          body: collectBody && !overflowed ? Buffer.concat(chunks).toString("utf8") : "",
        });
      });
      if (!collectBody) res.resume();
    });
    req.on("error", (err) => finish({ kind: "connection", code: safeErrorCode(err) }));
    timer = setTimeout(() => {
      finish({ kind: "timeout", code: "ETIMEDOUT" });
      req.destroy();
    }, Math.max(1, timeoutMs));
    if (body) req.end(body);
    else req.end();
  });
}

async function probeTaskState({ planUrl, taskId, secret, attempt, timeoutMs, request }) {
  let response;
  try {
    response = await sendHttps({
      url: planUrl,
      method: "GET",
      headers: { Authorization: `Bearer ${secret}`, Accept: "application/json" },
      timeoutMs,
      collectBody: true,
      request,
    });
  } catch {
    return { outcome: "unavailable" };
  }
  if (response.statusCode >= 300 && response.statusCode < 400) {
    return { outcome: "fatal", error: new Error(`task state probe redirected (${response.statusCode})`) };
  }
  if ([400, 401, 403, 404].includes(response.statusCode)) {
    return { outcome: "fatal", error: new Error(`task state probe failed (${response.statusCode})`) };
  }
  if (response.statusCode !== 200) {
    return { outcome: "unavailable" };
  }
  let plan;
  try {
    plan = JSON.parse(response.body);
  } catch {
    return { outcome: "unavailable" };
  }
  if (plan?.taskId !== taskId) {
    return { outcome: "unavailable" };
  }
  const serverAttempt = headerValue(response.headers, "x-mybuddy-task-attempt");
  if (attempt && serverAttempt && serverAttempt !== String(attempt)) {
    return {
      outcome: "fatal",
      error: new Error(`task completion callback aborted (task_not_active; attempt=${serverAttempt})`),
    };
  }
  const status = headerValue(response.headers, "x-mybuddy-task-status");
  if (!ALLOWED_TASK_STATUSES.has(status)) {
    return { outcome: "unknown" };
  }
  return { outcome: "known", status, attempt: serverAttempt };
}

function classifyProbedStatus(status, succeeded) {
  if (succeeded && status === "succeeded") return { state: "ready_to_confirm" };
  if (!succeeded && status === "failed") return { state: "ready_to_confirm" };
  if (!ACTIVE_TASK_STATUSES.has(status)) {
    return {
      state: "fatal",
      error: new Error(`task completion callback aborted (task_not_active; task=${status})`),
    };
  }
  return { state: "active" };
}

async function waitForDetachedCompletion({
  planUrl,
  taskId,
  secret,
  attempt,
  succeeded,
  deadline,
  graceMs,
  planTimeoutMs,
  pollIntervalMs,
  request,
  wait,
  now,
  log,
  elapsedSec,
  detail,
}) {
  const graceDeadline = Math.min(deadline, now() + Math.max(0, graceMs));
  let announced = false;
  let unavailableStreak = 0;

  while (true) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      return { state: "fatal", error: new Error("task completion callback timed out") };
    }
    const probe = await probeTaskState({
      planUrl,
      taskId,
      secret,
      attempt,
      timeoutMs: Math.min(planTimeoutMs, remainingMs),
      request,
    });
    if (probe.outcome === "fatal") {
      return { state: "fatal", error: probe.error };
    }
    if (probe.outcome === "unknown") {
      return { state: "retry" };
    }
    if (probe.outcome === "known") {
      unavailableStreak = 0;
      const classification = classifyProbedStatus(probe.status, succeeded);
      if (classification.state !== "active") {
        return classification;
      }
    } else {
      unavailableStreak += 1;
      if (graceMs <= 0 || unavailableStreak >= 3) {
        return { state: "retry" };
      }
    }
    const graceRemainingMs = graceDeadline - now();
    if (graceRemainingMs <= 0) {
      return { state: "retry" };
    }
    if (!announced) {
      announced = true;
      log(`Task completion interrupted after ${elapsedSec}s (${detail}); polling task state while Update Server finishes archiving`);
    }
    await wait(Math.min(pollIntervalMs, graceRemainingMs));
  }
}

async function runCompleteTask({
  completeUrl,
  planUrl,
  taskId,
  secret,
  succeeded,
  headers,
  body,
  attempt,
  timeoutMs,
  requestTimeoutMs,
  planTimeoutMs,
  pollIntervalMs,
  retryDelayMs,
  longWaitMs,
  detachedGraceMs,
  maxTransientErrors,
  request,
  wait,
  now,
  log,
}) {
  const deadline = now() + timeoutMs;
  let transientErrors = 0;
  let hadDetachedAttempt = false;
  let confirmedConflictRetry = false;

  while (true) {
    const remainingMs = deadline - now();
    if (remainingMs <= 0) {
      throw new Error("task completion callback timed out");
    }

    const attemptStartedAt = now();
    let result = null;
    let transportErr = null;
    try {
      result = await sendHttps({
        url: completeUrl,
        method: "POST",
        headers,
        body,
        timeoutMs: Math.min(requestTimeoutMs, remainingMs),
        collectBody: false,
        request,
      });
    } catch (err) {
      transportErr = err;
    }
    const attemptElapsedMs = Math.max(0, now() - attemptStartedAt);

    if (result && result.statusCode >= 200 && result.statusCode < 300 && result.statusCode !== 202) {
      return;
    }

    if (result && result.statusCode === 202) {
      transientErrors = 0;
      const delayMs = parseRetryAfterMs(result.headers, pollIntervalMs);
      const leftMs = deadline - now();
      if (leftMs <= 0) {
        throw new Error("task completion callback timed out");
      }
      log(`Update Server is still archiving release artifacts; re-checking completion in ${Math.max(1, Math.round(delayMs / 1000))}s`);
      await wait(Math.min(delayMs, leftMs));
      continue;
    }

    if (result && !TRANSIENT_STATUSES.has(result.statusCode)) {
      // On an older server without single-flight deduplication, a retried
      // completion can race with the detached first attempt committing
      // succeeded and receive 409 from optimistic locking. Confirm via /plan
      // once before failing closed.
      if (result.statusCode === 409 && succeeded && hadDetachedAttempt && !confirmedConflictRetry && deadline - now() > 0) {
        confirmedConflictRetry = true;
        const probe = await probeTaskState({
          planUrl,
          taskId,
          secret,
          attempt,
          timeoutMs: Math.min(planTimeoutMs, deadline - now()),
          request,
        });
        if (probe.outcome === "known" && probe.status === "succeeded") {
          continue;
        }
      }
      throw new Error(formatStatusError(result.statusCode, result.headers));
    }

    if (transportErr?.kind === "timeout" && deadline - now() <= 0) {
      throw new Error("task completion callback timed out");
    }

    transientErrors += 1;
    const failureError = result
      ? new Error(formatStatusError(result.statusCode, result.headers))
      : transportErr?.kind === "timeout"
        ? new Error("task completion callback timed out")
        : transportErr?.kind === "interrupted"
          ? new Error(`task completion response interrupted${transportErr.code ? ` (${transportErr.code})` : ""}`)
          : new Error(`task completion connection failed${transportErr?.code ? ` (${transportErr.code})` : ""}`);

    const mayBeDetached = !result || result.statusCode === 502 || result.statusCode === 504 || result.statusCode === 408;
    if (mayBeDetached) {
      hadDetachedAttempt = true;
    }
    if (mayBeDetached && deadline - now() > 0) {
      const recovery = await waitForDetachedCompletion({
        planUrl,
        taskId,
        secret,
        attempt,
        succeeded,
        deadline,
        graceMs: attemptElapsedMs >= longWaitMs ? detachedGraceMs : 0,
        planTimeoutMs,
        pollIntervalMs,
        request,
        wait,
        now,
        log,
        elapsedSec: Math.round(attemptElapsedMs / 1000),
        detail: result ? `HTTP ${result.statusCode}` : (transportErr?.code || transportErr?.kind || "connection error"),
      });
      if (recovery.state === "fatal") {
        throw recovery.error;
      }
      if (recovery.state === "ready_to_confirm") {
        transientErrors = Math.max(0, transientErrors - 1);
        continue;
      }
    }

    if (transientErrors >= maxTransientErrors) {
      throw failureError;
    }

    const backoffMs = result
      ? parseRetryAfterMs(result.headers, retryDelayMs * transientErrors)
      : retryDelayMs * transientErrors;
    const leftMs = deadline - now();
    if (leftMs <= 0) {
      throw new Error("task completion callback timed out");
    }
    log(`Retrying task completion callback, attempt ${transientErrors + 1}/${maxTransientErrors} (${failureError.message})`);
    await wait(Math.min(backoffMs, leftMs));
  }
}

// Release registration verifies archived installers inside OSS before committing
// the task. Opt into bounded async 202 polling so ingress timeouts cannot cut
// long-running multi-platform bundles, while falling back to task-state polling
// if an older server or intermediate proxy drops the connection mid-archival.
export function completeTask({
  base,
  taskId,
  secret,
  succeeded,
  coreVerified = false,
  runnerRetryable = false,
  platformRetry = false,
  reason = "",
  attempt = "",
  timeoutMs = COMPLETION_TIMEOUT_MS,
  requestTimeoutMs = COMPLETION_TIMEOUT_MS,
  planTimeoutMs = DEFAULT_PLAN_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  longWaitMs = DEFAULT_LONG_WAIT_MS,
  detachedGraceMs = DEFAULT_DETACHED_GRACE_MS,
  maxTransientErrors = DEFAULT_MAX_TRANSIENT_ERRORS,
  request = httpsRequest,
  wait = delay,
  now = Date.now,
  log = console.log,
}) {
  let origin;
  try {
    origin = new URL(base);
  } catch {
    throw new Error("invalid completion configuration");
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash ||
    !/^bt_[a-f0-9]{24}$/.test(taskId) ||
    !secret ||
    typeof succeeded !== "boolean" ||
    typeof coreVerified !== "boolean" ||
    typeof runnerRetryable !== "boolean" ||
    typeof platformRetry !== "boolean"
  ) {
    throw new Error("invalid completion configuration");
  }
  const completeUrl = new URL(`/releases/ci/v1/tasks/${taskId}/complete`, origin);
  const planUrl = new URL(`/releases/ci/v1/tasks/${taskId}/plan`, origin);
  const body = JSON.stringify({ succeeded, reason: succeeded ? "" : reason.slice(0, 1000) });
  const headers = {
    Authorization: `Bearer ${secret}`,
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    "X-MyBuddy-Complete-Async": "1",
    ...(coreVerified ? { "X-MyBuddy-Core-Verified": "true" } : {}),
    ...(!succeeded && runnerRetryable ? { "X-MyBuddy-Runner-Retryable": "true" } : {}),
    ...(!succeeded && platformRetry ? { "X-MyBuddy-Platform-Retry": "true" } : {}),
    ...(attempt ? { "X-MyBuddy-Task-Attempt": String(attempt) } : {}),
  };
  return runCompleteTask({
    completeUrl,
    planUrl,
    taskId,
    secret,
    succeeded,
    headers,
    body,
    attempt,
    timeoutMs,
    requestTimeoutMs,
    planTimeoutMs,
    pollIntervalMs,
    retryDelayMs,
    longWaitMs,
    detachedGraceMs,
    maxTransientErrors,
    request,
    wait,
    now,
    log,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await completeTask({
    base: process.env.UPDATE_SERVER_URL || "",
    taskId: process.env.TASK_ID || "",
    secret: process.env.MYBUDDY_BUILD_SECRET || "",
    succeeded: process.argv[2] === "true",
    reason: process.argv[3] || "GitHub Actions build failed",
    coreVerified: process.argv[4] === "true",
    runnerRetryable: process.env.RUNNER_RETRYABLE === "true",
    platformRetry: process.env.PLATFORM_RETRY === "true",
    attempt: process.env.TASK_ATTEMPT || "",
  });
  console.log("Update Server confirmed task completion");
}

import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,18}$/;
const MAX_JOB_PAGES = 5;
const DEFAULT_API_BASE = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 15_000;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

const RUNNER_NOT_ACQUIRED_RE = /the job was not acquired by runner of type hosted/i;
const MANUAL_CANCEL_RE = /the run was canceled by\b/i;
const CONCURRENCY_CANCEL_RE = /canceling since a higher priority/i;
const OPERATION_CANCELED_RE = /the operation was canceled/i;

function normalizeApiBase(rawBase) {
  let origin;
  try {
    origin = new URL(rawBase || DEFAULT_API_BASE);
  } catch {
    throw new Error("invalid GitHub API base URL");
  }
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.search ||
    origin.hash
  ) {
    throw new Error("invalid GitHub API base URL");
  }
  return origin.toString().replace(/\/+$/, "");
}

function validateRunTarget({ apiBase, repository, runId, runAttempt }) {
  const base = normalizeApiBase(apiBase);
  const repo = String(repository || "").trim();
  const id = String(runId || "").trim();
  const attempt = String(runAttempt || "").trim();
  if (!REPO_RE.test(repo)) throw new Error("invalid GitHub repository");
  if (!POSITIVE_INT_RE.test(id)) throw new Error("invalid workflow run ID");
  if (!POSITIVE_INT_RE.test(attempt)) throw new Error("invalid workflow run attempt");
  return { base, repo, id, attempt };
}

function githubHeaders(token) {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function fetchJsonWithRetry(url, { method = "GET", token = "", fetchImpl = fetch, wait = delay, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: githubHeaders(token),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastError = new Error(`GitHub API request failed (${error?.name || "network"})`);
      if (attempt < 2) {
        await wait(1_000 * attempt);
        continue;
      }
      throw lastError;
    }

    if (response.status >= 200 && response.status < 300) {
      if (response.status === 204 || method === "POST") {
        await response.body?.cancel?.().catch(() => {});
        return { status: response.status, body: null };
      }
      const body = await response.json().catch(() => {
        throw new Error("GitHub API returned invalid JSON");
      });
      return { status: response.status, body };
    }

    await response.body?.cancel?.().catch(() => {});
    lastError = new Error(`GitHub API returned HTTP ${response.status}`);
    if (TRANSIENT_STATUSES.has(response.status) && attempt < 2) {
      await wait(1_000 * attempt);
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

function isCandidateUnacquiredJob(job) {
  if (!job || job.conclusion !== "cancelled") return false;
  const hasRunner = typeof job.runner_name === "string" && job.runner_name.trim() !== "";
  const hasSteps = Array.isArray(job.steps) && job.steps.length > 0;
  return !hasRunner && !hasSteps;
}

function formatAcquiredFailureReason(acquiredFailures) {
  const labels = [];
  const seen = new Set();
  for (const item of acquiredFailures) {
    const label = item.labels.length > 0 ? item.labels.join("/") : item.name;
    if (label && !seen.has(label)) {
      seen.add(label);
      labels.push(label);
    }
  }
  const targetList = labels.length > 0 ? labels.join(", ") : "hosted-runner";
  const detail = acquiredFailures[0]?.message || "The job was not acquired by Runner of type hosted even after multiple attempts";
  return `runner_unavailable: ${targetList} (${detail})`.replace(/[\r\n]+/g, " ").slice(0, 300);
}

/**
 * Strictly determines whether a workflow run attempt failed exclusively because
 * GitHub hosted runner allocation timed out ("not acquired by Runner of type
 * hosted"), while rejecting manual cancellations, concurrency cancellations,
 * partial/in-progress states, and real build/test failures. Managed builds can
 * also retry failed and timed-out jobs, provided every cancellation is explained.
 */
export function classifyJobsAndAnnotations({ jobs, annotationsByJobId = new Map(), excludeJobName = "" }) {
  if (!Array.isArray(jobs)) {
    return { retryable: false, summary: "invalid_jobs", reason: "", acquiredFailures: [] };
  }
  const excluded = String(excludeJobName || "").trim();
  const relevantJobs = excluded ? jobs.filter((job) => job?.name !== excluded) : jobs;
  if (relevantJobs.length === 0) {
    return { retryable: false, summary: "no_jobs", reason: "", acquiredFailures: [] };
  }

  const acquiredFailures = [];
  let hasBuildFailure = false;
  for (const job of relevantJobs) {
    if (!job || job.status !== "completed") {
      return { retryable: false, summary: "incomplete_job", reason: "", acquiredFailures: [] };
    }
    if (job.conclusion === "success" || job.conclusion === "skipped") {
      continue;
    }
    if (job.conclusion === "failure" || job.conclusion === "timed_out") {
      hasBuildFailure = true;
      continue;
    }
    if (job.conclusion !== "cancelled") {
      return { retryable: false, summary: "non_runner_failure", reason: "", acquiredFailures: [] };
    }
    if (!isCandidateUnacquiredJob(job)) {
      return { retryable: false, summary: "cancelled_after_start", reason: "", acquiredFailures: [] };
    }

    const annotations = annotationsByJobId.get(job.id);
    if (!Array.isArray(annotations) || annotations.length === 0) {
      return { retryable: false, summary: "missing_annotations", reason: "", acquiredFailures: [] };
    }

    let matchedNotAcquired = "";
    for (const annotation of annotations) {
      const message = typeof annotation?.message === "string" ? annotation.message.trim() : "";
      if (!message) continue;
      if (MANUAL_CANCEL_RE.test(message)) {
        return { retryable: false, summary: "manual_cancel", reason: "", acquiredFailures: [] };
      }
      if (CONCURRENCY_CANCEL_RE.test(message)) {
        return { retryable: false, summary: "concurrency_cancel", reason: "", acquiredFailures: [] };
      }
      if (OPERATION_CANCELED_RE.test(message)) {
        return { retryable: false, summary: "operation_canceled", reason: "", acquiredFailures: [] };
      }
      if (!matchedNotAcquired && RUNNER_NOT_ACQUIRED_RE.test(message)) {
        matchedNotAcquired = message;
      }
    }

    if (!matchedNotAcquired) {
      return { retryable: false, summary: "cancelled_without_runner_acquisition_error", reason: "", acquiredFailures: [] };
    }

    acquiredFailures.push({
      id: job.id,
      name: String(job.name || ""),
      labels: Array.isArray(job.labels) ? job.labels.map((item) => String(item)) : [],
      message: matchedNotAcquired,
    });
  }

  if (hasBuildFailure) {
    return { retryable: false, platformRetryable: true, summary: "non_runner_failure", reason: "", acquiredFailures };
  }
  if (acquiredFailures.length === 0) {
    return { retryable: false, summary: "no_runner_acquisition_failure", reason: "", acquiredFailures: [] };
  }

  return {
    retryable: true,
    platformRetryable: true,
    summary: "runner_not_acquired",
    reason: formatAcquiredFailureReason(acquiredFailures),
    acquiredFailures,
  };
}

export async function classifyWorkflowRunFailure({
  apiBase = DEFAULT_API_BASE,
  repository,
  runId,
  runAttempt,
  token = "",
  excludeJobName = "",
  fetchImpl = fetch,
  wait = delay,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  let target;
  try {
    target = validateRunTarget({ apiBase, repository, runId, runAttempt });
  } catch (error) {
    return { retryable: false, summary: "invalid_config", reason: "", acquiredFailures: [], error: error.message };
  }

  const jobs = [];
  let totalCount = null;
  try {
    for (let page = 1; page <= MAX_JOB_PAGES; page += 1) {
      const url = `${target.base}/repos/${target.repo}/actions/runs/${target.id}/attempts/${target.attempt}/jobs?per_page=100&page=${page}`;
      const { body } = await fetchJsonWithRetry(url, { token, fetchImpl, wait, timeoutMs });
      const pageJobs = Array.isArray(body?.jobs) ? body.jobs : null;
      if (!pageJobs) {
        return { retryable: false, summary: "invalid_jobs_payload", reason: "", acquiredFailures: [] };
      }
      if (typeof body.total_count === "number") totalCount = body.total_count;
      jobs.push(...pageJobs);
      if (pageJobs.length < 100 || (totalCount !== null && jobs.length >= totalCount)) {
        break;
      }
    }
  } catch (error) {
    return { retryable: false, summary: "api_error", reason: "", acquiredFailures: [], error: error.message };
  }

  if (totalCount !== null && jobs.length < totalCount) {
    return { retryable: false, summary: "incomplete_job_listing", reason: "", acquiredFailures: [] };
  }

  const excluded = String(excludeJobName || "").trim();
  const relevantJobs = excluded ? jobs.filter((job) => job?.name !== excluded) : jobs;
  const candidateJobs = [];
  for (const job of relevantJobs) {
    if (!job || job.status !== "completed") {
      return { retryable: false, summary: "incomplete_job", reason: "", acquiredFailures: [] };
    }
    if (["success", "skipped", "failure", "timed_out"].includes(job.conclusion)) {
      continue;
    }
    if (job.conclusion !== "cancelled") {
      return { retryable: false, summary: "non_runner_failure", reason: "", acquiredFailures: [] };
    }
    if (!isCandidateUnacquiredJob(job)) {
      return { retryable: false, summary: "cancelled_after_start", reason: "", acquiredFailures: [] };
    }
    if (!Number.isSafeInteger(job.id) || job.id <= 0) {
      return { retryable: false, summary: "invalid_job_id", reason: "", acquiredFailures: [] };
    }
    candidateJobs.push(job);
  }

  const annotationsByJobId = new Map();
  try {
    for (const job of candidateJobs) {
      const url = `${target.base}/repos/${target.repo}/check-runs/${job.id}/annotations?per_page=50`;
      const { body } = await fetchJsonWithRetry(url, { token, fetchImpl, wait, timeoutMs });
      if (!Array.isArray(body)) {
        return { retryable: false, summary: "invalid_annotations_payload", reason: "", acquiredFailures: [] };
      }
      annotationsByJobId.set(job.id, body);
    }
  } catch (error) {
    return { retryable: false, summary: "api_error", reason: "", acquiredFailures: [], error: error.message };
  }

  return classifyJobsAndAnnotations({ jobs, annotationsByJobId, excludeJobName });
}

export async function rerunFailedJobs({
  apiBase = DEFAULT_API_BASE,
  repository,
  runId,
  token,
  backoffMs = 0,
  fetchImpl = fetch,
  wait = delay,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const base = normalizeApiBase(apiBase);
  const repo = String(repository || "").trim();
  const id = String(runId || "").trim();
  if (!REPO_RE.test(repo)) throw new Error("invalid GitHub repository");
  if (!POSITIVE_INT_RE.test(id)) throw new Error("invalid workflow run ID");
  if (!token) throw new Error("GitHub token is required to rerun failed jobs");

  if (backoffMs > 0) {
    await wait(backoffMs);
  }
  const url = `${base}/repos/${repo}/actions/runs/${id}/rerun-failed-jobs`;
  await fetchJsonWithRetry(url, { method: "POST", token, fetchImpl, wait, timeoutMs });
}

function writeGitHubOutput(outputPath, values) {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([key, value]) => {
    const clean = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
    return `${key}=${clean}\n`;
  });
  appendFileSync(outputPath, lines.join(""));
}

function parseCliArgs(argv) {
  let excludeJobName = "";
  let rerunIfRetryable = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--exclude-job" && i + 1 < argv.length) {
      excludeJobName = argv[i + 1];
      i += 1;
    } else if (arg === "--rerun-if-retryable") {
      rerunIfRetryable = true;
    }
  }
  return { excludeJobName, rerunIfRetryable };
}

async function main() {
  const { excludeJobName, rerunIfRetryable } = parseCliArgs(process.argv.slice(2));
  const apiBase = process.env.GITHUB_API_URL || DEFAULT_API_BASE;
  const repository = process.env.GITHUB_REPOSITORY || "";
  const runId = process.env.TARGET_RUN_ID || process.env.GITHUB_RUN_ID || "";
  const runAttempt = process.env.TARGET_RUN_ATTEMPT || process.env.GITHUB_RUN_ATTEMPT || "1";
  const token = process.env.GITHUB_TOKEN || "";

  const result = await classifyWorkflowRunFailure({
    apiBase,
    repository,
    runId,
    runAttempt,
    token,
    excludeJobName,
  });

  writeGitHubOutput(process.env.GITHUB_OUTPUT, {
    retryable: result.retryable ? "true" : "false",
    platform_retryable: result.platformRetryable ? "true" : "false",
    summary: result.summary,
    reason: result.reason,
  });

  console.log(
    `Runner failure classification: retryable=${result.retryable} summary=${result.summary}` +
      (result.reason ? ` reason=${result.reason}` : "") +
      (result.error ? ` error=${result.error}` : ""),
  );

  if (rerunIfRetryable && result.retryable) {
    const baseSeconds = Number(process.env.BACKOFF_SECONDS || "120");
    const attemptNumber = Math.max(1, Number(runAttempt) || 1);
    const waitSeconds = Number.isFinite(baseSeconds) && baseSeconds >= 0
      ? Math.min(300, Math.round(baseSeconds * attemptNumber))
      : 120;
    console.log(`Waiting ${waitSeconds}s before requesting rerun-failed-jobs for run ${runId} (attempt ${runAttempt})`);
    await rerunFailedJobs({
      apiBase,
      repository,
      runId,
      token,
      backoffMs: waitSeconds * 1000,
    });
    console.log(`Requested rerun-failed-jobs for run ${runId}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

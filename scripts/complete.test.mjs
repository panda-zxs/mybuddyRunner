import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";
import { completeTask, COMPLETION_TIMEOUT_MS } from "./complete.mjs";

const config = { base: "https://updates.example.test", taskId: `bt_${"a".repeat(24)}`, secret: "test-secret", succeeded: true };

function responder(statusCode, delay = 0, headers = {}, body = "{}") {
  const calls = [];
  const request = (url, options, callback) => {
    const req = new EventEmitter();
    let responseTimer;
    req.destroy = () => {
      clearTimeout(responseTimer);
      req.emit("error", Object.assign(new Error("socket closed"), { code: "ECONNRESET" }));
    };
    req.end = (requestBody = "") => {
      calls.push({ url: url.toString(), options, body: requestBody });
      responseTimer = setTimeout(() => {
        const res = Readable.from([body]);
        res.statusCode = statusCode;
        res.headers = headers;
        callback(res);
      }, delay);
    };
    return req;
  };
  return { request, calls };
}

function scriptedRequest(handler) {
  const calls = [];
  const request = (url, options, callback) => {
    const req = new EventEmitter();
    let destroyed = false;
    req.destroy = () => {
      destroyed = true;
    };
    req.end = (requestBody = "") => {
      const call = { url: url.toString(), method: options.method, options, body: requestBody };
      calls.push(call);
      queueMicrotask(() => {
        if (destroyed) return;
        const step = handler(call, calls.length);
        if (step.error) {
          req.emit("error", step.error);
          return;
        }
        const res = Readable.from([step.body ?? "{}"]);
        res.statusCode = step.statusCode;
        res.headers = step.headers || {};
        callback(res);
      });
    };
    return req;
  };
  return { request, calls };
}

test("waits for delayed release registration and sends the exact authenticated result", async () => {
  const mock = responder(200, 30);
  await completeTask({ ...config, request: mock.request, timeoutMs: 500, log: () => {} });
  assert.equal(COMPLETION_TIMEOUT_MS, 3600000);
  assert.equal(mock.calls[0].options.headers.Authorization, "Bearer test-secret");
  assert.equal(mock.calls[0].options.headers["X-MyBuddy-Complete-Async"], "1");
  assert.equal(mock.calls[0].options.headers["X-MyBuddy-Core-Verified"], undefined);
  assert.deepEqual(JSON.parse(mock.calls[0].body), { succeeded: true, reason: "" });

  const failedWithVerifiedCore = responder(200);
  await completeTask({
    ...config,
    succeeded: false,
    coreVerified: true,
    reason: "desktop failed",
    attempt: "3",
    request: failedWithVerifiedCore.request,
    log: () => {},
  });
  assert.equal(failedWithVerifiedCore.calls[0].options.headers["X-MyBuddy-Core-Verified"], "true");
  assert.equal(failedWithVerifiedCore.calls[0].options.headers["X-MyBuddy-Runner-Retryable"], undefined);
  assert.equal(failedWithVerifiedCore.calls[0].options.headers["X-MyBuddy-Platform-Retry"], undefined);
  assert.equal(failedWithVerifiedCore.calls[0].options.headers["X-MyBuddy-Task-Attempt"], "3");
  assert.deepEqual(JSON.parse(failedWithVerifiedCore.calls[0].body), { succeeded: false, reason: "desktop failed" });

  const retryableRunnerDrop = responder(200);
  await completeTask({
    ...config,
    succeeded: false,
    coreVerified: true,
    runnerRetryable: true,
    platformRetry: true,
    reason: "runner_unavailable: macos-26",
    attempt: "1",
    request: retryableRunnerDrop.request,
    log: () => {},
  });
  assert.equal(retryableRunnerDrop.calls[0].options.headers["X-MyBuddy-Runner-Retryable"], "true");
  assert.equal(retryableRunnerDrop.calls[0].options.headers["X-MyBuddy-Platform-Retry"], "true");
  assert.deepEqual(JSON.parse(retryableRunnerDrop.calls[0].body), { succeeded: false, reason: "runner_unavailable: macos-26" });

  const succeededIgnoresRetryable = responder(200);
  await completeTask({
    ...config,
    succeeded: true,
    runnerRetryable: true,
    platformRetry: true,
    request: succeededIgnoresRetryable.request,
    log: () => {},
  });
  assert.equal(succeededIgnoresRetryable.calls[0].options.headers["X-MyBuddy-Runner-Retryable"], undefined);
  assert.equal(succeededIgnoresRetryable.calls[0].options.headers["X-MyBuddy-Platform-Retry"], undefined);
});

test("verification failures request platform retry without promoting the uploaded Core", async () => {
  const mock = responder(200);
  await completeTask({ ...config, succeeded: false, platformRetry: true, attempt: "2", request: mock.request, log: () => {} });
  const headers = mock.calls[0].options.headers;
  assert.equal(headers.Authorization, "Bearer test-secret");
  assert.equal(headers["X-MyBuddy-Task-Attempt"], "2");
  assert.equal(headers["X-MyBuddy-Platform-Retry"], "true");
  assert.equal(headers["X-MyBuddy-Core-Verified"], undefined);
  assert.equal(headers["X-MyBuddy-Runner-Retryable"], undefined);
  assert.throws(() => completeTask({ ...config, platformRetry: "true", request: mock.request }), /invalid completion/);
});

test("polls 202 Accepted asynchronously using bounded Retry-After until 200 OK", async () => {
  const sleeps = [];
  let completeCalls = 0;
  const mock = scriptedRequest((call) => {
    assert.equal(call.method, "POST");
    assert.equal(call.options.headers["X-MyBuddy-Complete-Async"], "1");
    completeCalls += 1;
    if (completeCalls < 3) {
      return {
        statusCode: 202,
        headers: {
          "retry-after": completeCalls === 1 ? "7" : "90",
          "x-mybuddy-completion-state": "running",
          "x-mybuddy-task-status": "running",
        },
      };
    }
    return { statusCode: 200, headers: { "x-mybuddy-task-status": "succeeded" } };
  });

  await completeTask({
    ...config,
    request: mock.request,
    wait: async (ms) => { sleeps.push(ms); },
    log: () => {},
  });
  assert.equal(completeCalls, 3);
  assert.deepEqual(sleeps, [7000, 30000]);
});

test("recovers from an ingress socket hang up on a legacy server by polling task state before confirming", async () => {
  let clock = 0;
  let postCount = 0;
  let planCount = 0;
  const mock = scriptedRequest((call) => {
    if (call.method === "POST") {
      postCount += 1;
      if (postCount === 1) {
        // Simulate a 180s ingress disconnect before response headers arrive.
        clock += 180_000;
        return { error: Object.assign(new Error("socket hang up https://secret-host"), { code: "ECONNRESET" }) };
      }
      return { statusCode: 200, headers: { "x-mybuddy-task-status": "succeeded" } };
    }
    assert.equal(call.method, "GET");
    assert.ok(call.url.endsWith(`/releases/ci/v1/tasks/${config.taskId}/plan`));
    assert.equal(call.options.headers.Authorization, "Bearer test-secret");
    planCount += 1;
    return {
      statusCode: 200,
      headers: {
        "x-mybuddy-task-status": planCount < 3 ? "running" : "succeeded",
        "x-mybuddy-task-attempt": "2",
      },
      body: JSON.stringify({ taskId: config.taskId }),
    };
  });

  await completeTask({
    ...config,
    attempt: "2",
    request: mock.request,
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    log: () => {},
  });
  assert.equal(postCount, 2);
  assert.equal(planCount, 3);
});

test("fails closed during disconnect recovery if task attempt changes or task is canceled", async () => {
  let clock = 0;
  for (const [headers, pattern] of [
    [{ "x-mybuddy-task-status": "running", "x-mybuddy-task-attempt": "3" }, /task_not_active; attempt=3/],
    [{ "x-mybuddy-task-status": "canceled", "x-mybuddy-task-attempt": "2" }, /task_not_active; task=canceled/],
    [{ "x-mybuddy-task-status": "failed", "x-mybuddy-task-attempt": "2" }, /task_not_active; task=failed/],
  ]) {
    const mock = scriptedRequest((call) => {
      if (call.method === "POST") {
        clock += 180_000;
        return { error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) };
      }
      return { statusCode: 200, headers, body: JSON.stringify({ taskId: config.taskId }) };
    });
    await assert.rejects(
      completeTask({
        ...config,
        attempt: "2",
        request: mock.request,
        now: () => clock,
        wait: async (ms) => { clock += ms; },
        log: () => {},
      }),
      pattern,
    );
    assert.equal(mock.calls.filter((c) => c.method === "POST").length, 1);
  }
});

test("recovers when a retried completion hits 409 because the detached first attempt just committed succeeded", async () => {
  let clock = 0;
  let postCount = 0;
  let planCount = 0;
  const mock = scriptedRequest((call) => {
    if (call.method === "POST") {
      postCount += 1;
      if (postCount === 1) {
        clock += 180_000;
        return { error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) };
      }
      if (postCount === 2) {
        return { statusCode: 409, headers: { "x-mybuddy-error-code": "conflict" } };
      }
      return { statusCode: 200, headers: { "x-mybuddy-task-status": "succeeded" } };
    }
    planCount += 1;
    // First grace polls see running until retry fires; post-409 probe sees succeeded.
    const status = postCount >= 2 ? "succeeded" : "running";
    return {
      statusCode: 200,
      headers: { "x-mybuddy-task-status": status, "x-mybuddy-task-attempt": "1" },
      body: JSON.stringify({ taskId: config.taskId }),
    };
  });

  await completeTask({
    ...config,
    attempt: "1",
    detachedGraceMs: 20_000,
    pollIntervalMs: 10_000,
    request: mock.request,
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    log: () => {},
  });
  assert.equal(postCount, 3);
  assert.ok(planCount >= 2);
});

test("rejects redirects and permanent client/conflict failures immediately without forwarding credentials", async () => {
  for (const status of [302, 400, 401, 403, 404, 409]) {
    const mock = responder(status, 0, {
      "x-mybuddy-error-code": status === 409 ? "task_not_active" : "forbidden",
      "x-mybuddy-task-status": "canceled",
      "x-request-id": "req_123",
    }, "sensitive-body-token");
    await assert.rejects(
      completeTask({ ...config, request: mock.request, wait: async () => {}, log: () => {} }),
      (error) => new RegExp(`\\(${status}`).test(error.message) && !error.message.includes("sensitive-body-token") && !error.message.includes(config.secret),
    );
    assert.equal(mock.calls.length, 1);
  }
});

test("retries transient 503 and connection errors up to bounded attempts without leaking native errors", async () => {
  const mock503 = responder(503, 0, { "x-mybuddy-error-code": "unavailable", "x-request-id": "req_503" }, "secret-oss-url");
  await assert.rejects(
    completeTask({ ...config, request: mock503.request, wait: async () => {}, log: () => {} }),
    (error) => /\(503; unavailable; request=req_503\)/.test(error.message) && !error.message.includes("secret-oss-url"),
  );
  assert.equal(mock503.calls.length, 4);

  const mockConn = scriptedRequest((call) => {
    if (call.method === "POST") {
      return { error: Object.assign(new Error("connect ECONNRESET https://secret.example/?token=xyz"), { code: "ECONNRESET" }) };
    }
    return { error: Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" }) };
  });
  await assert.rejects(
    completeTask({ ...config, request: mockConn.request, wait: async () => {}, log: () => {} }),
    (error) => error.message === "task completion connection failed (ECONNRESET)" && !error.message.includes("secret.example") && !error.message.includes("token=xyz"),
  );
  assert.equal(mockConn.calls.filter((c) => c.method === "POST").length, 4);
});

test("aborts a stalled completion request at its deadline", async () => {
  const mock = responder(200, 100);
  await assert.rejects(completeTask({ ...config, request: mock.request, timeoutMs: 10, log: () => {} }), /timed out/);
});

test("rejects an insecure or malformed callback before sending credentials", () => {
  for (const badBase of ["http://updates.example.test", "https://user:pass@updates.example.test", "https://updates.example.test/?q=1", ""]) {
    const mock = responder(200);
    assert.throws(() => completeTask({ ...config, base: badBase, request: mock.request }), /invalid completion/);
    assert.equal(mock.calls.length, 0);
  }
});

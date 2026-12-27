import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyJobsAndAnnotations,
  classifyWorkflowRunFailure,
  rerunFailedJobs,
} from "./classify-runner-failure.mjs";

function jsonResponse(body, status = 200) {
  return {
    status,
    json: async () => body,
    body: { cancel: async () => {} },
  };
}

test("classifies pure hosted runner acquisition timeout as retryable while excluding current complete job", () => {
  const jobs = [
    { id: 1, name: "prepare", status: "completed", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] },
    { id: 2, name: "verify-core", status: "completed", conclusion: "success", runner_name: "GitHub Actions 2", steps: [{}] },
    { id: 3, name: "platforms (darwin-arm64) / core", labels: ["macos-26"], status: "completed", conclusion: "cancelled", runner_name: "", steps: [] },
    { id: 4, name: "platforms (darwin-arm64) / desktop", labels: [], status: "completed", conclusion: "skipped", runner_name: null, steps: [] },
    { id: 5, name: "complete", status: "in_progress", conclusion: null, runner_name: "GitHub Actions 3", steps: [{}] },
  ];
  const annotationsByJobId = new Map([
    [
      3,
      [
        { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" },
        { annotation_level: "notice", message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." },
      ],
    ],
  ]);

  const result = classifyJobsAndAnnotations({ jobs, annotationsByJobId, excludeJobName: "complete" });
  assert.equal(result.retryable, true);
  assert.equal(result.platformRetryable, true);
  assert.equal(result.summary, "runner_not_acquired");
  assert.match(result.reason, /^runner_unavailable: macos-26 \(The job was not acquired by Runner of type hosted/);
  assert.equal(result.acquiredFailures.length, 1);
});

test("rejects manual cancellation even when macos-26 job was still queued with zero steps", () => {
  const jobs = [
    { id: 1, name: "prepare", status: "completed", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] },
    { id: 2, name: "platforms (darwin-arm64) / core", labels: ["macos-26"], status: "completed", conclusion: "cancelled", runner_name: "", steps: [] },
  ];
  const annotationsByJobId = new Map([
    [
      2,
      [
        { annotation_level: "failure", message: "The run was canceled by @pdaz001." },
        { annotation_level: "notice", message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times." },
      ],
    ],
  ]);

  const result = classifyJobsAndAnnotations({ jobs, annotationsByJobId });
  assert.equal(result.retryable, false);
  assert.equal(result.summary, "manual_cancel");
});

test("rejects manual cancellation when another job was cancelled mid-run alongside an unacquired job", () => {
  const jobs = [
    { id: 1, name: "verify-core", status: "completed", conclusion: "cancelled", runner_name: "GitHub Actions 2", steps: [{ name: "test" }] },
    { id: 2, name: "platforms (darwin-arm64) / core", labels: ["macos-26"], status: "completed", conclusion: "cancelled", runner_name: "", steps: [] },
  ];
  const annotationsByJobId = new Map([
    [2, [{ annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" }]],
  ]);

  const result = classifyJobsAndAnnotations({ jobs, annotationsByJobId });
  assert.equal(result.retryable, false);
  assert.equal(result.summary, "cancelled_after_start");
});

test("rejects concurrency cancellation and real build failures", () => {
  const concurrencyResult = classifyJobsAndAnnotations({
    jobs: [{ id: 10, name: "downloads (macos-26)", labels: ["macos-26"], status: "completed", conclusion: "cancelled", runner_name: "", steps: [] }],
    annotationsByJobId: new Map([
      [10, [{ annotation_level: "failure", message: "Canceling since a higher priority waiting request for native-downloads-refs/heads/main exists" }]],
    ]),
  });
  assert.equal(concurrencyResult.retryable, false);
  assert.equal(concurrencyResult.summary, "concurrency_cancel");

  const mixedFailure = classifyJobsAndAnnotations({
    jobs: [
      { id: 11, name: "platforms (darwin-arm64) / core", labels: ["macos-26"], status: "completed", conclusion: "cancelled", runner_name: "", steps: [] },
      { id: 12, name: "platforms (windows-x64) / core", labels: ["windows-2022"], status: "completed", conclusion: "failure", runner_name: "GitHub Actions 9", steps: [{}] },
    ],
    annotationsByJobId: new Map([
      [11, [{ annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" }]],
    ]),
  });
  assert.equal(mixedFailure.retryable, false);
  assert.equal(mixedFailure.platformRetryable, true);
  assert.equal(mixedFailure.summary, "non_runner_failure");
});

test("managed retry distinguishes timeouts and mixed build failures from manual cancellations", async () => {
  const classify = (jobs, message) => classifyWorkflowRunFailure({
    repository: "example/runner", runId: "100", runAttempt: "1",
    fetchImpl: async (url) => url.includes("/attempts/1/jobs")
      ? jsonResponse({ jobs, total_count: jobs.length })
      : jsonResponse([{ message }]),
  });
  const timeout = await classify([{ id: 1, status: "completed", conclusion: "timed_out", steps: [{}] }]);
  assert.equal(timeout.retryable, false);
  assert.equal(timeout.platformRetryable, true);
  const jobs = [
    { id: 1, name: "verify-core", status: "completed", conclusion: "failure", steps: [{}] },
    { id: 2, name: "platforms (darwin-arm64) / core", status: "completed", conclusion: "cancelled", steps: [] },
  ];
  const unavailable = await classify(jobs, "The job was not acquired by Runner of type hosted even after multiple attempts");
  assert.equal(unavailable.retryable, false);
  assert.equal(unavailable.platformRetryable, true);
  for (const reason of ["The run was canceled by @user", "The operation was canceled", "unknown"]) {
    const manual = await classify(jobs, reason);
    assert.equal(manual.retryable, false);
    assert.ok(!manual.platformRetryable);
  }
});

test("fetches attempt jobs and check-run annotations via GitHub API and fails closed on API errors", async () => {
  const calls = [];
  const fetchOk = async (url, options) => {
    calls.push({ url, method: options.method, auth: options.headers.Authorization });
    if (url.includes("/attempts/1/jobs")) {
      return jsonResponse({
        total_count: 2,
        jobs: [
          { id: 101, name: "downloads (windows-2022)", labels: ["windows-2022"], status: "completed", conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] },
          { id: 102, name: "downloads (macos-26)", labels: ["macos-26"], status: "completed", conclusion: "cancelled", runner_name: "", steps: [] },
        ],
      });
    }
    if (url.includes("/check-runs/102/annotations")) {
      return jsonResponse([
        { annotation_level: "failure", message: "The job was not acquired by Runner of type hosted even after multiple attempts" },
      ]);
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const ok = await classifyWorkflowRunFailure({
    apiBase: "https://api.github.com",
    repository: "panda-zxs/mybuddyRunner",
    runId: "51699379797",
    runAttempt: "1",
    token: "ghs_test_token",
    fetchImpl: fetchOk,
    wait: async () => {},
  });
  assert.equal(ok.retryable, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Bearer ghs_test_token");

  const failedApi = await classifyWorkflowRunFailure({
    apiBase: "https://api.github.com",
    repository: "panda-zxs/mybuddyRunner",
    runId: "51699379797",
    runAttempt: "1",
    token: "ghs_secret_value",
    fetchImpl: async () => jsonResponse({}, 403),
    wait: async () => {},
  });
  assert.equal(failedApi.retryable, false);
  assert.equal(failedApi.summary, "api_error");
  assert.ok(!failedApi.error.includes("ghs_secret_value"));
});

test("rerunFailedJobs waits for configured backoff and posts rerun-failed-jobs", async () => {
  const slept = [];
  const calls = [];
  await rerunFailedJobs({
    apiBase: "https://api.github.com",
    repository: "panda-zxs/mybuddyRunner",
    runId: "51699379797",
    token: "ghs_rerun_token",
    backoffMs: 120_000,
    wait: async (ms) => { slept.push(ms); },
    fetchImpl: async (url, options) => {
      calls.push({ url, method: options.method, auth: options.headers.Authorization });
      return jsonResponse(null, 201);
    },
  });
  assert.deepEqual(slept, [120_000]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, "https://api.github.com/repos/panda-zxs/mybuddyRunner/actions/runs/51699379797/rerun-failed-jobs");
  assert.equal(calls[0].auth, "Bearer ghs_rerun_token");
});

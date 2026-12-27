import { downloadWithRetry } from "./download-retry.mjs";
import { appendFileSync, writeFileSync } from "node:fs";
import { matrices, validatePlan, verifyPlanDigest } from "./plan.mjs";
import { assertTaskActive } from "./task-state.mjs";

const base = new URL(process.env.UPDATE_SERVER_URL || "");
if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) throw new Error("UPDATE_SERVER_URL must be an HTTPS origin");
const taskId = process.env.TASK_ID || "";
const secret = process.env.MYBUDDY_BUILD_SECRET || "";
if (!/^bt_[a-f0-9]{24}$/.test(taskId) || !secret) throw new Error("task id or build secret missing");
const { rawPlan, digest, status, attempt } = await downloadWithRetry(new URL(`/releases/ci/v1/tasks/${taskId}/plan`, base), {
  headers: { Authorization: `Bearer ${secret}`, Accept: "application/json" },
}, async (response) => ({
  rawPlan: (await response.text()).trimEnd(),
  digest: response.headers.get("x-mybuddy-plan-sha256"),
  status: response.headers.get("x-mybuddy-task-status"),
  attempt: response.headers.get("x-mybuddy-task-attempt") || "",
}), { timeoutMs: 30_000, totalTimeoutMs: 120_000 });
assertTaskActive(taskId, status);
verifyPlanDigest(rawPlan, digest);
const plan = validatePlan(JSON.parse(rawPlan), taskId);
const result = matrices(plan);
writeFileSync("task-plan.json", JSON.stringify(plan, null, 2) + "\n", { mode: 0o600 });
appendFileSync(process.env.GITHUB_OUTPUT, `source_commit=${plan.sources.desktop?.commit || ""}\ncore_commit=${plan.sources.core?.commit || plan.coreReleaseId || ""}\nmode=${plan.mode}\nchannel=${plan.channel}\ncore_tag=${plan.sources.core?.tag || `v${plan.coreVersion}`}\napplication_version=${plan.applicationVersion || ""}\ndesktop_branch=${result.desktopBranch}\ndesktop_runtime=${result.desktopRuntime}\ncore_needed=${result.coreNeeded}\ncore_verification_needed=${result.coreVerificationNeeded}\ndesktop_needed=${result.desktopNeeded}\nplatform_matrix=${JSON.stringify(result.platforms)}\ntask_attempt=${attempt}\n`);

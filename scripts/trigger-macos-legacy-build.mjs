#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildLegacyDownloadUrl,
  deleteLegacySources,
  getLegacyManifest,
  headLegacyRelease,
  resolveUpdateServerConfig,
  uploadLegacySource,
} from "./legacy-transfer.mjs";
import { normalizeLegacyCoreTag, validateLegacyAppVersion } from "./legacy-set-version.mjs";

const WORKFLOW_FILE = "macos-legacy-build.yml";
const DEFAULT_BRANCH = "feat/macos-legacy-compat";
const DEFAULT_WORKFLOW_REF = "main";
const DEFAULT_POLL_INTERVAL_MS = 15_000;
const RUN_DISCOVERY_TIMEOUT_MS = 120_000;
const RUN_COMPLETION_TIMEOUT_MS = 90 * 60 * 1000;

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const RUNNER_ROOT = resolve(SCRIPT_DIR, "..");

export function loadEnvFile(filePath, targetEnv = process.env) {
  if (!filePath || !existsSync(filePath)) return false;
  const content = readFileSync(filePath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (targetEnv[key] !== undefined && targetEnv[key] !== "") continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    targetEnv[key] = value;
  }
  return true;
}

export function normalizeTargetsInput(raw = "both") {
  const value = String(raw || "both").trim().toLowerCase();
  if (value === "both" || value === "arm64,x64" || value === "x64,arm64" || value === "darwin-arm64,darwin-x64") {
    return { workflowInput: "both", arches: ["arm64", "x64"] };
  }
  if (value === "arm64" || value === "darwin-arm64") {
    return { workflowInput: "arm64", arches: ["arm64"] };
  }
  if (value === "x64" || value === "x86" || value === "x86_64" || value === "darwin-x64") {
    return { workflowInput: "x64", arches: ["x64"] };
  }
  throw new Error(`Unsupported --targets "${raw}". Expected both, arm64, or x64`);
}

export function parseTriggerArgs(argv) {
  const opts = {
    version: "",
    coreVersion: "",
    desktopDir: resolve(RUNNER_ROOT, "..", "mybuddy"),
    coreDir: resolve(RUNNER_ROOT, "..", "mybuddyCore"),
    desktopRef: DEFAULT_BRANCH,
    coreRef: DEFAULT_BRANCH,
    targets: "both",
    repo: "",
    workflowRef: DEFAULT_WORKFLOW_REF,
    envFile: resolve(RUNNER_ROOT, ".env.legacy-build"),
    allowOverwrite: false,
    allowDirty: false,
    allowMaster: false,
    wait: true,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--version") opts.version = next();
    else if (arg === "--core-version") opts.coreVersion = next();
    else if (arg === "--desktop-dir") opts.desktopDir = resolve(next());
    else if (arg === "--core-dir") opts.coreDir = resolve(next());
    else if (arg === "--desktop-ref") opts.desktopRef = next();
    else if (arg === "--core-ref") opts.coreRef = next();
    else if (arg === "--targets") opts.targets = next();
    else if (arg === "--repo") opts.repo = next();
    else if (arg === "--workflow-ref") opts.workflowRef = next();
    else if (arg === "--env-file") opts.envFile = resolve(next());
    else if (arg === "--allow-overwrite") opts.allowOverwrite = true;
    else if (arg === "--allow-dirty") opts.allowDirty = true;
    else if (arg === "--allow-master") opts.allowMaster = true;
    else if (arg === "--no-wait") opts.wait = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

export function parseGitHubRepoFromRemote(remoteUrl) {
  const value = String(remoteUrl || "").trim();
  const httpsMatch = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value);
  if (httpsMatch) return httpsMatch[1];
  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value);
  if (sshMatch) return sshMatch[1];
  return "";
}

export function parseGitCredentialPassword(output) {
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    if (rawLine.startsWith("password=")) {
      const value = rawLine.slice("password=".length).trim();
      if (value) return value;
    }
  }
  return "";
}

export function resolveGitHubToken(env = process.env, execute = execFileSync) {
  const fromEnv = String(env.GITHUB_TOKEN || env.MYBUDDY_GITHUB_TOKEN || "").trim();
  if (fromEnv) return { token: fromEnv, source: "env" };

  try {
    const out = execute("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 5_000,
    });
    const password = parseGitCredentialPassword(out);
    if (password) return { token: password, source: "git-credential" };
  } catch {
    // Fall through to gh CLI fallback.
  }

  try {
    const out = execute("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    if (out) return { token: out, source: "gh-cli" };
  } catch {
    // No gh CLI token available.
  }

  return { token: "", source: "" };
}

function detectGitHubRepo(runnerDir = RUNNER_ROOT, env = process.env) {
  const fromEnv = String(env.MYBUDDY_RUNNER_REPO || "").trim();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fromEnv)) return fromEnv;
  try {
    const remote = execFileSync("git", ["-C", runnerDir, "remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = parseGitHubRepoFromRemote(remote);
    if (parsed) return parsed;
  } catch {
    // Fall through to explicit error.
  }
  throw new Error("Unable to detect GitHub repository; pass --repo <owner/repo> or set MYBUDDY_RUNNER_REPO");
}

function resolveGitRef(repoDir, ref, label, { allowDirty = false, allowMaster = false } = {}) {
  if (!existsSync(repoDir)) {
    throw new Error(`${label} directory not found: ${repoDir}`);
  }
  const normalizedRef = String(ref || "").trim();
  if (!normalizedRef) throw new Error(`Missing git ref for ${label}`);

  if (!allowMaster && ["master", "main", "origin/master", "origin/main"].includes(normalizedRef)) {
    throw new Error(`Refusing to build "${normalizedRef}" for ${label} via legacy macOS workflow (pass --allow-master to override)`);
  }

  let commit;
  try {
    commit = execFileSync("git", ["-C", repoDir, "rev-parse", "--verify", `${normalizedRef}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error(`Git ref "${normalizedRef}" not found in ${label} (${repoDir})`);
  }

  const headBranch = execFileSync("git", ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const headCommit = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

  if (!allowMaster && normalizedRef === "HEAD" && ["master", "main"].includes(headBranch)) {
    throw new Error(`${label} is currently on "${headBranch}"; checkout feat/macos-legacy-compat or pass --allow-master`);
  }

  if (!allowDirty && commit === headCommit) {
    const dirty = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (dirty) {
      throw new Error(
        `${label} (${repoDir}) has uncommitted changes on ${headBranch}. Commit them before triggering CI so the archive includes your latest edits (or pass --allow-dirty to archive last commit ${commit.slice(0, 10)}).`,
      );
    }
  }

  return commit;
}

function readDesktopCoreVersionAtCommit(desktopDir, commit) {
  const raw = execFileSync("git", ["-C", desktopDir, "show", `${commit}:package.json`], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pkg = JSON.parse(raw);
  return normalizeLegacyCoreTag(pkg.mybuddyCoreVersion || "");
}

function createGitArchive(repoDir, commit, prefix, outputPath) {
  execFileSync(
    "git",
    ["-C", repoDir, "archive", "--format=tar.gz", `--prefix=${prefix}/`, "--output", outputPath, commit],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

async function githubApi(path, { method = "GET", token, body = null, fetchImpl = fetch, wait = delay, maxAttempts = 4 } = {}) {
  const url = `https://api.github.com${path}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "mybuddy-legacy-trigger",
  };
  const init = { method, headers, redirect: "error" };
  if (body !== null) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const attempts = method === "GET" ? Math.max(1, maxAttempts) : 1;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, init);
      const text = await response.text().catch(() => "");
      if (!response.ok) {
        const retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
        const hint =
          response.status === 403 && path.includes("/dispatches")
            ? " (your local GitHub token may lack Actions write / workflow scope; grant Actions: Read and write or set GITHUB_TOKEN)"
            : "";
        const err = new Error(`GitHub API ${method} ${path} failed (${response.status}): ${text.slice(0, 300)}${hint}`);
        if (retryable && attempt < attempts) {
          lastError = err;
          await wait(1500 * attempt);
          continue;
        }
        throw err;
      }
      if (!text) return null;
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      if (attempt < attempts && !String(error?.message || "").startsWith("GitHub API ")) {
        await wait(1500 * attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export async function findDispatchedRun({ repo, runNonce, token, startedAtMs, fetchImpl = fetch, wait = delay, timeoutMs = RUN_DISCOVERY_TIMEOUT_MS }) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const data = await githubApi(
      `/repos/${repo}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/runs?event=workflow_dispatch&per_page=20`,
      { token, fetchImpl },
    );
    const runs = data?.workflow_runs || [];
    const matched = runs.find((run) => {
      const created = Date.parse(run.created_at || "");
      const recentEnough = Number.isFinite(created) ? created >= startedAtMs - 60_000 : true;
      return recentEnough && (
        String(run.display_title || "").includes(runNonce) ||
        String(run.name || "").includes(runNonce)
      );
    });
    if (matched) return matched;
    await wait(3_000);
  }
  throw new Error(`Timed out waiting for GitHub Actions run with nonce ${runNonce} to appear`);
}

export async function waitForRunCompletion({ repo, runId, token, fetchImpl = fetch, wait = delay, pollIntervalMs = DEFAULT_POLL_INTERVAL_MS, timeoutMs = RUN_COMPLETION_TIMEOUT_MS }) {
  const deadline = Date.now() + timeoutMs;
  let lastSummary = "";
  while (Date.now() < deadline) {
    try {
      const run = await githubApi(`/repos/${repo}/actions/runs/${runId}`, { token, fetchImpl, wait });
      const jobsPayload = await githubApi(`/repos/${repo}/actions/runs/${runId}/jobs?per_page=20`, { token, fetchImpl, wait });
      const jobs = (jobsPayload?.jobs || []).map((job) => `${job.name}:${job.conclusion || job.status}`).join(" | ");
      const summary = `[${run.status}${run.conclusion ? `/${run.conclusion}` : ""}] ${jobs}`;
      if (summary !== lastSummary) {
        console.log(`CI status: ${summary}`);
        lastSummary = summary;
      }
      if (run.status === "completed") {
        return { run, jobs: jobsPayload?.jobs || [] };
      }
    } catch (error) {
      console.warn(`Transient poll error (${error.message}); will retry...`);
    }
    await wait(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for GitHub Actions run ${runId} to finish`);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function printUsage() {
  console.log(`Usage:
  node scripts/trigger-macos-legacy-build.mjs --version <semver> [options]

Required:
  --version <semver>          App version for DMG, e.g. 1.1.187-legacy.1 or 1.1.187

Options:
  --core-version <vX.Y.Z>     Concrete Core version (default: package.json#mybuddyCoreVersion)
  --desktop-dir <path>        Local mybuddy repo path (default: ../mybuddy)
  --core-dir <path>           Local mybuddyCore repo path (default: ../mybuddyCore)
  --desktop-ref <git-ref>     Git branch/tag/SHA in mybuddy (default: feat/macos-legacy-compat)
  --core-ref <git-ref>        Git branch/tag/SHA in mybuddyCore (default: feat/macos-legacy-compat)
  --targets <both|arm64|x64>  macOS architectures to build (default: both)
  --repo <owner/repo>         GitHub runner repository (default: git origin)
  --workflow-ref <branch>     Branch on mybuddyRunner hosting workflow (default: main)
  --env-file <path>           Optional local env file (default: .env.legacy-build)
  --allow-overwrite           Allow overwriting an existing version in OSS
  --allow-dirty               Archive last commit even if working tree has uncommitted edits
  --allow-master              Override guardrail against building master/main
  --no-wait                   Dispatch and exit without waiting for CI completion

Environment variables (can be placed in mybuddyRunner/.env.legacy-build):
  MYBUDDY_BUILD_SECRET        Required; Update Server CI build secret (reused by Runner)
  MYBUDDY_UPDATE_SERVER_URL   Optional; defaults to https://mybuddy.mingya.com.cn
  GITHUB_TOKEN                Optional; auto-resolved from local git credential store / Keychain / gh CLI
`);
}

export async function runTrigger(argv = process.argv.slice(2), env = process.env) {
  const opts = parseTriggerArgs(argv);
  if (opts.help) {
    printUsage();
    return null;
  }

  loadEnvFile(opts.envFile, env);

  const version = validateLegacyAppVersion(opts.version);
  const { workflowInput: targetsInput, arches } = normalizeTargetsInput(opts.targets);
  const { token: githubToken, source: tokenSource } = resolveGitHubToken(env);
  if (!githubToken) {
    throw new Error(
      "Unable to resolve GitHub token from GITHUB_TOKEN, local git credential store/Keychain, or gh CLI",
    );
  }
  const serverConfig = resolveUpdateServerConfig(env);
  const repo = opts.repo || detectGitHubRepo(RUNNER_ROOT, env);

  const desktopCommit = resolveGitRef(opts.desktopDir, opts.desktopRef, "mybuddy", {
    allowDirty: opts.allowDirty,
    allowMaster: opts.allowMaster,
  });
  const coreCommit = resolveGitRef(opts.coreDir, opts.coreRef, "mybuddyCore", {
    allowDirty: opts.allowDirty,
    allowMaster: opts.allowMaster,
  });
  const coreVersion = opts.coreVersion
    ? normalizeLegacyCoreTag(opts.coreVersion)
    : readDesktopCoreVersionAtCommit(opts.desktopDir, desktopCommit);

  if (!opts.allowOverwrite) {
    for (const arch of arches) {
      const existing = await headLegacyRelease(serverConfig, { version, arch });
      if (existing.exists) {
        throw new Error(
          `Release already exists: ${buildLegacyDownloadUrl(serverConfig, version, arch)}\n` +
            `Choose a new --version or pass --allow-overwrite to replace it.`,
        );
      }
    }
  }

  const runNonce = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;

  console.log("Preparing macOS legacy CI build:");
  console.log(`  Version      : ${version} (Core ${coreVersion})`);
  console.log(`  Targets      : ${arches.map((a) => `darwin-${a}`).join(", ")}`);
  console.log(`  Desktop SHA  : ${desktopCommit} (${opts.desktopRef})`);
  console.log(`  Core SHA     : ${coreCommit} (${opts.coreRef})`);
  console.log(`  Update Server: ${serverConfig.serverUrl}`);
  console.log(`  Runner repo  : ${repo} (ref: ${opts.workflowRef}, auth: ${tokenSource})`);
  console.log(`  Run nonce    : ${runNonce}`);

  const tempDir = mkdtempSync(join(tmpdir(), "mybuddy-legacy-src-"));
  let uploadedAny = false;
  let dispatched = false;
  try {
    const desktopArchive = join(tempDir, "mybuddy.tar.gz");
    const coreArchive = join(tempDir, "mybuddyCore.tar.gz");
    console.log("Creating clean git source archives...");
    createGitArchive(opts.desktopDir, desktopCommit, "mybuddy", desktopArchive);
    createGitArchive(opts.coreDir, coreCommit, "mybuddyCore", coreArchive);

    console.log("Uploading temporary private source archives via Update Server -> OSS...");
    const desktopUpload = await uploadLegacySource(serverConfig, {
      runNonce,
      name: "mybuddy.tar.gz",
      filePath: desktopArchive,
    });
    uploadedAny = true;
    console.log(`  Desktop source uploaded (${formatBytes(desktopUpload.size)}, sha256=${desktopUpload.sha256.slice(0, 12)}...)`);

    const coreUpload = await uploadLegacySource(serverConfig, {
      runNonce,
      name: "mybuddyCore.tar.gz",
      filePath: coreArchive,
    });
    console.log(`  Core source uploaded    (${formatBytes(coreUpload.size)}, sha256=${coreUpload.sha256.slice(0, 12)}...)`);

    const startedAtMs = Date.now();
    console.log(`Dispatching ${WORKFLOW_FILE} on ${repo}@${opts.workflowRef}...`);
    await githubApi(
      `/repos/${repo}/actions/workflows/${encodeURIComponent(WORKFLOW_FILE)}/dispatches`,
      {
        method: "POST",
        token: githubToken,
        body: {
          ref: opts.workflowRef,
          inputs: {
            version,
            core_version: coreVersion,
            targets: targetsInput,
            run_nonce: runNonce,
            desktop_source_sha256: desktopUpload.sha256,
            core_source_sha256: coreUpload.sha256,
            source_commits: `${desktopCommit}:${coreCommit}`,
            allow_overwrite: String(Boolean(opts.allowOverwrite)),
          },
        },
      },
    );
    dispatched = true;

    if (!opts.wait) {
      console.log("\nWorkflow dispatched (--no-wait). Permanent download links once complete:");
      for (const arch of arches) {
        console.log(`  darwin-${arch}: ${buildLegacyDownloadUrl(serverConfig, version, arch)}`);
      }
      return { dispatched: true, runNonce, version, arches };
    }

    const run = await findDispatchedRun({ repo, runNonce, token: githubToken, startedAtMs });
    console.log(`\nGitHub Actions Run: ${run.html_url}`);

    const { run: finalRun, jobs } = await waitForRunCompletion({
      repo,
      runId: run.id,
      token: githubToken,
    });

    if (finalRun.conclusion !== "success") {
      const failed = jobs
        .filter((j) => j.conclusion && j.conclusion !== "success" && j.conclusion !== "skipped")
        .map((j) => `${j.name} (${j.conclusion})`);
      throw new Error(
        `CI build ended with conclusion="${finalRun.conclusion}".` +
          (failed.length ? ` Failed jobs: ${failed.join(", ")}.` : "") +
          ` Inspect logs: ${finalRun.html_url}`,
      );
    }

    let manifest = null;
    try {
      manifest = await getLegacyManifest(serverConfig, { version });
    } catch {
      // Fallback to HEAD verification on each expected DMG object.
    }

    console.log("\n============================================================");
    console.log(`MyBuddy macOS 11+ Legacy Installers Ready (v${version})`);
    console.log("============================================================");
    const results = [];
    for (const arch of arches) {
      const url = buildLegacyDownloadUrl(serverConfig, version, arch);
      const fromManifest = manifest?.artifacts?.find((item) => item.arch === arch);
      if (fromManifest) {
        results.push({ ...fromManifest, url });
        console.log(`darwin-${arch}:`);
        console.log(`  URL   : ${url}`);
        console.log(`  Size  : ${formatBytes(fromManifest.size)}`);
        console.log(`  SHA256: ${fromManifest.sha256}`);
      } else {
        const meta = await headLegacyRelease(serverConfig, { version, arch });
        results.push({ arch, url, size: meta.size, sha256: meta.sha256 });
        console.log(`darwin-${arch}:`);
        console.log(`  URL   : ${url}`);
        console.log(`  Size  : ${formatBytes(meta.size)}`);
        if (meta.sha256) console.log(`  SHA256: ${meta.sha256}`);
      }
    }
    console.log(`CI Run  : ${finalRun.html_url}`);
    console.log("============================================================\n");

    return { dispatched: true, runId: finalRun.id, runUrl: finalRun.html_url, version, results };
  } catch (error) {
    if (!dispatched && uploadedAny) {
      console.warn("Dispatch did not complete; deleting temporary source archives via Update Server...");
      try {
        await deleteLegacySources(serverConfig, runNonce);
      } catch {
        console.warn(`Warning: failed to clean up temporary source nonce ${runNonce}`);
      }
    }
    throw error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runTrigger().catch((error) => {
    console.error(`\nError: ${error.message}`);
    process.exit(1);
  });
}

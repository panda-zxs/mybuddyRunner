import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, createWriteStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { fetchWithRetry } from "./request-retry.mjs";
import { uploadWithRetry } from "./upload-retry.mjs";

const DEFAULT_UPDATE_SERVER_URL = "https://mybuddy.mingya.com.cn";
const RUN_NONCE_RE = /^[a-z0-9]{4,24}-[a-f0-9]{8,16}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const ARCH_RE = /^(arm64|x64)$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ALLOWED_SOURCE_NAMES = new Set(["mybuddy.tar.gz", "mybuddyCore.tar.gz"]);
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export function validateRunNonce(rawNonce) {
  const nonce = String(rawNonce || "").trim();
  if (!RUN_NONCE_RE.test(nonce)) {
    throw new Error(`Invalid run_nonce: "${rawNonce}"`);
  }
  return nonce;
}

export function validateLegacySourceName(name) {
  const value = String(name || "").trim();
  if (!ALLOWED_SOURCE_NAMES.has(value)) {
    throw new Error(`Invalid legacy source name: "${name}"`);
  }
  return value;
}

export function validateLegacyArch(arch) {
  const value = String(arch || "").trim();
  if (!ARCH_RE.test(value)) {
    throw new Error(`Invalid macOS arch: "${arch}"`);
  }
  return value;
}

export function validateLegacyVersion(version) {
  const value = String(version || "").trim();
  if (!SEMVER_RE.test(value)) {
    throw new Error(`Invalid legacy version: "${version}"`);
  }
  return value;
}

export function resolveUpdateServerConfig(env = process.env, options = {}) {
  const allowInsecureLocalhost = Boolean(options.allowInsecureLocalhost);
  const rawUrl = String(
    env.UPDATE_SERVER_URL || env.MYBUDDY_UPDATE_SERVER_URL || DEFAULT_UPDATE_SERVER_URL,
  ).trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid MYBUDDY_UPDATE_SERVER_URL");
  }
  const isLocalhost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(allowInsecureLocalhost && parsed.protocol === "http:" && isLocalhost)) {
    throw new Error("MYBUDDY_UPDATE_SERVER_URL must use HTTPS");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("MYBUDDY_UPDATE_SERVER_URL must not contain credentials, query or fragment");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw new Error("MYBUDDY_UPDATE_SERVER_URL must be an origin without path");
  }
  const buildSecret = String(env.MYBUDDY_BUILD_SECRET || "").trim();
  if (!buildSecret) {
    throw new Error("MYBUDDY_BUILD_SECRET is required");
  }
  return {
    serverUrl: parsed.origin,
    buildSecret,
  };
}

export function buildLegacyDownloadUrl(config, version, arch) {
  const validVersion = validateLegacyVersion(version);
  const validArch = validateLegacyArch(arch);
  return `${config.serverUrl}/releases/api/v1/legacy-downloads/macos/${validArch}/${encodeURIComponent(validVersion)}`;
}

export async function fileSha256AndSize(filePath) {
  const size = statSync(filePath).size;
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return { size, sha256: hash.digest("hex") };
}

function authHeaders(config, extra = {}) {
  return {
    Authorization: `Bearer ${config.buildSecret}`,
    ...extra,
  };
}

function apiUrl(config, path) {
  return new URL(path, config.serverUrl);
}

async function expectJsonResponse(response, label) {
  if (!response.ok) {
    const code = response.headers.get("x-mybuddy-error-code") || "";
    await response.body?.cancel().catch(() => {});
    const err = new Error(`${label} failed (${response.status}${code ? `; ${code}` : ""})`);
    err.status = response.status;
    err.code = code;
    throw err;
  }
  return response.json();
}

export async function uploadLegacySource(
  config,
  { runNonce, name, filePath, fetchImpl = fetch, wait = delay },
) {
  const nonce = validateRunNonce(runNonce);
  const validName = validateLegacySourceName(name);
  const { size, sha256 } = await fileSha256AndSize(filePath);
  if (size < 1) throw new Error(`Cannot upload empty archive: ${filePath}`);

  const issueResp = await fetchWithRetry(
    apiUrl(config, `/releases/ci/v1/legacy/sources/${nonce}/${validName}/presign-put`),
    { method: "POST", headers: authHeaders(config), redirect: "error" },
    { label: `presign source put ${validName}`, request: fetchImpl, wait },
  );
  const { url, headers = {} } = await expectJsonResponse(issueResp, `presign source put ${validName}`);

  await uploadWithRetry(
    async () =>
      fetchImpl(url, {
        method: "PUT",
        headers: { ...headers, "Content-Length": String(size) },
        body: createReadStream(filePath),
        duplex: "half",
        redirect: "error",
      }),
    `source ${validName}`,
    wait,
  );

  return { name: validName, size, sha256 };
}

export async function downloadLegacySource(
  config,
  { runNonce, name, outputPath, expectedSha256 = "", fetchImpl = fetch, wait = delay, maxAttempts = 4 },
) {
  const nonce = validateRunNonce(runNonce);
  const validName = validateLegacySourceName(name);
  const absOut = resolve(outputPath);
  const partial = `${absOut}.partial`;
  await mkdir(dirname(absOut), { recursive: true });

  let lastError;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await rm(partial, { force: true });
        const issueResp = await fetchWithRetry(
          apiUrl(config, `/releases/ci/v1/legacy/sources/${nonce}/${validName}/presign-get`),
          { method: "POST", headers: authHeaders(config), redirect: "error" },
          { label: `presign source get ${validName}`, request: fetchImpl, wait },
        );
        const { url } = await expectJsonResponse(issueResp, `presign source get ${validName}`);
        const response = await fetchImpl(url, { method: "GET", redirect: "error" });
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(() => {});
          const err = new Error(`source download ${validName} returned HTTP ${response.status}`);
          err.retryable = TRANSIENT_STATUSES.has(response.status);
          throw err;
        }
        const hash = createHash("sha256");
        let bytes = 0;
        const out = createWriteStream(partial, { mode: 0o600 });
        const reader = Readable.fromWeb(response.body);
        reader.on("data", (chunk) => {
          bytes += chunk.length;
          hash.update(chunk);
        });
        await pipeline(reader, out);
        const actualSha256 = hash.digest("hex");
        if (expectedSha256 && actualSha256 !== expectedSha256.toLowerCase()) {
          const mismatch = new Error(
            `SHA-256 mismatch for ${validName}: expected ${expectedSha256}, got ${actualSha256}`,
          );
          mismatch.retryable = false;
          throw mismatch;
        }
        await rename(partial, absOut);
        return { outputPath: absOut, size: bytes, sha256: actualSha256 };
      } catch (error) {
        lastError = error;
        if (error?.retryable === false || attempt === maxAttempts) {
          throw error;
        }
        const backoffMs = Math.min(15_000, 1000 * 2 ** (attempt - 1));
        console.warn(`Download ${validName} attempt ${attempt}/${maxAttempts} failed (${error.message}); retrying`);
        await wait(backoffMs);
      }
    }
    throw lastError;
  } finally {
    await rm(partial, { force: true });
  }
}

export async function deleteLegacySources(config, runNonce, { fetchImpl = fetch, wait = delay } = {}) {
  const nonce = validateRunNonce(runNonce);
  for (const name of ["mybuddy.tar.gz", "mybuddyCore.tar.gz"]) {
    const resp = await fetchWithRetry(
      apiUrl(config, `/releases/ci/v1/legacy/sources/${nonce}/${name}`),
      { method: "DELETE", headers: authHeaders(config), redirect: "error" },
      { label: `delete source ${name}`, request: fetchImpl, wait },
    );
    await resp.body?.cancel().catch(() => {});
    if (!resp.ok && resp.status !== 404) {
      throw new Error(`delete source ${name} failed (${resp.status})`);
    }
  }
}

export async function headLegacyRelease(config, { version, arch, fetchImpl = fetch, wait = delay }) {
  const validVersion = validateLegacyVersion(version);
  const validArch = validateLegacyArch(arch);
  const resp = await fetchWithRetry(
    apiUrl(config, `/releases/ci/v1/legacy/macos/${encodeURIComponent(validVersion)}/${validArch}`),
    { method: "HEAD", headers: authHeaders(config), redirect: "error" },
    { label: `head legacy ${validArch} ${validVersion}`, request: fetchImpl, wait },
  );
  await resp.body?.cancel().catch(() => {});
  if (resp.status === 404) {
    return { exists: false, size: 0, etag: "", sha256: "" };
  }
  if (!resp.ok) {
    throw new Error(`HEAD legacy release failed (${resp.status})`);
  }
  return {
    exists: true,
    size: Number(resp.headers.get("content-length") || 0),
    etag: (resp.headers.get("etag") || "").replaceAll('"', ""),
    sha256: resp.headers.get("x-content-sha256") || "",
  };
}

export async function uploadLegacyReleaseDmg(
  config,
  { version, arch, filePath, allowOverwrite = false, fetchImpl = fetch, wait = delay, concurrency = 3 },
) {
  const validVersion = validateLegacyVersion(version);
  const validArch = validateLegacyArch(arch);
  const { size, sha256 } = await fileSha256AndSize(filePath);
  if (size < 1) throw new Error(`Empty DMG file: ${filePath}`);

  const basePath = `/releases/ci/v1/legacy/macos/${encodeURIComponent(validVersion)}/${validArch}`;
  const initResp = await fetchWithRetry(
    apiUrl(config, `${basePath}/multipart-init`),
    {
      method: "POST",
      headers: authHeaders(config, { "Content-Type": "application/json" }),
      body: JSON.stringify({ size, sha256, allowOverwrite: Boolean(allowOverwrite) }),
      redirect: "error",
    },
    { label: `multipart init ${validArch} ${validVersion}`, request: fetchImpl, wait },
  );
  const plan = await expectJsonResponse(initResp, `multipart init ${validArch} ${validVersion}`);
  if (!plan?.uploadId || !Array.isArray(plan.parts) || plan.parts.length === 0) {
    throw new Error("Invalid multipart plan from Update Server");
  }

  const etags = new Array(plan.parts.length);
  let cursor = 0;
  try {
    const workers = Array.from({ length: Math.min(Math.max(1, concurrency), plan.parts.length) }, async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= plan.parts.length) return;
        const part = plan.parts[index];
        const start = (part.number - 1) * plan.partSize;
        const end = Math.min(start + plan.partSize, size);
        await uploadWithRetry(
          async () => {
            const response = await fetchImpl(part.url, {
              method: "PUT",
              headers: { ...(part.headers || {}), "Content-Length": String(end - start) },
              body: createReadStream(filePath, { start, end: end - 1 }),
              duplex: "half",
              redirect: "error",
            });
            if (response.ok) {
              etags[index] = {
                number: part.number,
                etag: (response.headers.get("etag") || "").replaceAll('"', ""),
              };
            }
            return response;
          },
          `MyBuddy-${validVersion}-mac-${validArch}.dmg part ${part.number}/${plan.parts.length}`,
          wait,
        );
      }
    });
    await Promise.all(workers);

    const completeResp = await fetchWithRetry(
      apiUrl(config, `${basePath}/multipart-complete`),
      {
        method: "POST",
        headers: authHeaders(config, { "Content-Type": "application/json" }),
        body: JSON.stringify({
          size,
          sha256,
          uploadId: plan.uploadId,
          allowOverwrite: Boolean(allowOverwrite),
          parts: etags,
        }),
        redirect: "error",
      },
      { label: `multipart complete ${validArch} ${validVersion}`, timeoutMs: 300_000, request: fetchImpl, wait },
    );
    const completed = await expectJsonResponse(completeResp, `multipart complete ${validArch} ${validVersion}`);
    return {
      version: validVersion,
      arch: validArch,
      target: `darwin-${validArch}`,
      filename: completed.filename || `MyBuddy-${validVersion}-mac-${validArch}.dmg`,
      size: completed.size || size,
      sha256: completed.sha256 || sha256,
      url: buildLegacyDownloadUrl(config, validVersion, validArch),
      uploadedAt: completed.uploadedAt || new Date().toISOString(),
    };
  } catch (error) {
    try {
      const abortResp = await fetchImpl(apiUrl(config, `${basePath}/multipart-abort`), {
        method: "POST",
        headers: authHeaders(config, { "Content-Type": "application/json" }),
        body: JSON.stringify({ uploadId: plan.uploadId }),
        redirect: "error",
      });
      await abortResp.body?.cancel().catch(() => {});
    } catch {
      // Ignore abort errors; surface original failure.
    }
    throw error;
  }
}

export async function putLegacyManifest(config, { version, manifest, fetchImpl = fetch, wait = delay }) {
  const validVersion = validateLegacyVersion(version);
  const body = JSON.stringify(manifest, null, 2);
  const resp = await fetchWithRetry(
    apiUrl(config, `/releases/ci/v1/legacy/macos/${encodeURIComponent(validVersion)}/manifest`),
    {
      method: "PUT",
      headers: authHeaders(config, { "Content-Type": "application/json; charset=utf-8" }),
      body,
      redirect: "error",
    },
    { label: `put manifest ${validVersion}`, request: fetchImpl, wait },
  );
  return expectJsonResponse(resp, `put manifest ${validVersion}`);
}

export async function getLegacyManifest(config, { version, fetchImpl = fetch, wait = delay }) {
  const validVersion = validateLegacyVersion(version);
  const resp = await fetchWithRetry(
    apiUrl(config, `/releases/ci/v1/legacy/macos/${encodeURIComponent(validVersion)}/manifest`),
    {
      method: "GET",
      headers: authHeaders(config, { Accept: "application/json" }),
      redirect: "error",
    },
    { label: `get manifest ${validVersion}`, request: fetchImpl, wait },
  );
  return expectJsonResponse(resp, `get manifest ${validVersion}`);
}

function formatSummarySize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function buildReleaseMarkdownSummary(manifest) {
  const lines = [
    `## MyBuddy macOS 11+ Legacy Build — \`${manifest.version}\``,
    "",
    `- **Core version**: \`${manifest.coreVersion || "unknown"}\``,
    `- **Minimum macOS**: \`11.0+\` (auto-update disabled)`,
  ];
  if (manifest.desktopCommit) lines.push(`- **Desktop commit**: \`${manifest.desktopCommit}\``);
  if (manifest.coreCommit) lines.push(`- **Core commit**: \`${manifest.coreCommit}\``);
  lines.push("", "| Target | Filename | Size | SHA-256 | Permanent Download |", "| --- | --- | --- | --- | --- |");
  for (const item of manifest.artifacts || []) {
    lines.push(
      `| \`${item.target}\` | \`${item.filename}\` | ${formatSummarySize(item.size)} | \`${item.sha256}\` | [Download](${item.url}) |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function collectResultFiles(dirPath) {
  if (!existsSync(dirPath)) return [];
  const results = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        results.push(JSON.parse(readFileSync(full, "utf8")));
      }
    }
  };
  walk(dirPath);
  return results.sort((a, b) => String(a.arch || "").localeCompare(String(b.arch || "")));
}

function parseCliFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--allow-overwrite") {
      flags.allowOverwrite = true;
    } else if (arg.startsWith("--") && i + 1 < args.length) {
      flags[arg.slice(2)] = args[i + 1];
      i += 1;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function runCli(argv) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseCliFlags(rest);
  const config = resolveUpdateServerConfig(process.env);

  if (command === "download-nonce-sources") {
    const [runNonce, desktopOut, desktopSha256, coreOut, coreSha256] = positional;
    if (!runNonce || !desktopOut || !SHA256_RE.test(desktopSha256 || "") || !coreOut || !SHA256_RE.test(coreSha256 || "")) {
      throw new Error("Usage: legacy-transfer.mjs download-nonce-sources <runNonce> <desktopOut> <desktopSha256> <coreOut> <coreSha256>");
    }
    const desktopRes = await downloadLegacySource(config, {
      runNonce,
      name: "mybuddy.tar.gz",
      outputPath: desktopOut,
      expectedSha256: desktopSha256,
    });
    console.log(`Downloaded Desktop source (${desktopRes.size} bytes, sha256=${desktopRes.sha256})`);
    const coreRes = await downloadLegacySource(config, {
      runNonce,
      name: "mybuddyCore.tar.gz",
      outputPath: coreOut,
      expectedSha256: coreSha256,
    });
    console.log(`Downloaded Core source (${coreRes.size} bytes, sha256=${coreRes.sha256})`);
    return;
  }

  if (command === "delete-nonce-sources") {
    const [runNonce] = positional;
    await deleteLegacySources(config, runNonce);
    console.log(`Deleted temporary private sources for nonce ${runNonce}`);
    return;
  }

  if (command === "upload-release") {
    const [filePath, version, arch] = positional;
    if (!filePath || !version || !arch) {
      throw new Error("Usage: legacy-transfer.mjs upload-release <filePath> <version> <arch> [--allow-overwrite] [--result-json <path>]");
    }
    const record = await uploadLegacyReleaseDmg(config, {
      version,
      arch,
      filePath,
      allowOverwrite: Boolean(flags.allowOverwrite),
    });
    if (flags["result-json"]) {
      await mkdir(dirname(resolve(flags["result-json"])), { recursive: true });
      writeFileSync(resolve(flags["result-json"]), `${JSON.stringify(record, null, 2)}\n`);
    }
    console.log(`Uploaded ${record.filename} (${record.size} bytes, sha256=${record.sha256})`);
    console.log(`Permanent Download URL: ${record.url}`);
    return;
  }

  if (command === "finalize-manifest") {
    const [resultsDir, version, coreVersion, outManifestPath] = positional;
    if (!resultsDir || !version || !outManifestPath) {
      throw new Error("Usage: legacy-transfer.mjs finalize-manifest <resultsDir> <version> <coreVersion> <outManifestPath> [--source-commits <d:c>] [--summary-file <path>]");
    }
    const artifacts = collectResultFiles(resolve(resultsDir));
    const [desktopCommit = "", coreCommit = ""] = String(flags["source-commits"] || "").split(":");
    const manifest = {
      version,
      coreVersion: coreVersion || "",
      desktopCommit,
      coreCommit,
      minimumMacOsVersion: "11.0",
      autoUpdateEnabled: false,
      generatedAt: new Date().toISOString(),
      artifacts,
    };
    const absOut = resolve(outManifestPath);
    await mkdir(dirname(absOut), { recursive: true });
    writeFileSync(absOut, `${JSON.stringify(manifest, null, 2)}\n`);
    if (artifacts.length > 0) {
      await putLegacyManifest(config, { version, manifest });
      console.log(`Published legacy manifest (${artifacts.length} artifacts) to Update Server`);
    }
    const summaryPath = flags["summary-file"] || process.env.GITHUB_STEP_SUMMARY || "";
    if (summaryPath && artifacts.length > 0) {
      appendFileSync(summaryPath, `${buildReleaseMarkdownSummary(manifest)}\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command || "(none)"}`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await runCli(process.argv.slice(2));
}

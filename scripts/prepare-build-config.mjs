import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchWithRetry } from "./request-retry.mjs";

const TASK_ID_RE = /^bt_[a-f0-9]{24}$/;
const TARGET_RE = /^(darwin|windows|linux)-(arm64|x64)$/;
const RUN_NONCE_RE = /^[a-z0-9]{4,24}-[a-f0-9]{8,16}$/;
const VALID_PHASES = new Set(["desktop", "macos-signing", "all"]);

export function emitMask(value, writeLine = (line) => process.stdout.write(`${line}\n`)) {
  const raw = String(value ?? "");
  if (!raw) return;
  for (const part of raw.split(/\r?\n/)) {
    if (part) writeLine(`::add-mask::${part}`);
  }
}

export function formatGitHubEnvEntry(name, value) {
  const key = String(name || "").trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid environment variable name: ${name}`);
  }
  const text = String(value ?? "");
  if (/[\r\n]/.test(text)) {
    const delimiter = `MYBUDDY_EOF_${randomBytes(12).toString("hex")}`;
    return `${key}<<${delimiter}\n${text}\n${delimiter}\n`;
  }
  return `${key}=${text}\n`;
}

export function appendGitHubEnv(envPath, entries) {
  if (!envPath) throw new Error("GITHUB_ENV is required");
  let buffer = "";
  for (const [name, value] of Object.entries(entries)) {
    if (value === undefined) continue;
    buffer += formatGitHubEnvEntry(name, value);
  }
  if (buffer) appendFileSync(envPath, buffer, "utf8");
}

export function resolveServerOrigin(rawUrl, { allowInsecureLocalhost = false } = {}) {
  const value = String(rawUrl || "").trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("UPDATE_SERVER_URL is missing or invalid; check MYBUDDY_UPDATE_SERVER_URL in workflow secrets");
  }
  const isLocalhost = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  if (parsed.protocol !== "https:" && !(allowInsecureLocalhost && parsed.protocol === "http:" && isLocalhost)) {
    throw new Error("UPDATE_SERVER_URL must use HTTPS");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("UPDATE_SERVER_URL must not contain credentials, query or fragment");
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    throw new Error("UPDATE_SERVER_URL must be an origin without path");
  }
  return parsed.origin;
}

export async function fetchBuildConfig(
  {
    mode,
    serverURL,
    secret,
    taskId = "",
    taskAttempt = "",
    target = "",
    runNonce = "",
    phase = "all",
    allowInsecureLocalhost = false,
  },
  request = fetch,
  retryOptions = {},
) {
  if (!VALID_PHASES.has(phase)) throw new Error(`Unsupported build-config phase: ${phase}`);
  const origin = resolveServerOrigin(serverURL, { allowInsecureLocalhost });
  const token = String(secret || "").trim();
  if (!token) throw new Error("MYBUDDY_BUILD_SECRET is required");

  let endpoint;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (mode === "task") {
    if (!TASK_ID_RE.test(taskId)) throw new Error("Invalid or missing TASK_ID");
    if (!TARGET_RE.test(target)) throw new Error(`Invalid build target: ${target}`);
    const scope = phase === "desktop" ? "&scope=desktop" : "";
    endpoint = new URL(`/releases/ci/v1/tasks/${taskId}/build-config?target=${encodeURIComponent(target)}${scope}`, origin);
    if (taskAttempt) headers["X-MyBuddy-Task-Attempt"] = String(taskAttempt).trim();
  } else if (mode === "legacy") {
    if (!RUN_NONCE_RE.test(runNonce)) throw new Error("Invalid or missing run_nonce");
    endpoint = new URL(`/releases/ci/v1/legacy/build-config/${encodeURIComponent(runNonce)}`, origin);
  } else {
    throw new Error(`Unsupported build-config mode: ${mode}`);
  }

  const response = await fetchWithRetry(
    endpoint,
    { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(30_000) },
    { ...retryOptions, request, label: "build configuration fetch" },
  );
  try {
    if (response.status !== 200) {
      const code = response.headers.get("x-mybuddy-error-code") || "";
      const taskStatus = response.headers.get("x-mybuddy-task-status") || "";
      const details = [code, taskStatus ? `status=${taskStatus}` : ""].filter(Boolean).join("; ");
      throw new Error(`build configuration fetch failed (${response.status}${details ? `; ${details}` : ""})`);
    }
    const payload = await response.json().catch(() => {
      throw new Error("invalid build configuration JSON response");
    });
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new Error("invalid build configuration payload");
    }
    return payload;
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

export function maskBuildConfigSecrets(config, writeLine) {
  emitMask(config?.wps365AppSecret, writeLine);
  const mac = config?.macos;
  if (!mac || typeof mac !== "object") return;
  emitMask(mac.certificateP12Base64, writeLine);
  emitMask(mac.p12Password, writeLine);
  emitMask(mac.notaryApiKeyP8Base64, writeLine);
  emitMask(mac.notaryKeyId, writeLine);
  emitMask(mac.notaryIssuerId, writeLine);
}

export function setupMacOSSigning(
  macConfig,
  {
    runnerTemp,
    envPath,
    requireSigning = false,
    execute = execFileSync,
    writeLine = (line) => process.stdout.write(`${line}\n`),
    log = (line) => console.log(line),
  },
) {
  if (!runnerTemp) throw new Error("RUNNER_TEMP is required for macOS signing setup");
  mkdirSync(runnerTemp, { recursive: true, mode: 0o700 });
  const mac = macConfig && typeof macConfig === "object" ? macConfig : {};
  const p12Base64 = String(mac.certificateP12Base64 || "").replace(/\s+/g, "");
  const p12Password = String(mac.p12Password || "");
  const identity = String(mac.identity || "").trim();
  const p8Base64 = String(mac.notaryApiKeyP8Base64 || "").replace(/\s+/g, "");
  const notaryKeyId = String(mac.notaryKeyId || "").trim();
  const notaryIssuerId = String(mac.notaryIssuerId || "").trim();

  const exported = {};
  if (p12Base64) {
    const p12Bytes = Buffer.from(p12Base64, "base64");
    if (p12Bytes.length < 2 || p12Bytes[0] !== 0x30 || p12Bytes[1] !== 0x82) {
      throw new Error("macCertificateP12Base64 is not a valid PKCS#12(DER) archive");
    }
    const keychainPath = join(runnerTemp, "mybuddy-signing.keychain-db");
    const keychainPassPath = join(runnerTemp, "mybuddy-signing-keychain.pass");
    const certPath = join(runnerTemp, "certificate.p12");
    const keychainPassword = randomBytes(24).toString("hex");
    emitMask(keychainPassword, writeLine);

    writeFileSync(certPath, p12Bytes, { mode: 0o600 });
    try {
      chmodSync(certPath, 0o600);
      execute("security", ["create-keychain", "-p", keychainPassword, keychainPath], { stdio: "inherit" });
      execute("security", ["set-keychain-settings", "-lut", "21600", keychainPath], { stdio: "inherit" });
      execute("security", ["show-keychain-info", keychainPath], { stdio: "inherit" });
      execute("security", ["default-keychain", "-s", keychainPath], { stdio: "inherit" });
      execute("security", ["unlock-keychain", "-p", keychainPassword, keychainPath], { stdio: "inherit" });
      execute("security", ["import", certPath, "-k", keychainPath, "-P", p12Password, "-T", "/usr/bin/codesign"], { stdio: "inherit" });
      execute(
        "security",
        ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", keychainPassword, keychainPath],
        { stdio: "inherit" },
      );
    } finally {
      rmSync(certPath, { force: true });
    }
    writeFileSync(keychainPassPath, keychainPassword, { mode: 0o600 });
    chmodSync(keychainPassPath, 0o600);
    exported.CSC_KEYCHAIN = keychainPath;
    exported.MYBUDDY_MAC_RELEASE_SIGNING = "1";
    if (identity) {
      exported.IDENTITY = identity;
      exported.CSC_NAME = identity;
    }
    log("Certificate imported from Update Server; release signing enabled");
  } else if (requireSigning) {
    throw new Error("macCertificateP12Base64 is missing in Update Server runtime configuration");
  } else {
    log("No macOS signing certificate configured in Update Server; building ad-hoc as before");
  }

  if (p8Base64) {
    const p8Bytes = Buffer.from(p8Base64, "base64");
    const p8Text = p8Bytes.toString("utf8");
    emitMask(p8Text, writeLine);
    const firstLine = p8Text.trimStart().split(/\r?\n/, 1)[0] || "";
    if (!firstLine.includes("BEGIN PRIVATE KEY")) {
      throw new Error("macNotaryApiKeyP8Base64 is not a valid .p8 PEM private key");
    }
    const p8Path = join(runnerTemp, "notary-key.p8");
    writeFileSync(p8Path, p8Bytes, { mode: 0o600 });
    chmodSync(p8Path, 0o600);
    exported.NOTARY_API_KEY_PATH = p8Path;
    if (notaryKeyId) exported.NOTARY_KEY_ID = notaryKeyId;
    if (notaryIssuerId) exported.NOTARY_ISSUER_ID = notaryIssuerId;
    log("Notary API key prepared from Update Server");
  }

  if (Object.keys(exported).length > 0) {
    appendGitHubEnv(envPath, exported);
  }
  return exported;
}

export async function prepareBuildConfig(
  {
    mode,
    target = "",
    runNonce = "",
    phase = "all",
    requireSigning = false,
    env = process.env,
    allowInsecureLocalhost = false,
  },
  {
    request = fetch,
    retryOptions = {},
    execute = execFileSync,
    writeLine = (line) => process.stdout.write(`${line}\n`),
    log = (line) => console.log(line),
  } = {},
) {
  const config = await fetchBuildConfig(
    {
      mode,
      serverURL: env.UPDATE_SERVER_URL || env.MYBUDDY_UPDATE_SERVER_URL || "",
      secret: env.MYBUDDY_BUILD_SECRET || "",
      taskId: env.TASK_ID || "",
      taskAttempt: env.TASK_ATTEMPT || "",
      target,
      runNonce,
      phase,
      allowInsecureLocalhost,
    },
    request,
    retryOptions,
  );
  maskBuildConfigSecrets(config, writeLine);

  const envPath = env.GITHUB_ENV || "";
  if (phase === "desktop" || phase === "all") {
    const desktopEnv = {
      MYBUDDY_PILOT_UPDATE_PUBLIC_KEYS: String(config.pilotUpdatePublicKeys || ""),
      MYBUDDY_PILOT_OSS_HOST: String(config.pilotOssHost || ""),
    };
    if (config.wps365AppSecret) {
      desktopEnv.WPS365_APP_SECRET = String(config.wps365AppSecret);
    }
    appendGitHubEnv(envPath, desktopEnv);
    log(
      `Loaded Desktop build configuration from Update Server (publicKeys=${Boolean(config.pilotUpdatePublicKeys)}, ossHost=${Boolean(config.pilotOssHost)}, wps365=${Boolean(config.wps365AppSecret)})`,
    );
  }
  if (phase === "macos-signing" || phase === "all") {
    setupMacOSSigning(config.macos, {
      runnerTemp: env.RUNNER_TEMP || "",
      envPath,
      requireSigning,
      execute,
      writeLine,
      log,
    });
  }
  return config;
}

export function parseCliArgs(argv) {
  const [mode = "", identifier = "", ...rest] = argv;
  const opts = { mode, target: "", runNonce: "", phase: "all", requireSigning: false };
  if (mode === "task") opts.target = identifier;
  else if (mode === "legacy") opts.runNonce = identifier;
  else throw new Error("Usage: node scripts/prepare-build-config.mjs <task <target>|legacy <run_nonce>> [--phase desktop|macos-signing|all] [--require-signing]");

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--phase") {
      if (i + 1 >= rest.length) throw new Error("Missing value for --phase");
      opts.phase = rest[i + 1];
      i += 1;
    } else if (arg === "--require-signing") {
      opts.requireSigning = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseCliArgs(process.argv.slice(2));
  await prepareBuildConfig(opts);
}

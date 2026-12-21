import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VALID_ARCHES = new Set(["x64", "arm64"]);

export function requiredPayloadFiles(arch) {
  if (!VALID_ARCHES.has(arch)) {
    throw new Error(`Unsupported Windows architecture "${arch}". Expected x64 or arm64.`);
  }
  return [
    "MyBuddy.exe",
    "ffmpeg.dll",
    "libEGL.dll",
    "libGLESv2.dll",
    "d3dcompiler_47.dll",
    "dxcompiler.dll",
    "dxil.dll",
    "vk_swiftshader.dll",
    "vulkan-1.dll",
    "resources/app.asar",
    `resources/bundled-mybuddy-core/win32-${arch}/mybuddy-core.exe`,
    "resources/win-updater/mybuddy-updater.exe",
    "resources/win-updater/7za.exe",
  ];
}

export function findWindowsInstaller(artifactDirectory, arch) {
  if (!VALID_ARCHES.has(arch)) {
    throw new Error(`Unsupported Windows architecture "${arch}". Expected x64 or arm64.`);
  }
  const suffix = `-win-${arch}.exe`;
  const matches = readdirSync(artifactDirectory)
    .filter((name) => name.endsWith(suffix) && !name.toLowerCase().startsWith("uninstall"))
    .sort();
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one Windows ${arch} installer (*${suffix}) in ${artifactDirectory}, found ${matches.length}: ${matches.join(", ") || "(none)"}`
    );
  }
  return resolve(artifactDirectory, matches[0]);
}

export function resolvePayloadRoot(installDir) {
  const entries = readdirSync(installDir, { withFileTypes: true });
  const slotDirs = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("app-"))
    .map((entry) => entry.name)
    .sort();
  if (slotDirs.length > 0) {
    return join(installDir, slotDirs[slotDirs.length - 1]);
  }
  return installDir;
}

export function parseInstallerLog(logPath) {
  if (!existsSync(logPath)) return [];
  const raw = readFileSync(logPath, "utf8").replace(/^\uFEFF/, "");
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      records.push({ event: "unparsed", raw: trimmed });
    }
  }
  return records;
}

function formatLogTail(logPath, limit = 25) {
  if (!existsSync(logPath)) return "(installer log file was not created)";
  const lines = readFileSync(logPath, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.slice(-limit).join("\n") || "(installer log file is empty)";
}

export function buildNsisInstallArgs(logPath, installDir) {
  // NSIS FileFunc.nsh GetOptions uses the first character of the option ("-") as its delimiter,
  // so an unquoted value containing "-" (such as mybuddy-smoke-arm64-.../installer-smoke.jsonl)
  // is truncated at the first "-". Quoting only the value and spawning with
  // windowsVerbatimArguments preserves `--installer-log="<path>"` as well as NSIS's required
  // unquoted trailing `/D=<dir>`.
  return ["/S", `--installer-log="${logPath}"`, `/D=${installDir}`];
}

export function smokeTestWindowsInstaller(arch, artifactDirectory, options = {}) {
  const spawn = options.spawn || spawnSync;
  const baseTempDir = resolve(options.tempRoot || tmpdir());
  const timeoutMs = options.timeoutMs ?? 10 * 60 * 1000;
  const installerPath = findWindowsInstaller(artifactDirectory, arch);

  const smokeRoot = mkdtempSync(join(baseTempDir, `mybuddy-smoke-${arch}-`));
  const installDir = join(smokeRoot, "install");
  const logPath = join(smokeRoot, "installer-smoke.jsonl");

  try {
    const installArgs = buildNsisInstallArgs(logPath, installDir);
    const run = spawn(installerPath, installArgs, {
      argv0: `"${installerPath}"`,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    if (run.error) {
      throw new Error(`Failed to execute Windows ${arch} installer ${installerPath}: ${run.error.message}`);
    }
    if (run.status !== 0) {
      throw new Error(
        [
          `Windows ${arch} silent install failed (exit=${run.status}, signal=${run.signal || "none"}): ${installerPath}`,
          run.stdout?.trim() ? `stdout:\n${run.stdout.trim()}` : "",
          run.stderr?.trim() ? `stderr:\n${run.stderr.trim()}` : "",
          `installer log tail:\n${formatLogTail(logPath)}`,
        ]
          .filter(Boolean)
          .join("\n")
      );
    }

    if (!existsSync(installDir)) {
      throw new Error(`Silent install exited 0 but install directory was not created: ${installDir}\n${formatLogTail(logPath)}`);
    }

    const rootExe = join(installDir, "MyBuddy.exe");
    if (!existsSync(rootExe) || statSync(rootExe).size === 0) {
      throw new Error(`Silent install exited 0 but root launcher is missing or empty: ${rootExe}\n${formatLogTail(logPath)}`);
    }

    const payloadRoot = resolvePayloadRoot(installDir);
    const missingOrEmpty = [];
    for (const relPath of requiredPayloadFiles(arch)) {
      const fullPath = join(payloadRoot, relPath);
      if (!existsSync(fullPath) || statSync(fullPath).size === 0) {
        missingOrEmpty.push(relPath);
      }
    }
    if (missingOrEmpty.length > 0) {
      throw new Error(
        `Windows ${arch} silent install finished but required files are missing/empty under ${payloadRoot}: ${missingOrEmpty.join(", ")}\n${formatLogTail(logPath)}`
      );
    }

    const records = parseInstallerLog(logPath);
    const hasSuccess = records.some(
      (record) =>
        record.event === "session-end" &&
        typeof record.message === "string" &&
        record.message.includes("result=success")
    );
    if (!hasSuccess) {
      throw new Error(
        `Windows ${arch} silent install did not record a valid session-end success JSONL entry in ${logPath}\n${formatLogTail(logPath)}`
      );
    }

    return {
      installerPath,
      installDir,
      payloadRoot,
      logEntries: records.length,
    };
  } finally {
    const uninstaller = join(installDir, "Uninstall MyBuddy.exe");
    if (existsSync(uninstaller)) {
      try {
        spawn(uninstaller, ["/S", `_?=${installDir}`], {
          argv0: `"${uninstaller}"`,
          encoding: "utf8",
          timeout: 120_000,
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } catch {
        // Best-effort registry/shortcut cleanup on ephemeral CI runner.
      }
    }
    try {
      rmSync(smokeRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [arch, artifactDirectory] = process.argv.slice(2);
  if (!arch || !artifactDirectory) {
    console.error("Usage: node scripts/smoke-windows-installer.mjs <x64|arm64> <artifact-directory>");
    process.exit(2);
  }
  const result = smokeTestWindowsInstaller(arch, artifactDirectory);
  console.log(
    `Windows ${arch} NSIS silent install smoke passed: ${result.installerPath} -> ${result.payloadRoot} (${result.logEntries} JSONL events)`
  );
}

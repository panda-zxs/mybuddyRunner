import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  buildNsisInstallArgs,
  findWindowsInstaller,
  requiredPayloadFiles,
  smokeTestWindowsInstaller,
} from "./smoke-windows-installer.mjs";

function populateFiles(root, files) {
  for (const relPath of files) {
    const fullPath = join(root, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, `fixture:${relPath}`);
  }
}

// Mirrors libuv's Windows make_program_args + quote_cmd_arg behavior so tests verify the exact
// raw lpCommandLine string NSIS receives via GetCommandLineW().
function buildWindowsCommandLine(exe, args, options = {}) {
  const argv = [options.argv0 || exe, ...args];
  if (options.windowsVerbatimArguments) {
    return argv.join(" ");
  }
  return argv
    .map((arg) => {
      if (!/[ \t"]/.test(arg)) return arg;
      return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
    })
    .join(" ");
}

// Faithful port of NSIS FileFunc.nsh GetParameters + GetOptions (after NSIS strips trailing /D=).
function parseNsisGetOptions(rawCommandLine, option) {
  // NSIS strips `/D=<dir>` from $CMDLINE before running script callbacks.
  const dIdx = rawCommandLine.indexOf(" /D=");
  const cmdline = dIdx >= 0 ? rawCommandLine.slice(0, dIdx) : rawCommandLine;

  // GetParameters: strip argv[0] (quoted or space-delimited) and trim surrounding spaces.
  const sep = cmdline.startsWith('"') ? '"' : " ";
  const sepEnd = cmdline.indexOf(sep, 2);
  let params = (sepEnd >= 0 ? cmdline.slice(sepEnd + 1) : "").trim();

  // GetOptionsBody: char 0 of `option` is the option delimiter; quotes ", ', ` protect delimiters.
  const delim = option[0];
  const rest = option.slice(1);
  let found = false;

  while (true) {
    let quote = "";
    let cutAt = params.length;
    let matchedLeft = false;

    for (let i = 0; i < params.length; i++) {
      const ch = params[i];
      if (ch === '"' || ch === "'" || ch === "`") {
        if (!quote) quote = ch;
        else if (quote === ch) quote = "";
        continue;
      }
      if (quote) continue;
      if (ch !== delim) continue;

      if (!found) {
        if (params.slice(i + 1, i + 1 + rest.length).toLowerCase() === rest.toLowerCase()) {
          params = params.slice(i + 1 + rest.length).replace(/^ +/, "");
          found = true;
          matchedLeft = true;
          break;
        }
      } else {
        cutAt = i;
        break;
      }
    }

    if (matchedLeft) continue;
    if (!found) return null;

    let value = params.slice(0, cutAt).replace(/ +$/, "");
    if (
      value.length >= 2 &&
      value[0] === value[value.length - 1] &&
      (value[0] === '"' || value[0] === "'" || value[0] === "`")
    ) {
      value = value.slice(1, -1);
    }
    return value;
  }
}

test("smokeTestWindowsInstaller passes slot-based ARM64 install and runs uninstaller cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "smoke-win-installer test-"));
  const distDir = join(root, "dist");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "MyBuddy-1.2.3-win-arm64.exe"), "installer");
  writeFileSync(join(distDir, "MyBuddy-1.2.3-win-arm64.zip"), "zip");

  const calls = [];
  let createdInstallDir = "";
  const fakeSpawn = (exe, args, spawnOptions) => {
    calls.push({ exe, args, options: spawnOptions });
    if (exe.endsWith("-win-arm64.exe")) {
      const dirArg = args[args.length - 1];
      assert.equal(args[0], "/S");
      assert.ok(dirArg.startsWith("/D="), "NSIS /D= argument must be last");
      assert.equal(spawnOptions.windowsVerbatimArguments, true);
      assert.equal(spawnOptions.argv0, `"${exe}"`);

      const cmdline = buildWindowsCommandLine(exe, args, spawnOptions);
      const logPath = parseNsisGetOptions(cmdline, "--installer-log=");
      assert.ok(logPath && logPath.endsWith("installer-smoke.jsonl"), `NSIS GetOptions parsed wrong logPath: ${logPath}`);

      const installDir = dirArg.slice("/D=".length);
      createdInstallDir = installDir;
      mkdirSync(installDir, { recursive: true });
      writeFileSync(join(installDir, "MyBuddy.exe"), "stub-launcher");
      writeFileSync(join(installDir, "Uninstall MyBuddy.exe"), "uninstaller");
      populateFiles(join(installDir, "app-1.2.3"), requiredPayloadFiles("arm64"));
      writeFileSync(
        logPath,
        [
          JSON.stringify({ schemaVersion: 1, event: "session-begin", message: "event=session-begin" }),
          JSON.stringify({ schemaVersion: 1, event: "session-end", message: "event=session-end result=success detail=customInstall" }),
        ].join("\r\n") + "\r\n"
      );
      return { status: 0, stdout: "", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };

  try {
    const result = smokeTestWindowsInstaller("arm64", distDir, { spawn: fakeSpawn, tempRoot: root });
    assert.equal(result.logEntries, 2);
    assert.ok(result.payloadRoot.endsWith("app-1.2.3"));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].exe.endsWith("Uninstall MyBuddy.exe"));
    assert.deepEqual(calls[1].args, ["/S", `_?=${createdInstallDir}`]);
    assert.equal(calls[1].options.windowsVerbatimArguments, true);
    assert.equal(calls[1].options.argv0, `"${calls[1].exe}"`);
    assert.equal(existsSync(createdInstallDir), false, "smoke install dir should be cleaned up");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("buildNsisInstallArgs survives NSIS FileFunc.nsh GetOptions dash-delimiter parsing", () => {
  const exe = "D:\\a\\mybuddyRunner\\desktop dist\\MyBuddy-1.2.3-win-arm64.exe";
  const logPath = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\mybuddy-smoke-arm64-P4loFj\\installer-smoke.jsonl";
  const installDir = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\mybuddy-smoke-arm64-P4loFj\\install";

  // Regression guard: unquoted --installer-log=<path> gets truncated at the first '-'.
  const brokenUnquoted = buildWindowsCommandLine(exe, ["/S", `--installer-log=${logPath}`, `/D=${installDir}`]);
  assert.equal(parseNsisGetOptions(brokenUnquoted, "--installer-log="), "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\mybuddy");

  // Regression guard: without windowsVerbatimArguments, libuv wraps/escapes the whole arg so GetOptions misses it.
  const args = buildNsisInstallArgs(logPath, installDir);
  const brokenEscaped = buildWindowsCommandLine(exe, args, { windowsVerbatimArguments: false });
  assert.equal(parseNsisGetOptions(brokenEscaped, "--installer-log="), null);

  // Verbatim invocation with quoted argv0 and quoted --installer-log value parses the full path.
  const validCmdline = buildWindowsCommandLine(exe, args, { argv0: `"${exe}"`, windowsVerbatimArguments: true });
  assert.equal(parseNsisGetOptions(validCmdline, "--installer-log="), logPath);
  assert.ok(validCmdline.endsWith(` /D=${installDir}`));
});

test("smokeTestWindowsInstaller rejects non-zero installer exit, missing runtime files, or missing success log", () => {
  const root = mkdtempSync(join(tmpdir(), "smoke-win-installer-fail-"));
  const distDir = join(root, "dist");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "MyBuddy-1.2.3-win-x64.exe"), "installer");

  try {
    assert.throws(
      () =>
        smokeTestWindowsInstaller("x64", distDir, {
          tempRoot: root,
          spawn: () => ({ status: 2, stdout: "", stderr: "Error opening ZIP file" }),
        }),
      /silent install failed \(exit=2/
    );

    assert.throws(
      () =>
        smokeTestWindowsInstaller("x64", distDir, {
          tempRoot: root,
          spawn: (exe, args, spawnOptions) => {
            const installDir = args[args.length - 1].slice("/D=".length);
            const logPath = parseNsisGetOptions(buildWindowsCommandLine(exe, args, spawnOptions), "--installer-log=");
            mkdirSync(installDir, { recursive: true });
            writeFileSync(join(installDir, "MyBuddy.exe"), "stub");
            writeFileSync(logPath, JSON.stringify({ event: "session-end", message: "result=success" }) + "\n");
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      /missing\/empty.*ffmpeg\.dll/
    );

    assert.throws(
      () =>
        smokeTestWindowsInstaller("x64", distDir, {
          tempRoot: root,
          spawn: (exe, args, spawnOptions) => {
            const installDir = args[args.length - 1].slice("/D=".length);
            const logPath = parseNsisGetOptions(buildWindowsCommandLine(exe, args, spawnOptions), "--installer-log=");
            populateFiles(installDir, requiredPayloadFiles("x64"));
            writeFileSync(logPath, JSON.stringify({ event: "session-begin", message: "start" }) + "\n");
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      /did not record a valid session-end success JSONL entry/
    );

    assert.throws(() => findWindowsInstaller(distDir, "arm64"), /Expected exactly one Windows arm64 installer/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

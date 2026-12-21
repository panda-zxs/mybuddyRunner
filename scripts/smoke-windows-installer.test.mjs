import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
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

test("smokeTestWindowsInstaller passes slot-based ARM64 install and runs uninstaller cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "smoke-win-installer-test-"));
  const distDir = join(root, "dist");
  mkdirSync(distDir);
  writeFileSync(join(distDir, "MyBuddy-1.2.3-win-arm64.exe"), "installer");
  writeFileSync(join(distDir, "MyBuddy-1.2.3-win-arm64.zip"), "zip");

  const calls = [];
  let createdInstallDir = "";
  const fakeSpawn = (exe, args) => {
    calls.push({ exe, args });
    if (exe.endsWith("-win-arm64.exe")) {
      const logArg = args.find((arg) => arg.startsWith("--installer-log="));
      const dirArg = args[args.length - 1];
      assert.equal(args[0], "/S");
      assert.ok(dirArg.startsWith("/D="), "NSIS /D= argument must be last");
      const logPath = logArg.slice("--installer-log=".length);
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
    assert.equal(existsSync(createdInstallDir), false, "smoke install dir should be cleaned up");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
          spawn: (_exe, args) => {
            const installDir = args[args.length - 1].slice("/D=".length);
            const logPath = args.find((arg) => arg.startsWith("--installer-log=")).slice("--installer-log=".length);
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
          spawn: (_exe, args) => {
            const installDir = args[args.length - 1].slice("/D=".length);
            const logPath = args.find((arg) => arg.startsWith("--installer-log=")).slice("--installer-log=".length);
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

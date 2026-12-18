import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./check-macos-dylibs.sh", import.meta.url));

function runWithMockOtool(otoolStdout) {
  const dir = mkdtempSync(join(tmpdir(), "check-macos-dylibs-test-"));
  try {
    const binDir = join(dir, "bin");
    const fakeOtool = join(binDir, "otool");
    const targetBin = join(dir, "mybuddy-core");
    const outputFile = join(dir, "otool-output.txt");

    spawnSync("mkdir", ["-p", binDir]);
    writeFileSync(targetBin, "stub");
    writeFileSync(outputFile, otoolStdout);
    writeFileSync(
      fakeOtool,
      `#!/usr/bin/env bash\ncat "${outputFile}"\n`,
    );
    chmodSync(fakeOtool, 0o755);

    const env = {
      ...process.env,
      PATH: `${binDir}:${process.env.PATH || "/usr/bin:/bin"}`,
    };
    return spawnSync("/bin/bash", [scriptPath, targetBin], {
      encoding: "utf8",
      env,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("accepts binaries linked only against macOS system libraries", () => {
  const result = runWithMockOtool(
    [
      "mybuddy-core:",
      "\t/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation (compatibility version 150.0.0, current version 3423.0.0)",
      "\t/System/Library/Frameworks/Security.framework/Versions/A/Security (compatibility version 1.0.0, current version 61439.101.1)",
      "\t/usr/lib/libiconv.2.dylib (compatibility version 7.0.0, current version 7.0.0)",
      "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)",
      "",
    ].join("\n"),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Verified 4 macOS system dynamic libraries/);
});

test("rejects Intel Homebrew dynamic libraries such as /usr/local/opt/libgit2", () => {
  const result = runWithMockOtool(
    [
      "mybuddy-core:",
      "\t/usr/local/opt/libgit2/lib/libgit2.1.9.dylib (compatibility version 1.9.0, current version 1.9.3)",
      "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)",
      "",
    ].join("\n"),
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Disallowed non-system macOS dynamic libraries/);
  assert.match(result.stderr, /\/usr\/local\/opt\/libgit2\/lib\/libgit2\.1\.9\.dylib/);
});

test("rejects Apple Silicon Homebrew, rpath, and path-traversal dependencies", () => {
  const result = runWithMockOtool(
    [
      "mybuddy-core:",
      "\t/opt/homebrew/opt/xz/lib/liblzma.5.dylib (compatibility version 14.0.0, current version 14.1.0)",
      "\t@rpath/libcustom.dylib (compatibility version 1.0.0, current version 1.0.0)",
      "\t/usr/lib/../local/opt/bzip2/lib/libbz2.1.dylib (compatibility version 1.0.0, current version 1.0.8)",
      "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)",
      "",
    ].join("\n"),
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\/opt\/homebrew\/opt\/xz\/lib\/liblzma\.5\.dylib/);
  assert.match(result.stderr, /@rpath\/libcustom\.dylib/);
  assert.match(result.stderr, /\/usr\/lib\/\.\.\/local\/opt\/bzip2\/lib\/libbz2\.1\.dylib/);
});

test("rejects non-Mach-O or malformed otool output missing libSystem.B.dylib", () => {
  const result = runWithMockOtool("mybuddy-core: is not an object file\n");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /missing \/usr\/lib\/libSystem\.B\.dylib/);
});

test("fails with exit code 2 when target binary does not exist", () => {
  const result = spawnSync("/bin/bash", [scriptPath, "/nonexistent/mybuddy-core"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Binary not found/);
});

if (process.platform === "darwin") {
  test("verifies a real macOS system binary with /usr/bin/otool", () => {
    const result = spawnSync("/bin/bash", [scriptPath, "/usr/bin/true"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Verified \d+ macOS system dynamic libraries/);
  });
}

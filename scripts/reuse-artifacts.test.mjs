import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkDesktopPackages } from "./desktop-artifacts.mjs";

test("a missing or mismatched installer pair fails the platform before completion", () => {
  const version = "1.2.3-build.4";
  for (const [target, suffix] of [["windows-x64", ".exe"], ["darwin-x64", ".zip"], ["linux-arm64", ".AppImage"]]) {
    const primary = `MyBuddy-${version}-${target}${suffix}`;
    const pair = [primary, primary + ".blockmap"];
    assert.doesNotThrow(() => checkDesktopPackages(target, pair, version));
    assert.throws(() => checkDesktopPackages(target, pair, "1.2.3-build.5"), /missing Desktop/);
    assert.throws(() => checkDesktopPackages(target, [primary, "other.blockmap"], version), /missing Desktop/);
  }
});

test("each optional Windows ZIP must have its own blockmap before upload", () => {
  const version = "1.2.3-build.4";
  const base = `MyBuddy-${version}-win-arm64`;
  const installer = [base + ".exe", base + ".exe.blockmap"];
  const zip = base + ".zip";
  const complete = [...installer, zip, zip + ".blockmap"];
  const check = files => checkDesktopPackages("windows-arm64", files, version);
  assert.doesNotThrow(() => check(installer));
  assert.doesNotThrow(() => check(complete));
  assert.throws(() => check([...installer, zip, "other.zip.blockmap"]), /missing Desktop ZIP blockmap/);
  assert.throws(() => check([...complete, base + "-portable.zip"]), /missing Desktop ZIP blockmap/);
});

test("a rebuilt Desktop reuses immutable files and regenerates only missing blockmaps from the restored bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "runner-restore-"));
  try {
    const out = join(root, "desktop-dist");
    const output = join(root, "github-output");
    const setup = join(root, "fetch.mjs");
    mkdirSync(out);
    for (const name of ["bundle.exe", "bundle.zip", "bundle.exe.blockmap", "bundle.zip.blockmap"]) {
      writeFileSync(join(out, name), "new " + name);
    }
    writeFileSync(setup, `
      import assert from "node:assert/strict";
      import { createHash } from "node:crypto";
      globalThis.fetch = async (url, options) => {
        assert.equal(options.headers["X-MyBuddy-Task-Attempt"], "2");
        const name = url.pathname.split("/").at(-1);
        if (name === "bundle.exe.blockmap") return new Response(null, { status: 404 });
        const bytes = "registered " + name;
        return new Response(bytes, { headers: {
          "Content-Length": String(bytes.length),
          "X-Content-SHA256": createHash("sha256").update(bytes).digest("hex"),
        } });
      };
    `);
    execFileSync(process.execPath, ["--import", setup, new URL("./reuse-artifacts.mjs", import.meta.url).pathname, "windows-x64", out], {
      env: { UPDATE_SERVER_URL: "https://updates.example", TASK_ID: "bt_0102030405060708090a0b0c", TASK_ATTEMPT: "2", MYBUDDY_BUILD_SECRET: "fixture-secret", GITHUB_OUTPUT: output },
    });
    const repair = readFileSync(output, "utf8").trim();
    assert.equal(repair, 'rebuild_blockmaps=["bundle.exe"]');
    const builder = join(root, "node_modules/electron-builder");
    const targets = join(root, "node_modules/app-builder-lib/out/targets");
    mkdirSync(builder, { recursive: true });
    mkdirSync(targets, { recursive: true });
    writeFileSync(join(builder, "index.js"), "");
    writeFileSync(join(targets, "differentialUpdateInfoBuilder.js"), `
      const fs = require("node:fs");
      exports.createBlockmap = file => fs.writeFileSync(file + ".blockmap", "map of " + fs.readFileSync(file, "utf8"));
    `);
    execFileSync(process.execPath, [new URL("./prepare-blockmaps.mjs", import.meta.url).pathname, root, out], {
      env: { REBUILD_BLOCKMAPS: repair.split("=")[1] },
    });
    assert.equal(readFileSync(join(out, "bundle.exe.blockmap"), "utf8"), "map of registered bundle.exe");
    assert.equal(readFileSync(join(out, "bundle.zip.blockmap"), "utf8"), "registered bundle.zip.blockmap");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

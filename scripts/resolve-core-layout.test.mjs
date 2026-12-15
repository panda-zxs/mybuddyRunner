import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveCoreLayout } from "./resolve-core-layout.mjs";
import { applyCoreVersion } from "./set-core-version.mjs";

test("resolves legacy root Cargo workspace layout and applies version", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-legacy-"));
  try {
    writeFileSync(join(dir, "Cargo.toml"), '[workspace]\n[workspace.package]\nversion = "0.2.100"\n');
    writeFileSync(join(dir, "Cargo.lock"), '[[package]]\nname = "mybuddy-core-app"\nversion = "0.2.100"\n');
    writeFileSync(join(dir, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.95.0"\n');

    const layout = resolveCoreLayout(dir);
    assert.equal(layout.layout, "legacy");
    assert.equal(layout.cargoDir, dir);
    assert.equal(layout.toolchain, "1.95.0");

    assert.equal(applyCoreVersion(dir, "v0.2.107"), "0.2.107");
    assert.match(readFileSync(join(dir, "Cargo.toml"), "utf8"), /version = "0\.2\.107"/);
    assert.match(readFileSync(join(dir, "Cargo.lock"), "utf8"), /version = "0\.2\.107"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves v5 codex-rs Cargo workspace layout (integration branch) and applies version", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-v5-"));
  try {
    mkdirSync(join(dir, "codex-rs"), { recursive: true });
    mkdirSync(join(dir, "mybuddy-rs", "mybuddy-core-app"), { recursive: true });
    writeFileSync(join(dir, "codex-rs", "Cargo.toml"), '[workspace]\nmembers = ["../mybuddy-rs/mybuddy-core-app"]\n');
    writeFileSync(join(dir, "codex-rs", "rust-toolchain.toml"), '[toolchain]\nchannel = "1.99.1"\n');
    writeFileSync(join(dir, "codex-rs", "Cargo.lock"), '[[package]]\nname = "mybuddy-core-app"\nversion = "0.1.0"\n');
    writeFileSync(
      join(dir, "mybuddy-rs", "mybuddy-core-app", "Cargo.toml"),
      '[package]\nworkspace = "../../codex-rs"\nname = "mybuddy-core-app"\nversion = "0.1.0"\n',
    );

    const layout = resolveCoreLayout(dir);
    assert.equal(layout.layout, "codex-v5");
    assert.equal(layout.cargoDir, join(dir, "codex-rs"));
    assert.equal(layout.toolchain, "1.99.1");
    assert.match(layout.cacheWorkspace, /\/codex-rs -> target$/);

    assert.equal(applyCoreVersion(dir, "v0.3.0"), "0.3.0");
    assert.match(
      readFileSync(join(dir, "mybuddy-rs", "mybuddy-core-app", "Cargo.toml"), "utf8"),
      /version = "0\.3\.0"/,
    );
    assert.match(readFileSync(join(dir, "codex-rs", "Cargo.lock"), "utf8"), /version = "0\.3\.0"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

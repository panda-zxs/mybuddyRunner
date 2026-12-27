import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { matrices, validatePlan, verifyPlanDigest } from "./plan.mjs";

const id = "bt_0102030405060708090a0b0c";
const core = { repository: "core", tag: "v0.2.2", commit: "a".repeat(40) };
const desktop = { repository: "desktop", tag: "v0.2.2", commit: "b".repeat(40) };
function plan(mode = "bundle", changes = {}) {
  return {
    schemaVersion: 3, taskId: id, mode, channel: "internal", targets: ["darwin-arm64", "windows-x64"],
    ...(mode === "core" ? {} : { uiVersion: "0.2.2", coreVersion: "0.2.2", buildNumber: 1, applicationVersion: "0.2.2-build.1" }),
    sources: mode === "core" ? { core } : mode === "desktop" ? { desktop } : { core, desktop },
    ...(mode === "desktop" ? { coreReleaseId: "c".repeat(32) } : {}),
    ...changes,
  };
}

test("validates Core, Desktop and bundle plans without an external SDK source", () => {
  for (const mode of ["core", "desktop", "bundle"]) {
    const selected = validatePlan(plan(mode), id);
    assert.equal(matrices(selected).desktop.include.length, 2);
    assert.deepEqual(Object.keys(selected.sources).sort(), mode === "core" ? ["core"] : mode === "desktop" ? ["desktop"] : ["core", "desktop"]);
  }
});
test("rejects pre-migration plans, extraneous sources and invalid targets", () => {
  for (const schemaVersion of [1, 2]) assert.throws(() => validatePlan(plan("core", { schemaVersion }), id), /invalid task plan/);
  assert.throws(() => validatePlan(plan("core", { targets: ["android"] }), id), /invalid task targets/);
  assert.throws(() => validatePlan(plan("core", { sources: { core, retired: core } }), id), /invalid task sources/);
  assert.throws(() => validatePlan(plan("core", { sources: { core: { ...core, commit: "main" } } }), id), /invalid source selection/);
});
test("requires Core v0.2.2 or newer for both source and candidate builds", () => {
  for (const tag of ["v0.2.2", "v0.3.0", "v1.0.0"]) assert.doesNotThrow(() => validatePlan(plan("core", { sources: { core: { ...core, tag } } }), id));
  for (const tag of ["v0.1.71", "v0.2.1"]) assert.throws(() => validatePlan(plan("core", { sources: { core: { ...core, tag } } }), id), /unsupported Core version/);
  assert.throws(() => validatePlan(plan("desktop", { coreVersion: "0.2.1" }), id), /unsupported Core version/);
});
test("omits cached Core and completed Desktop targets from retry matrices", () => {
  const selected = validatePlan(plan("bundle", { coreCachedTargets: ["darwin-arm64", "windows-x64"], desktopCachedTargets: ["darwin-arm64"] }), id);
  assert.deepEqual(matrices(selected).core.include, []);
  assert.deepEqual(matrices(selected).desktop.include.map(item => item.target), ["windows-x64"]);
  assert.throws(() => validatePlan(plan("bundle", { coreCachedTargets: ["linux-x64"] }), id), /invalid cached Core targets/);
});
test("three uploaded platforms are omitted and only the missing platform is built", () => {
  const finished = ["darwin-x64", "windows-x64", "windows-arm64"];
  const selected = validatePlan(plan("bundle", {
    targets: ["darwin-arm64", ...finished],
    coreStagedTargets: finished,
    desktopCachedTargets: finished,
  }), id);
  const result = matrices(selected);
  assert.deepEqual(result.platforms.include.map(item => item.target), ["darwin-arm64"]);
  assert.equal(result.coreVerificationNeeded, true);
  const desktopOnly = matrices(validatePlan({ ...selected, coreStagedTargets: selected.targets }, id));
  assert.equal(desktopOnly.coreNeeded, false);
  assert.deepEqual(desktopOnly.core.include, []);
  assert.deepEqual(desktopOnly.platforms.include.map(item => [item.target, item.core_needed, item.desktop_needed]), [
    ["darwin-arm64", false, true],
  ]);
  assert.equal(desktopOnly.coreVerificationNeeded, true);
});
test("staged Core still needs verification when no platform jobs remain", () => {
  for (const mode of ["bundle", "core"]) {
    const selected = validatePlan(plan(mode, {
      coreCachedTargets: ["windows-x64"],
      coreStagedTargets: ["darwin-arm64"],
      ...(mode === "bundle" ? { desktopCachedTargets: ["darwin-arm64", "windows-x64"] } : {}),
    }), id);
    const result = matrices(selected);
    assert.deepEqual(result.platforms.include, []);
    assert.equal(result.coreVerificationNeeded, true);
    const verified = matrices({ ...selected, coreCachedTargets: selected.targets, coreStagedTargets: [] });
    assert.equal(verified.coreVerificationNeeded, false);
  }
});
test("staged Core must be in this task and distinct from verified Core", () => {
  for (const coreStagedTargets of [null, "windows-x64", ["linux-x64"], ["windows-x64", "windows-x64"], ["darwin-arm64"]]) {
    assert.throws(() => validatePlan(plan("bundle", { coreCachedTargets: ["darwin-arm64"], coreStagedTargets }), id), /invalid staged Core/);
  }
  assert.throws(() => validatePlan(plan("desktop", { coreStagedTargets: ["windows-x64"] }), id), /invalid staged Core/);
});
test("uses branded binaries and native Windows ARM64 runners", () => {
  const selected = validatePlan(plan("bundle", { targets: ["darwin-arm64", "windows-x64", "windows-arm64"] }), id);
  const definitions = matrices(selected).core.include;
  assert.equal(definitions[0].binary, "mybuddy-core");
  assert.equal(definitions[1].binary, "mybuddy-core.exe");
  assert.equal(definitions[2].os, "windows-11-arm");
  assert.equal(definitions[2].arch, "arm64");
});
test("validates managed application version and immutable plan digest", () => {
  assert.throws(() => validatePlan(plan("bundle", { applicationVersion: "0.2.2-build.2" }), id), /managed application version/);
  const raw = JSON.stringify(plan());
  const digest = createHash("sha256").update(raw).digest("hex");
  assert.doesNotThrow(() => verifyPlanDigest(raw, digest));
  assert.throws(() => verifyPlanDigest(raw + " ", digest), /task plan digest mismatch/);
});

test('platform pipelines isolate Core and Desktop cache decisions per target and omit fully cached targets', () => {
  const result = matrices({ mode: 'bundle', targets: ['darwin-arm64', 'windows-x64'], coreCachedTargets: ['darwin-arm64'], desktopCachedTargets: ['windows-x64'] });
  assert.deepEqual(result.platforms.include.map(({ target, core_needed, desktop_needed }) => ({ target, core_needed, desktop_needed })), [
    { target: 'darwin-arm64', core_needed: false, desktop_needed: true },
    { target: 'windows-x64', core_needed: true, desktop_needed: false },
  ]);
  const partialSkip = matrices({ mode: 'bundle', targets: ['darwin-arm64', 'windows-x64'], coreCachedTargets: ['darwin-arm64', 'windows-x64'], desktopCachedTargets: ['darwin-arm64'] });
  assert.deepEqual(partialSkip.platforms.include.map((item) => item.target), ['windows-x64']);
  const allCached = matrices({ mode: 'bundle', targets: ['darwin-arm64'], coreCachedTargets: ['darwin-arm64'], desktopCachedTargets: ['darwin-arm64'] });
  assert.deepEqual(allCached.platforms.include, []);
  assert.equal(matrices({ mode: 'desktop', targets: ['windows-x64'] }).platforms.include[0].core_needed, false);
  assert.equal(matrices({ mode: 'core', targets: ['windows-x64'] }).platforms.include[0].desktop_needed, false);
  const macOSRunners = matrices({ mode: 'bundle', targets: ['darwin-arm64', 'darwin-x64'] }).platforms.include.map(({ target, coreOS, desktopOS }) => ({ target, coreOS, desktopOS }));
  assert.deepEqual(macOSRunners, [
    { target: 'darwin-arm64', coreOS: 'macos-26', desktopOS: 'macos-26' },
    { target: 'darwin-x64', coreOS: 'macos-15-intel', desktopOS: 'macos-15-intel' },
  ]);
});

test('completion requirements reflect the selected task mode and unfinished targets', () => {
  const targets = ['windows-x64'];
  for (const [mode, coreNeeded, desktopNeeded] of [['desktop', false, true], ['core', true, false], ['bundle', true, true]]) {
    const result = matrices({ mode, targets });
    assert.deepEqual([result.coreNeeded, result.desktopNeeded], [coreNeeded, desktopNeeded]);
  }
  const cached = matrices({ mode: 'bundle', targets, coreCachedTargets: targets, desktopCachedTargets: targets });
  assert.deepEqual([cached.coreNeeded, cached.desktopNeeded], [false, false]);
});

test('keeps the legacy routing of schema 3 plans when they retry', () => {
  const defaultPlan = validatePlan(plan('bundle', { channel: 'stable' }), id);
  assert.equal(matrices(defaultPlan).desktopBranch, 'master');
  assert.equal(matrices(defaultPlan).desktopRuntime, 'electron');

  const tauriPlan = validatePlan(plan('bundle', {
    desktopBranch: 'tauri',
    targets: ['darwin-arm64', 'darwin-x64', 'windows-x64', 'windows-arm64'],
    sources: { core, desktop: { ...desktop, branch: 'tauri' } },
  }), id);
  assert.equal(matrices(tauriPlan).desktopBranch, 'tauri');
  assert.equal(matrices(tauriPlan).desktopRuntime, 'tauri');

  assert.throws(() => validatePlan(plan('bundle', { desktopBranch: 'dev' }), id), /invalid desktop branch/);
  assert.throws(() => validatePlan(plan('bundle', {
    desktopBranch: 'tauri',
    sources: { core, desktop: { ...desktop, branch: 'master' } },
  }), id), /invalid desktop branch/);
  assert.throws(() => validatePlan(plan('bundle', {
    desktopBranch: 'tauri',
    targets: ['darwin-arm64', 'linux-x64'],
  }), id), /invalid Tauri desktop targets/);
});

test('routes schema 4 desktop and bundle plans using their frozen runtime', () => {
  const masterElectronPlan = validatePlan(plan('bundle', {
    schemaVersion: 4,
    channel: 'stable',
    desktopBranch: 'master',
    desktopRuntime: 'electron',
    sources: { core: { ...core, branch: 'master' }, desktop: { ...desktop, branch: 'master' } },
    targets: ['darwin-arm64', 'linux-x64'],
  }), id);
  assert.equal(matrices(masterElectronPlan).desktopBranch, 'master');
  assert.equal(matrices(masterElectronPlan).desktopRuntime, 'electron');

  const integrationElectronPlan = validatePlan(plan('bundle', {
    schemaVersion: 4,
    channel: 'stable',
    desktopBranch: 'integration',
    desktopRuntime: 'electron',
    sources: { core: { ...core, branch: 'integration' }, desktop: { ...desktop, branch: 'integration' } },
    targets: ['darwin-arm64', 'windows-x64', 'linux-x64', 'linux-arm64'],
  }), id);
  assert.equal(matrices(integrationElectronPlan).desktopBranch, 'integration');
  assert.equal(matrices(integrationElectronPlan).desktopRuntime, 'electron');

  const tauriBranchPlan = validatePlan(plan('bundle', {
    schemaVersion: 4,
    channel: 'stable',
    desktopBranch: 'tauri',
    desktopRuntime: 'tauri',
    sources: { core: { ...core, branch: 'tauri' }, desktop: { ...desktop, branch: 'tauri' } },
  }), id);
  assert.equal(matrices(tauriBranchPlan).desktopBranch, 'tauri');
  assert.equal(matrices(tauriBranchPlan).desktopRuntime, 'tauri');

  // Historical schema 4 plans created during the Tauri-on-master window still retry safely.
  const historicalMasterTauri = validatePlan(plan('desktop', {
    schemaVersion: 4,
    channel: 'stable',
    desktopBranch: 'master',
    desktopRuntime: 'tauri',
    sources: { desktop: { ...desktop, branch: 'master' } },
  }), id);
  assert.equal(matrices(historicalMasterTauri).desktopBranch, 'master');
  assert.equal(matrices(historicalMasterTauri).desktopRuntime, 'tauri');

  const historicalElectronBranch = validatePlan(plan('bundle', {
    schemaVersion: 4,
    channel: 'internal',
    desktopBranch: 'electron',
    desktopRuntime: 'electron',
    sources: { core: { ...core, branch: 'electron' }, desktop: { ...desktop, branch: 'electron' } },
    targets: ['linux-x64'],
  }), id);
  assert.equal(matrices(historicalElectronBranch).desktopBranch, 'electron');
  assert.equal(matrices(historicalElectronBranch).desktopRuntime, 'electron');
});

test('rejects schema 4 plans with missing or inconsistent Desktop provenance', () => {
  const selected = plan('bundle', {
    schemaVersion: 4,
    channel: 'stable',
    desktopBranch: 'tauri',
    desktopRuntime: 'tauri',
    sources: { core: { ...core, branch: 'tauri' }, desktop: { ...desktop, branch: 'tauri' } },
  });
  assert.doesNotThrow(() => validatePlan(selected, id));
  assert.throws(() => validatePlan({ ...selected, desktopBranch: undefined }, id), /invalid desktop branch/);
  assert.throws(() => validatePlan({ ...selected, desktopBranch: 'dev' }, id), /invalid desktop branch/);
  assert.throws(() => validatePlan({ ...selected, desktopRuntime: undefined }, id), /invalid desktop runtime/);
  assert.throws(() => validatePlan({ ...selected, desktopRuntime: 'native' }, id), /invalid desktop runtime/);
  assert.throws(() => validatePlan({ ...selected, sources: { core: selected.sources.core, desktop } }, id), /invalid desktop branch/);
  assert.throws(() => validatePlan({ ...selected, sources: { ...selected.sources, core: { ...core, branch: 'master' } } }, id), /invalid desktop branch/);
  assert.throws(() => validatePlan({ ...selected, targets: ['linux-arm64'] }, id), /invalid Tauri desktop targets/);
});

test('keeps standalone Core targets independent of Desktop routing in schema 4', () => {
  const corePlan = validatePlan(plan('core', { schemaVersion: 4, targets: ['linux-arm64'] }), id);
  const result = matrices(corePlan);
  assert.equal(result.desktopRuntime, '');
  assert.equal(result.platforms.include[0].core_needed, true);
  assert.equal(result.platforms.include[0].desktop_needed, false);
  assert.throws(() => validatePlan({ ...corePlan, desktopRuntime: 'tauri' }, id), /unexpected desktop branch/);
});

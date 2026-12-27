import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { load } from "js-yaml";
import { matrices } from "./plan.mjs";

const mainWorkflow = readFileSync(new URL("../.github/workflows/build.yml", import.meta.url), "utf8");
const platformWorkflow = readFileSync(new URL("../.github/workflows/platform.yml", import.meta.url), "utf8");
const legacyWorkflow = readFileSync(new URL("../.github/workflows/macos-legacy-build.yml", import.meta.url), "utf8");
const workflow = mainWorkflow + "\n" + platformWorkflow;

test("each platform checks task state even when only a failed job is rerun", () => {
  const parsed = load(platformWorkflow);
  for (const job of [parsed.jobs.core, parsed.jobs.desktop]) {
    const check = job.steps.findIndex(step => step.name === "Check task accepts uploads");
    const firstCache = job.steps.findIndex(step => step.uses?.startsWith("actions/cache/restore@"));
    assert.ok(check >= 0 && check < firstCache);
    assert.equal(job.steps[check].run, "node scripts/task-state.mjs");
    assert.equal(job.steps[check]["continue-on-error"], undefined);
    assert.equal(job.steps[check].env.MYBUDDY_BUILD_SECRET, "${{ secrets.MYBUDDY_BUILD_SECRET }}");
  }
});

test("supports explicit desktop_runtime routing for Electron and Tauri in the unified platform pipeline", () => {
  const fetchPlan = readFileSync(new URL("./fetch-plan.mjs", import.meta.url), "utf8");
  assert.ok(fetchPlan.includes("desktop_branch=${result.desktopBranch}"));
  assert.ok(fetchPlan.includes("desktop_runtime=${result.desktopRuntime}"));
  assert.match(mainWorkflow, /desktop_runtime: \$\{\{ steps\.plan\.outputs\.desktop_runtime \}\}/);
  assert.match(mainWorkflow, /run-name: MyBuddy managed build \(\$\{\{ inputs\.task_id \}\}\)/);
  assert.match(mainWorkflow, /TASK_ATTEMPT: \$\{\{ needs\.prepare\.outputs\.task_attempt \}\}/);
  assert.equal(load(mainWorkflow).jobs.platforms.with.task_attempt, "${{ needs.prepare.outputs.task_attempt }}");
  assert.equal(load(platformWorkflow).env.TASK_ATTEMPT, "${{ inputs.task_attempt }}");
  assert.match(mainWorkflow, /desktop_runtime: \$\{\{ needs\.prepare\.outputs\.desktop_runtime \}\}/);
  const platform = load(platformWorkflow);
  assert.deepEqual(platform.on.workflow_call.inputs.desktop_runtime, { type: "string", required: true });
  const desktopSteps = platform.jobs.desktop.steps;
  const verifySource = desktopSteps.findIndex(step => step.run === "node scripts/verify-desktop-source.mjs");
  assert.ok(verifySource > desktopSteps.findIndex(step => step.name === "Extract source on Windows"));
  assert.ok(verifySource < desktopSteps.findIndex(step => step.name === "Build Desktop"));
  assert.equal(desktopSteps[verifySource].env.DESKTOP_RUNTIME, "${{ inputs.desktop_runtime }}");
  assert.match(platformWorkflow, /if: steps\.packaged\.outputs\.cache-hit != 'true' && inputs\.desktop_runtime == 'tauri'/);
  assert.match(platformWorkflow, /if: steps\.packaged\.outputs\.cache-hit != 'true' && inputs\.desktop_runtime != 'tauri'/);
  assert.match(platformWorkflow, /if \[ "\$\{\{ inputs\.desktop_runtime \}\}" = tauri \]; then\n\s+DESKTOP_CMD="node \$GITHUB_WORKSPACE\/scripts\/build-tauri-desktop\.mjs \$\{\{ matrix\.platform \}\} \$\{\{ matrix\.arch \}\}"/);
});

test("only failed work requests retry and staged Core must pass verification", () => {
  const fetchPlan = readFileSync(new URL('./fetch-plan.mjs', import.meta.url), 'utf8');
  assert.ok(fetchPlan.includes('core_needed=${result.coreNeeded}'));
  assert.ok(fetchPlan.includes('core_verification_needed=${result.coreVerificationNeeded}'));
  assert.ok(fetchPlan.includes('desktop_needed=${result.desktopNeeded}'));
  const jobs = load(mainWorkflow).jobs;
  assert.equal(jobs.prepare.outputs.core_verification_needed, '${{ steps.plan.outputs.core_verification_needed }}');
  assert.equal(jobs["verify-core"].if, "needs.prepare.outputs.core_verification_needed == 'true'");
  assert.equal(jobs.platforms.strategy['fail-fast'], false);
  const targets = ['windows-x64'];
  const cached = { coreCachedTargets: targets, desktopCachedTargets: targets };
  const staged = { coreStagedTargets: targets, desktopCachedTargets: targets };
  // Expected values are task success / Core verified / retry allowed.
  for (const [mode, verify, platform, plan, expected, classified = '', prepare = 'success'] of [
    ['desktop', 'skipped', 'success', {}, 'true/false/false'],
    ['desktop', 'skipped', 'failure', {}, 'false/false/true'],
    ['bundle', 'failure', 'success', {}, 'false/false/true'],
    ['bundle', 'skipped', 'success', {}, 'false/false/false'],
    ['bundle', 'success', 'failure', {}, 'false/true/true'],
    ['bundle', 'success', 'success', {}, 'true/true/false'],
    ['bundle', 'skipped', 'skipped', cached, 'true/true/false'],
    ['bundle', 'failure', 'skipped', staged, 'false/false/true'],
    ['bundle', 'skipped', 'skipped', staged, 'false/false/false'],
    ['bundle', 'success', 'skipped', staged, 'true/true/false'],
    ['bundle', 'failure', 'cancelled', {}, 'false/false/true', 'true'],
    ['bundle', 'failure', 'cancelled', {}, 'false/false/false', 'false'],
    ['bundle', 'success', 'cancelled', {}, 'false/true/false'],
    ['bundle', 'success', 'cancelled', {}, 'false/true/true', 'true'],
    ['core', 'cancelled', 'skipped', { coreStagedTargets: targets }, 'false/false/true', 'true'],
    ['bundle', 'failure', 'failure', {}, 'false/false/false', '', 'failure'],
  ]) {
    const requirements = matrices({ mode, targets, ...plan });
    const values = {
      'needs.prepare.result': prepare,
      'needs.prepare.outputs.mode': mode,
      'needs.prepare.outputs.core_needed': String(requirements.coreNeeded),
      'needs.prepare.outputs.core_verification_needed': String(requirements.coreVerificationNeeded),
      'needs.prepare.outputs.desktop_needed': String(requirements.desktopNeeded),
      'needs.verify-core.result': verify,
      'needs.platforms.result': platform,
    };
    const body = jobs.complete.steps.find(step => step.name === 'Report task result').run
      .replace(/\$\{\{ ([^}]+) \}\}/g, (_, key) => { assert.ok(key in values); return values[key]; })
      .replace(/node scripts\/complete\.mjs[^\n]*/, 'printf "%s/%s/%s" "$SUCCESS" "$CORE_VERIFIED" "$PLATFORM_RETRY"');
    assert.equal(execFileSync('bash', ['-e', '-c', body], { encoding: 'utf8', env: { CLASSIFIED_RETRY: classified } }), expected, `${mode}/${verify}/${platform}`);
  }
});


test("keeps the build secret out of job-wide and business-source environments", () => {
  const beforeJobs = workflow.slice(0, workflow.indexOf("\njobs:"));
  assert.doesNotMatch(beforeJobs, /MYBUDDY_BUILD_SECRET/);
  assert.match(workflow, /Fetch and validate immutable task plan[\s\S]*?env:\n\s+MYBUDDY_BUILD_SECRET:/);
  assert.equal((workflow.match(/persist-credentials: false/g) || []).length, 5);
});

test("does not accept a dispatch-provided server URL", () => {
  assert.doesNotMatch(workflow, /inputs:\n[\s\S]*update_server_url:/);
  assert.equal((workflow.match(/UPDATE_SERVER_URL: \$\{\{ secrets\.MYBUDDY_UPDATE_SERVER_URL \}\}/g) || []).length, 5);
  assert.match(mainWorkflow, /platforms:\n[\s\S]*?uses: \.\/\.github\/workflows\/platform\.yml\n    secrets: inherit\n    with:/);
});

test("uses the MYBUDDY environment, requires only URL and build secret in GitHub, and fetches desktop/signing config from Update Server", () => {
  assert.equal((workflow.match(/environment: MYBUDDY/g) || []).length, 5);
  assert.match(workflow, /outputs:\n[\s\S]*?mode:[\s\S]*?channel: \$\{\{ steps\.plan\.outputs\.channel \}\}/);

  const allWorkflows = workflow + "\n" + legacyWorkflow;
  const referencedSecrets = new Set([...allWorkflows.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  assert.deepEqual([...referencedSecrets].sort(), ["MYBUDDY_BUILD_SECRET", "MYBUDDY_UPDATE_SERVER_URL"]);
  assert.doesNotMatch(allWorkflows, /\bvars\.[A-Za-z0-9_]+/);

  const parsed = load(platformWorkflow);
  const desktopSteps = parsed.jobs.desktop.steps;
  const loadConfig = desktopSteps.findIndex((step) => step.name === "Load Desktop build configuration from Update Server");
  const fingerprint = desktopSteps.findIndex((step) => step.name === "Fingerprint Desktop update configuration");
  const restoreDesktop = desktopSteps.findIndex((step) => step.name === "Restore packaged Desktop files");
  const setupSigning = desktopSteps.findIndex((step) => step.name === "Setup macOS code signing and notary key from Update Server (macOS only)");
  const buildDesktop = desktopSteps.findIndex((step) => step.name === "Build Desktop");

  assert.ok(loadConfig >= 0 && loadConfig < fingerprint && fingerprint < restoreDesktop);
  assert.equal(desktopSteps[loadConfig].run, 'node scripts/prepare-build-config.mjs task "${{ matrix.target }}" --phase desktop');
  assert.equal(desktopSteps[loadConfig].env.MYBUDDY_BUILD_SECRET, "${{ secrets.MYBUDDY_BUILD_SECRET }}");

  assert.ok(setupSigning > restoreDesktop && setupSigning < buildDesktop);
  assert.match(desktopSteps[setupSigning].if, /runner\.os == 'macOS'/);
  assert.equal(desktopSteps[setupSigning].run, 'node scripts/prepare-build-config.mjs task "${{ matrix.target }}" --phase macos-signing');
  assert.equal(desktopSteps[setupSigning].env.MYBUDDY_BUILD_SECRET, "${{ secrets.MYBUDDY_BUILD_SECRET }}");

  const desktopBuild = workflow.slice(workflow.indexOf("      - name: Build Desktop"), workflow.indexOf("      - name: Collect Desktop artifacts"));
  assert.match(desktopBuild, /MYBUDDY_FEEDBACK_BASE_URL: \$\{\{ matrix\.platform != 'linux' && format\('\{0\}\/releases\/\{1\}', secrets\.MYBUDDY_UPDATE_SERVER_URL, inputs\.channel\) \|\| '' \}\}/);
  assert.doesNotMatch(desktopBuild, /MYBUDDY_BUILD_SECRET/);
  assert.match(legacyWorkflow, /node scripts\/prepare-build-config\.mjs legacy "\$RUN_NONCE" --phase all --require-signing/);
});

test("extracts GitLab ZIP sources with platform-native tools into stable paths", () => {
  assert.match(workflow, /ditto -x -k core-source\.zip core-source/);
  assert.match(workflow, /ditto -x -k desktop-source\.zip source/);
  assert.match(workflow, /unzip -q core-source\.zip -d core-source/);
  assert.match(workflow, /unzip -q desktop-source\.zip -d source/);
  assert.equal((platformWorkflow.match(/mv "\$SOURCE_DIR" src\n\s+echo "SOURCE_DIR=src" >> "\$GITHUB_ENV"/g) || []).length, 2);
  assert.match(workflow, /Expand-Archive -Path core-source\.zip -DestinationPath core-source-archive/);
  assert.match(workflow, /Expand-Archive -Path desktop-source\.zip -DestinationPath source-archive/);
  assert.match(workflow, /Get-ChildItem -Force \$sourceDir\.FullName \| Move-Item -Destination core-src/);
  assert.match(workflow, /Get-ChildItem -Force \$sourceDir\.FullName \| Move-Item -Destination src/);
  assert.match(workflow, /SOURCE_DIR=\$\(\(Resolve-Path src\)\.Path\)/);
  assert.doesNotMatch(workflow, /tar -xf (?:core|desktop)-source\.zip/);
});

test("builds Core directly without an external agent SDK source", () => {
  assert.match(workflow, /cargo build --locked --release[^\n]*-p mybuddy-core-app/);
  assert.doesNotMatch(workflow, /source aionrs|configure-aionrs|cargo update -p aion-agent/);
});

test("reuses task-bound Core only through Update Server", () => {
  assert.match(workflow, /core_needed: \$\{\{ steps\.plan\.outputs\.core_needed \}\}/);
  assert.match(workflow, /Download task-bound Core from Update Server[\s\S]*scripts\/download\.mjs dependency/);
  assert.doesNotMatch(workflow, /actions\/download-artifact|Preserve Core binary/);
});

test("binds Desktop packaging to the Core tag selected by Update Server", () => {
  assert.match(workflow, /core_tag: \$\{\{ steps\.plan\.outputs\.core_tag \}\}/);
  assert.match(workflow, /Prepare task-bound Core resources[\s\S]*prepare-core-bundle\.mjs/);
  const desktopBuild = workflow.slice(workflow.indexOf("      - name: Build Desktop"), workflow.indexOf("      - name: Collect Desktop artifacts"));
  assert.match(desktopBuild, /MYBUDDY_BACKEND_LOCAL_BUNDLE_DIR: \$\{\{ github\.workspace \}\}\/core-bundle/);
  assert.match(desktopBuild, /MYBUDDY_BACKEND_VERSION: \$\{\{ inputs\.core_tag \}\}/);
});

test("applies the task-managed MyBuddy and Core versions and avoids the empty Go cache warning", () => {
  assert.match(workflow, /application_version: \$\{\{ steps\.plan\.outputs\.application_version \}\}/);
  assert.match(workflow, /Apply task-managed MyBuddy version[\s\S]*set-application-version\.mjs "\$SOURCE_DIR" "\$\{\{ inputs\.application_version \}\}"/);
  assert.match(mainWorkflow, /Apply task-managed Core version[\s\S]*set-core-version\.mjs "\$SOURCE_DIR" "\$\{\{ needs\.prepare\.outputs\.core_tag \}\}"/);
  assert.match(platformWorkflow, /Apply task-managed Core version[\s\S]*set-core-version\.mjs "\$SOURCE_DIR" "\$\{\{ inputs\.core_tag \}\}"/);
  assert.match(workflow, /actions\/setup-go@v6[\s\S]*?go-version: '1\.24'\n\s+cache: false/);
});

test("preserves host build dependencies and supplements only the target Codex package", () => {
  const installStep = workflow.slice(
    workflow.indexOf("      - name: Install Desktop dependencies"),
    workflow.indexOf("      - name: Apply task-managed MyBuddy version"),
  );
  assert.match(installStep, /bun install --frozen-lockfile\n/);
  assert.match(installStep, /install-target-codex\.mjs" "\$PWD" "\$\{\{ matrix\.platform \}\}" "\$\{\{ matrix\.arch \}\}"/);
  assert.doesNotMatch(installStep, /bun install[^\n]*--os=/);
});

test("disables the unsupported automatic update feed for Linux installers", () => {
  const desktopBuild = workflow.slice(workflow.indexOf("      - name: Build Desktop"), workflow.indexOf("      - name: Collect Desktop artifacts"));
  assert.match(desktopBuild, /matrix\.platform != 'linux'/);
});

test("packages and extracts every Core artifact as ZIP", () => {
  assert.match(workflow, /zip -q -j "\$GITHUB_WORKSPACE\/dist\/mybuddy-core-\$\{\{ matrix\.target \}\}\.zip"/);
  assert.match(workflow, /Compress-Archive[\s\S]*mybuddy-core-\$\{\{ matrix\.target \}\}\.zip/);
  assert.match(workflow, /ditto -x -k core-dependency core-input/);
  assert.match(workflow, /unzip -q core-dependency -d core-input/);
  assert.match(workflow, /Expand-Archive -Path core-dependency -DestinationPath core-input/);
  assert.doesNotMatch(workflow, /mybuddy-core-\$\{\{ matrix\.target \}\}\.tar\.gz|tar -xf core-dependency/);
});


test("uses native stable Windows ARM64 tools and propagates install failure from PowerShell", () => {
  assert.match(workflow, /bun-v1\.4\.2\/bun-windows-aarch64\.zip/);
  assert.match(workflow, /architecture: \$\{\{ runner\.arch == 'ARM64' && 'arm64' \|\| 'x64' \}\}/);
  const install = workflow.slice(workflow.indexOf("      - name: Install Desktop dependencies on Windows"), workflow.indexOf("      - name: Apply task-managed MyBuddy version"));
  assert.match(install, /shell: pwsh/);
  assert.match(install, /BUN_TMPDIR=/);
  assert.match(install, /BUN_INSTALL=/);
  assert.match(install, /BUN_INSTALL_CACHE_DIR=/);
  assert.match(install, /SystemDrive/);
  assert.match(install, /--backend=copyfile/);
  assert.match(install, /MYBUDDY_BUILD_BUN_EXECUTABLE=.*Get-Command bun -CommandType Application/);
  assert.match(install, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/);
});

test("falls back only after primary Bun failure and verifies either installer before compilation", () => {
  const setup = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Install Bun from GitHub"), platformWorkflow.indexOf("      - uses: actions/setup-go@v6", platformWorkflow.indexOf("      - name: Install Bun from GitHub")));
  assert.match(setup, /id: bun-primary[\s\S]*continue-on-error: true/);
  assert.match(setup, /steps\.packaged\.outputs\.cache-hit != 'true' && steps\.bun-primary\.outcome == 'failure'/);
  assert.match(setup, /setup-bun-fallback\.mjs install[\s\S]*Verify Bun version and host architecture[\s\S]*setup-bun-fallback\.mjs verify/);
  assert.equal((setup.match(/continue-on-error/g) || []).length, 1);
});

test("prefetches and saves verified Computer Use archives before expensive compilation", () => {
  const restore = platformWorkflow.indexOf("      - name: Restore Computer Use release archive");
  const prepare = platformWorkflow.indexOf("      - name: Prepare verified Computer Use release archive");
  const save = platformWorkflow.indexOf("      - name: Save verified Computer Use release archive");
  assert.ok(restore > 0 && restore < prepare && prepare < save && save < platformWorkflow.indexOf("      - name: Build Desktop"));
  assert.match(platformWorkflow.slice(restore, save), /computer-use-v1-\$\{\{ matrix\.platform \}\}-\$\{\{ matrix\.arch \}\}-\$\{\{ hashFiles\('\*\*\/scripts\/computer-use\/release\.json'\) \}\}/);
  assert.match(platformWorkflow.slice(prepare, save), /prefetch-computer-use\.mjs "\$SOURCE_DIR" "\$\{\{ matrix\.platform \}\}" "\$\{\{ matrix\.arch \}\}"/);
  assert.doesNotMatch(platformWorkflow.slice(restore, platformWorkflow.indexOf("      - name: Cache Desktop package downloads")), /continue-on-error|always\(\)/);
});

test("download authentication stays in trusted prefetch steps and both bundles are saved before compilation", () => {
  assert.equal((platformWorkflow.match(/GITHUB_TOKEN: \$\{\{ github\.token \}\}/g) || []).length, 3);
  const computer = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Prepare verified Computer Use"), platformWorkflow.indexOf("      - name: Save verified Computer Use"));
  const video = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Prepare verified video encoder"), platformWorkflow.indexOf("      - name: Save verified video encoder"));
  assert.match(computer, /GITHUB_TOKEN:/);
  assert.match(video, /GITHUB_TOKEN:/);
  assert.ok(platformWorkflow.indexOf("      - name: Save verified video encoder") < platformWorkflow.indexOf("      - name: Build Desktop"));
  const build = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Build Desktop"), platformWorkflow.indexOf("      - name: Show macOS stapler diagnostics"));
  assert.doesNotMatch(build, /GITHUB_TOKEN/);
});


test("verifies frozen Core source before completing a parallel platform build", () => {
  assert.match(mainWorkflow, /platforms:\n    needs: prepare/);
  assert.match(mainWorkflow, /VERIFY_NEEDED='\$\{\{ needs\.prepare\.outputs\.core_verification_needed \}\}'/);
  assert.match(platformWorkflow, /needs: core/);
  const verifier = readFileSync(new URL("./verify-core.sh", import.meta.url), "utf8");
  assert.match(verifier, /cargo fmt --all -- --check/);
  assert.match(verifier, /cargo clippy --workspace --locked -- -D warnings/);
  assert.match(verifier, /cargo test --workspace --locked/);
  assert.match(workflow, /needs: \[prepare, verify-core, platforms\]/);
});

test("reuses verification only for an exact source and verification contract", () => {
  const verify = mainWorkflow.slice(mainWorkflow.indexOf("\n  verify-core:"), mainWorkflow.indexOf("\n  platforms:"));
  const restore = verify.slice(verify.indexOf("      - name: Restore successful"), verify.indexOf("      - name: Download frozen"));
  assert.match(restore, /actions\/cache\/restore@v4/);
  assert.match(restore, /runner\.os.*runner\.arch.*steps\.config\.outputs\.toolchain.*needs\.prepare\.outputs\.core_commit.*hashFiles\('scripts\/verify-core\.sh', 'scripts\/core-verification\.json'/);
  assert.doesNotMatch(restore, /restore-keys:|lookup-only:/);
  for (const name of ["Download frozen Core source for verification", "Extract Core verification source", "Cache Core verification dependencies", "Verify Core formatting, lint and workspace tests"]) {
    assert.ok(verify.includes(`- name: ${name}\n        if: steps.verified.outputs.cache-hit != 'true'`));
  }
  const save = verify.slice(verify.indexOf("      - name: Record successful"));
  assert.equal((save.match(/if: success\(\) && steps\.verified\.outputs\.cache-hit != 'true'/g) || []).length, 2);
  assert.match(save, /key: \$\{\{ steps\.verified\.outputs\.cache-primary-key \}\}/);
  assert.doesNotMatch(verify, /continue-on-error:/);
  assert.ok(verify.indexOf("run: bash scripts/verify-core.sh") < verify.indexOf("      - name: Record successful"));
});

test("platform jobs preserve cross-task Core caches, Tauri dependency reuse, and on-failure Desktop package caches", () => {
  assert.match(mainWorkflow, /if: needs\.prepare\.result == 'success' && \(needs\.prepare\.outputs\.core_needed == 'true' \|\| needs\.prepare\.outputs\.desktop_needed == 'true'\)/);
  assert.match(mainWorkflow, /uses: \.\/\.github\/workflows\/platform.yml/);
  assert.match(platformWorkflow, /if: inputs.core_needed/);
  assert.match(platformWorkflow, /if: always\(\) && !cancelled\(\) && inputs.desktop_needed && \(needs.core.result == 'success' \|\| !inputs.core_needed\)/);
  const core = platformWorkflow.slice(platformWorkflow.indexOf('\n  core:'), platformWorkflow.indexOf('\n  desktop:'));
  assert.ok(core.indexOf('Verify Core Linux GLIBC baseline') < core.indexOf('Save packaged Core files before upload'));
  assert.ok(core.indexOf('Save packaged Core files before upload') < core.indexOf('Upload Core package to Update Server'));
  assert.match(core, /core-package-v2-\$\{\{ matrix\.target \}\}-\$\{\{ inputs\.core_commit \}\}-\$\{\{ inputs\.core_tag \}\}-\$\{\{ hashFiles/);
  assert.doesNotMatch(core, /core-package-v2-.*TASK_ID/);
  assert.match(platformWorkflow, /prefix-key: mybuddy-tauri-release-v1\n\s+key: \$\{\{ matrix\.target \}\}\n/);
  assert.match(platformWorkflow, /key: desktop-v2-.*inputs.source_commit.*inputs.core_commit.*hashFiles.*steps.update-config.outputs.digest/);
  assert.ok(platformWorkflow.indexOf('Restore packaged Desktop files') < platformWorkflow.indexOf('oven-sh/setup-bun'));
  assert.ok(platformWorkflow.indexOf('Collect Desktop artifacts') < platformWorkflow.indexOf('Reuse already uploaded task artifacts'));
  const steps = load(platformWorkflow).jobs.desktop.steps;
  const repair = steps.findIndex(step => step.env?.REBUILD_BLOCKMAPS);
  assert.ok(steps.findIndex(step => step.id === "reuse-desktop") < repair && repair < steps.findIndex(step => step.id === "upload-desktop"));
  assert.equal(steps[repair].env.MYBUDDY_BUILD_SECRET, undefined);
  assert.ok(platformWorkflow.indexOf('Upload Desktop packages to Update Server') < platformWorkflow.indexOf('Save packaged Desktop files on upload failure'));
  assert.ok(platformWorkflow.indexOf('Save packaged Desktop files on upload failure') < platformWorkflow.indexOf('Fail job after Desktop upload error'));
});

test("captures macOS stapler diagnostics even when the source hook buffers its error", () => {
  const build = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Build Desktop"),
    platformWorkflow.indexOf("      - name: Show macOS stapler diagnostics"));
  assert.match(build, /if \[ "\$RUNNER_OS" = macOS \]; then[\s\S]*install -m 755.*scripts\/macos-tools\/xcrun/);
  assert.ok(build.indexOf('export PATH="$RUNNER_TEMP/mybuddy-macos-tools:$PATH"')
    < build.indexOf('scripts/build-progress.mjs'));
  const diagnostics = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Show macOS stapler diagnostics"),
    platformWorkflow.indexOf("      - name: Collect Desktop artifacts"));
  assert.match(diagnostics, /if: always\(\) && runner.os == 'macOS'/);
  assert.match(diagnostics, /cat "\$RUNNER_TEMP\/mybuddy-macos-tools\/stapler.jsonl"/);
  assert.doesNotMatch(build + diagnostics, /continue-on-error:|NODE_OPTIONS:.*require|afterSign\.js|notarytool.*submit/);
});

test("prepares one verified Electron VM after dependency installation and before packaging", () => {
  const name = "      - name: Prepare verified Electron compiler and packaging archive";
  const start = platformWorkflow.indexOf(name);
  assert.ok(start > platformWorkflow.indexOf("      - name: Install Desktop dependencies on Windows"));
  assert.ok(start < platformWorkflow.indexOf("      - name: Build Desktop"));
  const step = platformWorkflow.slice(start, platformWorkflow.indexOf("      - name: Prepare task-bound Core resources", start));
  assert.match(step, /if: steps\.packaged\.outputs\.cache-hit != 'true'/);
  assert.match(step, /timeout-minutes: 10/);
  assert.match(step, /scripts\/prefetch-electron\.mjs "\$SOURCE_DIR"/);
  assert.match(step, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  const build = platformWorkflow.slice(platformWorkflow.indexOf("      - name: Build Desktop"), platformWorkflow.indexOf("      - name: Show macOS stapler diagnostics"));
  assert.doesNotMatch(build, /GITHUB_TOKEN:/);
  assert.doesNotMatch(build, /ELECTRON_MIRROR:.*npmmirror/);
});

test("installs Go on Windows and generates Windows zip blockmaps", () => {
  assert.match(
    platformWorkflow,
    /actions\/setup-go@v6\n\s+if: \(runner\.os == 'macOS' \|\| runner\.os == 'Windows'\)/
  );
  assert.match(
    platformWorkflow,
    /Generate external blockmaps\n\s+if: \(runner\.os == 'Linux' \|\| runner\.os == 'Windows'\)/
  );
  const blockmapScript = readFileSync(new URL("./prepare-blockmaps.mjs", import.meta.url), "utf8");
  assert.match(blockmapScript, /-win-\(\?:x64\|arm64\)\\\.zip\$/);
});

test("installs v5 Linux Core build deps and mounts sibling mybuddy-rs into cross Docker container", () => {
  assert.match(mainWorkflow, /Install Core Linux build dependencies \(v5\)/);
  assert.match(mainWorkflow, /libcap-dev libssl-dev libdbus-1-dev cmake/);
  assert.match(platformWorkflow, /Install Core Linux build dependencies \(v5\)/);
  assert.match(platformWorkflow, /CROSS_CONTAINER_OPTS="--volume \$\{MYBUDDY_RS_DIR\}:\$\{MYBUDDY_RS_DIR\}:ro --volume \$\{MYBUDDY_RS_DIR\}:\/mybuddy-rs:ro"/);
  assert.match(platformWorkflow, /Cross\.toml/);
});

test("forces static libgit2/lzma/bzip2 linkage and verifies macOS Core dylibs before packaging", () => {
  const parsed = load(platformWorkflow);
  const coreSteps = parsed.jobs.core.steps;
  const buildIndex = coreSteps.findIndex((step) => step.name === "Build Core");
  const verifyMacIndex = coreSteps.findIndex((step) => step.name === "Verify Core macOS dynamic libraries");
  const packageUnixIndex = coreSteps.findIndex((step) => step.name === "Package Core on Unix");
  const saveCacheIndex = coreSteps.findIndex((step) => step.name === "Save packaged Core files before upload");

  assert.ok(buildIndex >= 0 && verifyMacIndex > buildIndex && verifyMacIndex < packageUnixIndex && packageUnixIndex < saveCacheIndex);
  const buildEnv = coreSteps[buildIndex].env || {};
  assert.equal(buildEnv.LIBGIT2_NO_PKG_CONFIG, "1");
  assert.equal(buildEnv.LZMA_API_STATIC, "1");
  assert.equal(buildEnv.LIBLZMA_NO_PKG_CONFIG, "1");
  assert.equal(buildEnv.BZIP2_NO_PKG_CONFIG, "1");
  assert.match(coreSteps[buildIndex].run, /MACOSX_DEPLOYMENT_TARGET="13\.5"/);
  assert.match(coreSteps[verifyMacIndex].if, /runner\.os == 'macOS'/);
  assert.match(coreSteps[verifyMacIndex].run, /bash scripts\/check-macos-dylibs\.sh/);

  const desktopSteps = parsed.jobs.desktop.steps;
  const extractMacCoreIndex = desktopSteps.findIndex((step) => step.name === "Extract Core on macOS");
  const verifyDesktopCoreIndex = desktopSteps.findIndex((step) => step.name === "Verify task-bound Core macOS dynamic libraries");
  const buildDesktopIndex = desktopSteps.findIndex((step) => step.name === "Build Desktop");
  assert.ok(extractMacCoreIndex >= 0 && verifyDesktopCoreIndex > extractMacCoreIndex && verifyDesktopCoreIndex < buildDesktopIndex);
  assert.match(desktopSteps[verifyDesktopCoreIndex].run, /bash scripts\/check-macos-dylibs\.sh "\$CORE_BINARY"/);
});

test("runs a real silent install smoke test for Windows NSIS installers before uploading", () => {
  const parsed = load(platformWorkflow);
  const desktopSteps = parsed.jobs.desktop.steps;
  const collectIndex = desktopSteps.findIndex((step) => step.name === "Collect Desktop artifacts");
  const smokeIndex = desktopSteps.findIndex((step) => step.name === "Smoke test Windows NSIS installer");
  const uploadIndex = desktopSteps.findIndex((step) => step.name === "Upload Desktop packages to Update Server");

  assert.ok(collectIndex >= 0 && smokeIndex > collectIndex && smokeIndex < uploadIndex);
  assert.match(desktopSteps[smokeIndex].if, /runner\.os == 'Windows'/);
  assert.match(desktopSteps[smokeIndex].if, /inputs\.desktop_runtime != 'tauri'/);
  assert.match(desktopSteps[smokeIndex].run, /node scripts\/smoke-windows-installer\.mjs "\$\{\{ matrix\.arch \}\}" desktop-dist/);
});

test("classifies hosted runner acquisition drops in complete without leaking secrets and guards standalone workflow auto-retry", () => {
  const parsedMain = load(mainWorkflow);
  const completeJob = parsedMain.jobs.complete;
  assert.deepEqual(completeJob.permissions, { contents: "read", actions: "read", checks: "read" });
  const classifyIndex = completeJob.steps.findIndex((step) => step.name === "Classify runner acquisition failure");
  const reportIndex = completeJob.steps.findIndex((step) => step.name === "Report task result");
  assert.ok(classifyIndex >= 0 && classifyIndex < reportIndex);
  assert.equal(completeJob.steps[classifyIndex].run, "node scripts/classify-runner-failure.mjs --exclude-job complete");
  assert.equal(completeJob.steps[classifyIndex].env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(completeJob.steps[classifyIndex].env.MYBUDDY_BUILD_SECRET, undefined);
  assert.equal(completeJob.steps[reportIndex].env.RUNNER_RETRYABLE, "${{ steps.classify.outputs.retryable }}");
  assert.equal(completeJob.steps[reportIndex].env.CLASSIFIED_RETRY, "${{ steps.classify.outputs.platform_retryable }}");
  assert.equal(completeJob.steps[reportIndex].env.RUNNER_FAILURE_REASON, "${{ steps.classify.outputs.reason }}");
  assert.equal(completeJob.steps[reportIndex].env.GITHUB_TOKEN, undefined);

  const autoRetryWorkflow = readFileSync(new URL("../.github/workflows/auto-retry-runner-drop.yml", import.meta.url), "utf8");
  const parsedAutoRetry = load(autoRetryWorkflow);
  assert.deepEqual(parsedAutoRetry.on.workflow_run.workflows, ["Verify native build downloads"]);
  assert.deepEqual(parsedAutoRetry.on.workflow_run.types, ["completed"]);
  assert.deepEqual(parsedAutoRetry.permissions, { contents: "read", actions: "write", checks: "read" });
  assert.equal(parsedAutoRetry.jobs.retry.if, "github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.run_attempt < 3");
  assert.doesNotMatch(autoRetryWorkflow, /MYBUDDY_BUILD_SECRET|MYBUDDY_UPDATE_SERVER_URL/);
});

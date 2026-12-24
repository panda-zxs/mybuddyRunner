import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { load } from "js-yaml";

import {
  buildLegacyDownloadUrl,
  buildReleaseMarkdownSummary,
  deleteLegacySources,
  downloadLegacySource,
  getLegacyManifest,
  headLegacyRelease,
  putLegacyManifest,
  resolveUpdateServerConfig,
  uploadLegacyReleaseDmg,
  uploadLegacySource,
  validateRunNonce,
} from "./legacy-transfer.mjs";
import { prepareLegacyBuildPlan } from "./legacy-prepare.mjs";
import { legacyVideoTarget, prefetchLegacyVideoTools } from "./legacy-prefetch-video-tools.mjs";
import {
  applyLegacyApplicationVersion,
  applyLegacyCoreTag,
  normalizeLegacyCoreTag,
  validateLegacyAppVersion,
} from "./legacy-set-version.mjs";
import {
  findDispatchedRun,
  loadEnvFile,
  normalizeTargetsInput,
  parseGitCredentialPassword,
  parseGitHubRepoFromRemote,
  parseTriggerArgs,
  resolveGitHubToken,
  waitForRunCompletion,
} from "./trigger-macos-legacy-build.mjs";

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

test("resolveUpdateServerConfig validates HTTPS origin, defaults URL, and constructs permanent download links", () => {
  const cfg = resolveUpdateServerConfig({ MYBUDDY_BUILD_SECRET: "build-secret-1" });
  assert.equal(cfg.serverUrl, "https://mybuddy.mingya.com.cn");
  assert.equal(
    buildLegacyDownloadUrl(cfg, "1.1.187-legacy.1", "arm64"),
    "https://mybuddy.mingya.com.cn/releases/api/v1/legacy-downloads/macos/arm64/1.1.187-legacy.1",
  );
  assert.equal(
    buildLegacyDownloadUrl(cfg, "1.1.187-legacy.1", "x64"),
    "https://mybuddy.mingya.com.cn/releases/api/v1/legacy-downloads/macos/x64/1.1.187-legacy.1",
  );

  assert.throws(
    () => resolveUpdateServerConfig({ MYBUDDY_UPDATE_SERVER_URL: "http://mybuddy.mingya.com.cn", MYBUDDY_BUILD_SECRET: "s" }),
    /HTTPS/,
  );
  assert.throws(
    () => resolveUpdateServerConfig({ MYBUDDY_UPDATE_SERVER_URL: "https://mybuddy.mingya.com.cn/releases", MYBUDDY_BUILD_SECRET: "s" }),
    /without path/,
  );
  assert.throws(() => resolveUpdateServerConfig({}), /MYBUDDY_BUILD_SECRET/);
  assert.throws(() => validateRunNonce("../escape"), /Invalid run_nonce/);
});

test("legacy-transfer uploads/downloads/deletes sources and completes multipart DMG upload with retry & abort via Update Server", async () => {
  const ossObjects = new Map();
  const multiparts = new Map();
  const abortedUploads = [];
  let part2Attempts = 0;

  const mockFetch = async (urlObj, init = {}) => {
    const url = new URL(String(urlObj));
    const method = init.method || "GET";
    const headers = Object.fromEntries(
      Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );

    let bodyBuf = Buffer.alloc(0);
    if (init.body) {
      if (Buffer.isBuffer(init.body)) bodyBuf = init.body;
      else if (typeof init.body === "string") bodyBuf = Buffer.from(init.body, "utf8");
      else {
        const chunks = [];
        for await (const chunk of init.body) chunks.push(Buffer.from(chunk));
        bodyBuf = Buffer.concat(chunks);
      }
    }

    // Simulated OSS presigned URLs
    if (url.hostname === "oss-mock.aliyuncs.com") {
      assert.equal(headers.authorization, undefined, "Update Server bearer token must never be sent to OSS");
      const key = decodeURIComponent(url.pathname.slice(1));
      if (method === "PUT" && url.searchParams.has("uploadId")) {
        const uploadId = url.searchParams.get("uploadId");
        const partNumber = Number(url.searchParams.get("partNumber"));
        if (partNumber === 2) {
          part2Attempts += 1;
          if (part2Attempts === 1) return new Response("transient", { status: 503 });
        }
        const session = multiparts.get(uploadId);
        const etag = sha256Hex(bodyBuf).slice(0, 32);
        session.parts.set(partNumber, { body: bodyBuf, etag });
        return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
      }
      if (method === "PUT") {
        assert.equal(headers["x-oss-acl"], "private", "signed headers must be replayed verbatim");
        ossObjects.set(key, bodyBuf);
        return new Response(null, { status: 200 });
      }
      if (method === "GET") {
        const obj = ossObjects.get(key);
        if (!obj) return new Response("missing", { status: 404 });
        return new Response(obj, { status: 200 });
      }
      return new Response(null, { status: 405 });
    }

    // Update Server CI API
    assert.equal(headers.authorization, "Bearer secret-token");
    const p = url.pathname;

    let m = /^\/releases\/ci\/v1\/legacy\/sources\/([^/]+)\/([^/]+)\/presign-put$/.exec(p);
    if (m && method === "POST") {
      const key = `mybuddy-legacy-sources/${m[1]}/${m[2]}`;
      return new Response(
        JSON.stringify({ url: `https://oss-mock.aliyuncs.com/${key}`, headers: { "x-oss-acl": "private" } }),
        { status: 200 },
      );
    }

    m = /^\/releases\/ci\/v1\/legacy\/sources\/([^/]+)\/([^/]+)\/presign-get$/.exec(p);
    if (m && method === "POST") {
      const key = `mybuddy-legacy-sources/${m[1]}/${m[2]}`;
      if (!ossObjects.has(key)) return new Response("not_found", { status: 404 });
      return new Response(JSON.stringify({ url: `https://oss-mock.aliyuncs.com/${key}` }), { status: 200 });
    }

    m = /^\/releases\/ci\/v1\/legacy\/sources\/([^/]+)\/([^/]+)$/.exec(p);
    if (m && method === "DELETE") {
      ossObjects.delete(`mybuddy-legacy-sources/${m[1]}/${m[2]}`);
      return new Response(null, { status: 204 });
    }

    m = /^\/releases\/ci\/v1\/legacy\/macos\/([^/]+)\/(arm64|x64)$/.exec(p);
    if (m && method === "HEAD") {
      const key = `mybuddy-legacy/macos/${m[1]}/MyBuddy-${m[1]}-mac-${m[2]}.dmg`;
      const obj = ossObjects.get(key);
      if (!obj) return new Response(null, { status: 404 });
      return new Response(null, { status: 200, headers: { "content-length": String(obj.length), etag: '"e1"' } });
    }

    m = /^\/releases\/ci\/v1\/legacy\/macos\/([^/]+)\/(arm64|x64)\/multipart-init$/.exec(p);
    if (m && method === "POST") {
      const payload = JSON.parse(bodyBuf.toString("utf8"));
      const key = `mybuddy-legacy/macos/${m[1]}/MyBuddy-${m[1]}-mac-${m[2]}.dmg`;
      if (!payload.allowOverwrite && ossObjects.has(key)) {
        return new Response("conflict", { status: 409, headers: { "x-mybuddy-error-code": "artifact_conflict" } });
      }
      const uploadId = `u-${multiparts.size + 1}`;
      const partSize = 16 * 1024;
      const totalParts = Math.ceil(payload.size / partSize);
      multiparts.set(uploadId, { key, parts: new Map() });
      const parts = Array.from({ length: totalParts }, (_, idx) => ({
        number: idx + 1,
        size: Math.min(partSize, payload.size - idx * partSize),
        url: `https://oss-mock.aliyuncs.com/${key}?uploadId=${uploadId}&partNumber=${idx + 1}`,
        headers: {},
      }));
      return new Response(JSON.stringify({ uploadId, partSize, parts }), { status: 200 });
    }

    m = /^\/releases\/ci\/v1\/legacy\/macos\/([^/]+)\/(arm64|x64)\/multipart-complete$/.exec(p);
    if (m && method === "POST") {
      const payload = JSON.parse(bodyBuf.toString("utf8"));
      const session = multiparts.get(payload.uploadId);
      const assembled = Buffer.concat(
        [...session.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item.body),
      );
      ossObjects.set(session.key, assembled);
      multiparts.delete(payload.uploadId);
      return new Response(
        JSON.stringify({
          filename: `MyBuddy-${m[1]}-mac-${m[2]}.dmg`,
          size: assembled.length,
          sha256: payload.sha256,
          downloadPath: `/releases/api/v1/legacy-downloads/macos/${m[2]}/${m[1]}`,
        }),
        { status: 200 },
      );
    }

    m = /^\/releases\/ci\/v1\/legacy\/macos\/([^/]+)\/(arm64|x64)\/multipart-abort$/.exec(p);
    if (m && method === "POST") {
      const payload = JSON.parse(bodyBuf.toString("utf8"));
      abortedUploads.push(payload.uploadId);
      multiparts.delete(payload.uploadId);
      return new Response(null, { status: 204 });
    }

    m = /^\/releases\/ci\/v1\/legacy\/macos\/([^/]+)\/manifest$/.exec(p);
    if (m && method === "PUT") {
      ossObjects.set(`mybuddy-legacy/macos/${m[1]}/manifest.json`, bodyBuf);
      return new Response(JSON.stringify({ size: bodyBuf.length, sha256: sha256Hex(bodyBuf) }), { status: 200 });
    }
    if (m && method === "GET") {
      const obj = ossObjects.get(`mybuddy-legacy/macos/${m[1]}/manifest.json`);
      if (!obj) return new Response("not_found", { status: 404 });
      return new Response(obj, { status: 200, headers: { "content-type": "application/json" } });
    }

    return new Response("not_found", { status: 404 });
  };

  const config = resolveUpdateServerConfig({
    MYBUDDY_UPDATE_SERVER_URL: "https://mybuddy.mingya.com.cn",
    MYBUDDY_BUILD_SECRET: "secret-token",
  });
  const tmp = mkdtempSync(join(tmpdir(), "legacy-transfer-test-"));
  const noWait = async () => {};
  try {
    // 1. Source presign upload -> presign download with SHA verification -> delete
    const srcFile = join(tmp, "mybuddy.tar.gz");
    const srcPayload = Buffer.from("source-tar-gz-bytes");
    writeFileSync(srcFile, srcPayload);

    const up = await uploadLegacySource(config, {
      runNonce: "m9x12ab-deadbeef",
      name: "mybuddy.tar.gz",
      filePath: srcFile,
      fetchImpl: mockFetch,
      wait: noWait,
    });
    assert.equal(up.sha256, sha256Hex(srcPayload));

    const dlPath = join(tmp, "dl.tar.gz");
    await downloadLegacySource(config, {
      runNonce: "m9x12ab-deadbeef",
      name: "mybuddy.tar.gz",
      outputPath: dlPath,
      expectedSha256: up.sha256,
      fetchImpl: mockFetch,
      wait: noWait,
    });
    assert.deepEqual(readFileSync(dlPath), srcPayload);

    const badPath = join(tmp, "bad.tar.gz");
    await assert.rejects(
      () =>
        downloadLegacySource(config, {
          runNonce: "m9x12ab-deadbeef",
          name: "mybuddy.tar.gz",
          outputPath: badPath,
          expectedSha256: "0".repeat(64),
          fetchImpl: mockFetch,
          wait: noWait,
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(existsSync(badPath), false);

    await deleteLegacySources(config, "m9x12ab-deadbeef", { fetchImpl: mockFetch, wait: noWait });
    assert.equal(ossObjects.has("mybuddy-legacy-sources/m9x12ab-deadbeef/mybuddy.tar.gz"), false);

    // 2. Multipart DMG upload (50 KiB -> 4 parts, part 2 retries once)
    const dmgFile = join(tmp, "MyBuddy-1.1.187-legacy.1-mac-arm64.dmg");
    const dmgPayload = Buffer.alloc(50 * 1024);
    for (let i = 0; i < dmgPayload.length; i += 1) dmgPayload[i] = i % 251;
    writeFileSync(dmgFile, dmgPayload);

    assert.equal((await headLegacyRelease(config, { version: "1.1.187-legacy.1", arch: "arm64", fetchImpl: mockFetch, wait: noWait })).exists, false);

    const rec = await uploadLegacyReleaseDmg(config, {
      version: "1.1.187-legacy.1",
      arch: "arm64",
      filePath: dmgFile,
      allowOverwrite: false,
      fetchImpl: mockFetch,
      wait: noWait,
    });
    assert.equal(part2Attempts, 2);
    assert.equal(rec.url, "https://mybuddy.mingya.com.cn/releases/api/v1/legacy-downloads/macos/arm64/1.1.187-legacy.1");
    assert.deepEqual(ossObjects.get("mybuddy-legacy/macos/1.1.187-legacy.1/MyBuddy-1.1.187-legacy.1-mac-arm64.dmg"), dmgPayload);
    assert.equal((await headLegacyRelease(config, { version: "1.1.187-legacy.1", arch: "arm64", fetchImpl: mockFetch, wait: noWait })).exists, true);

    // Overwrite rejected without allowOverwrite
    await assert.rejects(
      () =>
        uploadLegacyReleaseDmg(config, {
          version: "1.1.187-legacy.1",
          arch: "arm64",
          filePath: dmgFile,
          allowOverwrite: false,
          fetchImpl: mockFetch,
          wait: noWait,
        }),
      /409/,
    );

    // Manifest put + get
    await putLegacyManifest(config, {
      version: "1.1.187-legacy.1",
      manifest: { version: "1.1.187-legacy.1", artifacts: [rec] },
      fetchImpl: mockFetch,
      wait: noWait,
    });
    const manifest = await getLegacyManifest(config, { version: "1.1.187-legacy.1", fetchImpl: mockFetch, wait: noWait });
    assert.equal(manifest.artifacts[0].url, rec.url);
    assert.equal(abortedUploads.length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("legacy version helpers accept flexible Desktop SemVer and require concrete Core version", () => {
  assert.equal(validateLegacyAppVersion("1.1.187"), "1.1.187");
  assert.equal(validateLegacyAppVersion("1.1.187-legacy.1"), "1.1.187-legacy.1");
  assert.throws(() => validateLegacyAppVersion("1.1"), /Invalid legacy application version/);
  assert.throws(() => validateLegacyAppVersion("1.1.187+meta"), /Invalid legacy application version/);

  assert.equal(normalizeLegacyCoreTag("0.2.31"), "v0.2.31");
  assert.equal(normalizeLegacyCoreTag("v0.2.31"), "v0.2.31");
  assert.throws(() => normalizeLegacyCoreTag("v0.2.31-legacy.1"), /concrete three-part version/);

  const tmp = mkdtempSync(join(tmpdir(), "legacy-ver-test-"));
  try {
    const desktopDir = join(tmp, "mybuddy");
    const coreDir = join(tmp, "mybuddyCore");
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(coreDir, { recursive: true });
    writeFileSync(join(desktopDir, "package.json"), JSON.stringify({ name: "mybuddy", version: "1.1.44", mybuddyCoreVersion: "v0.2.31" }));
    writeFileSync(join(coreDir, "Cargo.toml"), '[workspace.package]\nversion = "0.2.26"\n');

    applyLegacyApplicationVersion(desktopDir, "1.1.187-legacy.2");
    assert.equal(JSON.parse(readFileSync(join(desktopDir, "package.json"), "utf8")).version, "1.1.187-legacy.2");

    const coreTag = applyLegacyCoreTag(coreDir, "", desktopDir);
    assert.equal(coreTag, "v0.2.31");
    assert.match(readFileSync(join(coreDir, "Cargo.toml"), "utf8"), /version = "0\.2\.31"/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("legacy-prepare validates inputs and constructs macOS-only arm64/x64 matrix", () => {
  const validShaA = "a".repeat(64);
  const validShaB = "b".repeat(64);
  const both = prepareLegacyBuildPlan({
    INPUT_VERSION: "1.1.187-legacy.1",
    INPUT_CORE_VERSION: "v0.2.31",
    INPUT_TARGETS: "both",
    INPUT_RUN_NONCE: "m9x12ab-deadbeef",
    INPUT_DESKTOP_SOURCE_SHA256: validShaA,
    INPUT_CORE_SOURCE_SHA256: validShaB,
    INPUT_SOURCE_COMMITS: `${"1".repeat(40)}:${"2".repeat(40)}`,
    INPUT_ALLOW_OVERWRITE: "false",
  });
  assert.deepEqual(
    both.matrix.include.map((t) => [t.target, t.os, t.arch]),
    [
      ["darwin-arm64", "macos-latest", "arm64"],
      ["darwin-x64", "macos-15-intel", "x64"],
    ],
  );
  assert.throws(
    () =>
      prepareLegacyBuildPlan({
        INPUT_VERSION: "1.1.187",
        INPUT_CORE_VERSION: "v0.2.31",
        INPUT_TARGETS: "windows",
        INPUT_RUN_NONCE: "m9x12ab-deadbeef",
        INPUT_DESKTOP_SOURCE_SHA256: validShaA,
        INPUT_CORE_SOURCE_SHA256: validShaB,
      }),
    /Unsupported targets/,
  );
});

test("legacy-prefetch-video-tools pins b4.4 for darwin-arm64, b6.1.1 for darwin-x64, and verifies checksums", async () => {
  assert.equal(legacyVideoTarget("arm64").release, "b4.4");
  assert.equal(legacyVideoTarget("x64").release, "b6.1.1");

  const bin = Buffer.from("#!/bin/sh\necho ffmpeg\n");
  const gz = gzipSync(bin);
  const lic = Buffer.from("GPLv3");
  const readme = Buffer.from("ffmpeg b4.4 arm64");
  const mockManifest = {
    repository: "eugeneware/ffmpeg-static",
    targets: {
      "darwin-arm64": {
        release: "b4.4",
        archive: { id: 101, name: "darwin-arm64.gz", size: gz.length, sha256: sha256Hex(gz) },
        binarySha256: sha256Hex(bin),
        license: { id: 102, name: "darwin-arm64.LICENSE", size: lic.length, sha256: sha256Hex(lic) },
        readme: { id: 103, name: "darwin-arm64.README", size: readme.length, sha256: sha256Hex(readme) },
      },
    },
  };
  const payloadById = new Map([
    ["101", gz],
    ["102", lic],
    ["103", readme],
  ]);
  let downloadCount = 0;
  const mockRequest = async (url) => {
    downloadCount += 1;
    const id = new URL(url).pathname.split("/").pop();
    const bytes = payloadById.get(id);
    if (!bytes) return new Response("not found", { status: 404 });
    return new Response(bytes, { status: 200 });
  };

  const tmp = mkdtempSync(join(tmpdir(), "legacy-ffmpeg-test-"));
  try {
    mkdirSync(join(tmp, "scripts"), { recursive: true });
    writeFileSync(join(tmp, "scripts", "beforePack.js"), "const release = 'b6.1.1';\n");
    await assert.rejects(
      () => prefetchLegacyVideoTools(tmp, "arm64", { manifest: mockManifest, request: mockRequest, wait: async () => {} }),
      /expected FFmpeg b4\.4/,
    );

    writeFileSync(join(tmp, "scripts", "beforePack.js"), "const release = isLegacyMacArm64 ? 'b4.4' : 'b6.1.1';\n");
    const dest = await prefetchLegacyVideoTools(tmp, "arm64", {
      manifest: mockManifest,
      request: mockRequest,
      wait: async () => {},
    });
    assert.equal(downloadCount, 3);
    assert.deepEqual(readFileSync(join(dest, "ffmpeg")), bin);

    await prefetchLegacyVideoTools(tmp, "arm64", {
      manifest: mockManifest,
      request: mockRequest,
      wait: async () => {},
    });
    assert.equal(downloadCount, 3);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("local trigger helpers parse args, resolve git credentials, load env file, and poll GitHub runs", async () => {
  assert.deepEqual(normalizeTargetsInput("both"), { workflowInput: "both", arches: ["arm64", "x64"] });
  assert.deepEqual(normalizeTargetsInput("x86"), { workflowInput: "x64", arches: ["x64"] });
  assert.equal(parseGitHubRepoFromRemote("https://github.com/panda-zxs/mybuddyRunner.git"), "panda-zxs/mybuddyRunner");
  assert.equal(parseGitCredentialPassword("protocol=https\nhost=github.com\nusername=u\npassword=ghp_abc123\n"), "ghp_abc123");
  assert.deepEqual(
    resolveGitHubToken({}, (cmd) => (cmd === "git" ? "username=u\npassword=ghp_from_git\n" : "")),
    { token: "ghp_from_git", source: "git-credential" },
  );

  const parsed = parseTriggerArgs(["--version", "1.1.187-legacy.1", "--targets", "arm64", "--allow-overwrite", "--no-wait"]);
  assert.equal(parsed.version, "1.1.187-legacy.1");
  assert.equal(parsed.targets, "arm64");
  assert.equal(parsed.allowOverwrite, true);
  assert.equal(parsed.wait, false);

  const tmp = mkdtempSync(join(tmpdir(), "legacy-env-test-"));
  try {
    const envPath = join(tmp, ".env.legacy-build");
    writeFileSync(envPath, 'MYBUDDY_BUILD_SECRET="sec-from-file"\n');
    const env = {};
    loadEnvFile(envPath, env);
    assert.equal(env.MYBUDDY_BUILD_SECRET, "sec-from-file");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  let runPollCount = 0;
  const mockGitHubFetch = async (url) => {
    const s = String(url);
    if (s.includes("/runs?event=workflow_dispatch")) {
      return new Response(
        JSON.stringify({
          workflow_runs: [
            { id: 9001, display_title: "MyBuddy macOS Legacy Build (1.1.187 / n1-aabbccdd)", html_url: "https://github.com/o/r/actions/runs/9001", created_at: new Date().toISOString() },
          ],
        }),
        { status: 200 },
      );
    }
    if (s.endsWith("/runs/9001")) {
      runPollCount += 1;
      return new Response(
        JSON.stringify({
          id: 9001,
          status: runPollCount >= 2 ? "completed" : "in_progress",
          conclusion: runPollCount >= 2 ? "success" : null,
          html_url: "https://github.com/o/r/actions/runs/9001",
        }),
        { status: 200 },
      );
    }
    if (s.includes("/runs/9001/jobs")) {
      return new Response(JSON.stringify({ jobs: [{ name: "Build macOS (arm64)", status: "completed", conclusion: "success" }] }), { status: 200 });
    }
    return new Response("", { status: 404 });
  };

  const found = await findDispatchedRun({
    repo: "o/r",
    runNonce: "n1-aabbccdd",
    token: "ghp_test",
    startedAtMs: Date.now(),
    fetchImpl: mockGitHubFetch,
    wait: async () => {},
  });
  assert.equal(found.id, 9001);

  const completed = await waitForRunCompletion({
    repo: "o/r",
    runId: 9001,
    token: "ghp_test",
    fetchImpl: mockGitHubFetch,
    wait: async () => {},
    pollIntervalMs: 1,
  });
  assert.equal(completed.run.conclusion, "success");

  const md = buildReleaseMarkdownSummary({
    version: "1.1.187-legacy.1",
    coreVersion: "v0.2.31",
    artifacts: [
      { target: "darwin-arm64", filename: "MyBuddy-1.1.187-legacy.1-mac-arm64.dmg", size: 150 * 1024 * 1024, sha256: "a".repeat(64), url: "https://mybuddy.mingya.com.cn/releases/api/v1/legacy-downloads/macos/arm64/1.1.187-legacy.1" },
    ],
  });
  assert.match(md, /Permanent Download/);
  assert.match(md, /legacy-downloads\/macos\/arm64\/1\.1\.187-legacy\.1/);
});

test("macos-legacy-build.yml reuses MYBUDDY_BUILD_SECRET without new OSS secrets and keeps build steps isolated", () => {
  const workflowRaw = readFileSync(new URL("../.github/workflows/macos-legacy-build.yml", import.meta.url), "utf8");
  const parsed = load(workflowRaw);

  assert.deepEqual(Object.keys(parsed.on), ["workflow_dispatch"]);
  assert.ok(Object.keys(parsed.on.workflow_dispatch.inputs).length <= 10);
  assert.doesNotMatch(workflowRaw, /LEGACY_OSS_/, "workflow must reuse MYBUDDY_BUILD_SECRET via Update Server without direct OSS secrets");

  for (const [jobName, job] of Object.entries(parsed.jobs)) {
    for (const step of job.steps || []) {
      if (typeof step.run === "string") {
        assert.doesNotMatch(step.run, /\$\{\{\s*inputs\./, `step "${step.name}" in ${jobName} must pass inputs via env:`);
      }
    }
  }

  assert.equal(parsed.jobs.build.env.MACOSX_DEPLOYMENT_TARGET, "11.0");
  assert.equal(parsed.jobs.build.environment, "MYBUDDY");

  // MYBUDDY_BUILD_SECRET must never leak into business-code compile/build steps.
  const isolatedSteps = new Set([
    "Build legacy Core binary (MACOSX_DEPLOYMENT_TARGET=11.0)",
    "Install Desktop dependencies",
    "Build, sign and notarize legacy macOS Desktop",
  ]);
  for (const step of parsed.jobs.build.steps) {
    if (isolatedSteps.has(step.name)) {
      assert.equal("MYBUDDY_BUILD_SECRET" in (step.env || {}), false, `MYBUDDY_BUILD_SECRET must not be exposed to "${step.name}"`);
    }
  }

  const buildCoreIndex = parsed.jobs.build.steps.findIndex((s) => s.name === "Build legacy Core binary (MACOSX_DEPLOYMENT_TARGET=11.0)");
  const saveCoreIndex = parsed.jobs.build.steps.findIndex((s) => s.name === "Save compiled legacy Core binary");
  const verifyCoreIndex = parsed.jobs.build.steps.findIndex((s) => s.name === "Verify legacy Core macOS dynamic libraries");
  assert.ok(buildCoreIndex >= 0 && saveCoreIndex > buildCoreIndex && verifyCoreIndex > saveCoreIndex);
  const buildCoreStep = parsed.jobs.build.steps[buildCoreIndex];
  assert.equal(buildCoreStep.env.LIBGIT2_NO_PKG_CONFIG, "1");
  assert.equal(buildCoreStep.env.LZMA_API_STATIC, "1");
  assert.equal(buildCoreStep.env.LIBLZMA_NO_PKG_CONFIG, "1");
  assert.equal(buildCoreStep.env.BZIP2_NO_PKG_CONFIG, "1");
  assert.match(buildCoreStep.run || "", /bash scripts\/check-macos-dylibs\.sh core-bin\/mybuddy-core/);
  assert.match(parsed.jobs.build.steps[verifyCoreIndex].run || "", /bash scripts\/check-macos-dylibs\.sh core-bin\/mybuddy-core/);

  const uploadStep = parsed.jobs.build.steps.find((s) => s.name === "Verify signed app and upload DMG via Update Server to OSS");
  assert.ok(uploadStep, "upload step must exist");
  assert.match(uploadStep.run || "", /xcrun stapler validate "\$APP_BUNDLE"/);
  assert.doesNotMatch(uploadStep.run || "", /xcrun stapler validate "\$DMG_FILE"/);

  const cleanupSigning = parsed.jobs.build.steps.find((s) => s.name === "Clean up macOS signing material");
  assert.equal(cleanupSigning?.if, "always()");

  assert.match(String(parsed.jobs.finalize.if), /always\(\)/);
  const cleanupSources = parsed.jobs.finalize.steps.find((s) => s.name === "Delete temporary private source archives via Update Server");
  assert.equal(cleanupSources?.if, "always()");
  assert.match(cleanupSources?.run || "", /delete-nonce-sources/);
});

test("git archive tar.gz extracts cleanly via tar --strip-components=1", () => {
  const tmp = mkdtempSync(join(tmpdir(), "legacy-archive-test-"));
  try {
    const repo = join(tmp, "repo");
    const extracted = join(tmp, "extracted");
    const archivePath = join(tmp, "source.tar.gz");
    mkdirSync(repo, { recursive: true });
    mkdirSync(extracted, { recursive: true });
    execFileSync("git", ["-C", repo, "init", "-q"]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "Cargo.toml"), '[workspace.package]\nversion = "0.2.31"\n');
    execFileSync("git", ["-C", repo, "add", "Cargo.toml"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    execFileSync("git", ["-C", repo, "archive", "--format=tar.gz", "--prefix=mybuddyCore/", "--output", archivePath, "HEAD"]);
    execFileSync("tar", ["-xzf", archivePath, "--strip-components=1", "-C", extracted]);
    assert.equal(readFileSync(join(extracted, "Cargo.toml"), "utf8"), '[workspace.package]\nversion = "0.2.31"\n');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

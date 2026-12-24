import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCliArgs,
  prepareBuildConfig,
  setupMacOSSigning,
} from "./prepare-build-config.mjs";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "mybuddy-build-config-test-"));
}

test("prepareBuildConfig fetches task desktop config with scope=desktop and masks secrets", async () => {
  const dir = makeTempDir();
  try {
    const envPath = join(dir, "github-env");
    const masked = [];
    let requestedUrl = "";
    let authHeader = "";
    const pubKeys = JSON.stringify({
      "platform-test-20260910": "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAtest\n-----END PUBLIC KEY-----\n",
    });

    await prepareBuildConfig(
      {
        mode: "task",
        target: "windows-x64",
        phase: "desktop",
        env: {
          UPDATE_SERVER_URL: "https://mybuddy.mingya.com.cn",
          TASK_ID: `bt_${"a".repeat(24)}`,
          MYBUDDY_BUILD_SECRET: "mbbld_secret_token",
          GITHUB_ENV: envPath,
        },
      },
      {
        request: async (url, init) => {
          requestedUrl = String(url);
          authHeader = init.headers.Authorization;
          return new Response(
            JSON.stringify({
              pilotUpdatePublicKeys: pubKeys,
              pilotOssHost: "mingya-myba.oss-cn-beijing.aliyuncs.com",
              wps365AppSecret: "wps-top-secret",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        retryOptions: { wait: async () => {} },
        writeLine: (line) => masked.push(line),
        log: () => {},
      },
    );

    assert.equal(
      requestedUrl,
      `https://mybuddy.mingya.com.cn/releases/ci/v1/tasks/bt_${"a".repeat(24)}/build-config?target=windows-x64&scope=desktop`,
    );
    assert.equal(authHeader, "Bearer mbbld_secret_token");
    assert.ok(masked.includes("::add-mask::wps-top-secret"));
    const written = readFileSync(envPath, "utf8");
    assert.match(written, /MYBUDDY_PILOT_UPDATE_PUBLIC_KEYS=/);
    assert.match(written, /MYBUDDY_PILOT_OSS_HOST=mingya-myba\.oss-cn-beijing\.aliyuncs\.com/);
    assert.match(written, /WPS365_APP_SECRET=wps-top-secret/);
    assert.doesNotMatch(written, /MYBUDDY_BUILD_SECRET/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepareBuildConfig sets up macOS signing, removes temporary p12, writes p8 and keychain pass with 0600", async () => {
  const dir = makeTempDir();
  try {
    const envPath = join(dir, "github-env");
    const runnerTemp = join(dir, "runner-temp");
    const masked = [];
    const commands = [];
    const p12Base64 = Buffer.from([0x30, 0x82, 0x01, 0x02, 0x03]).toString("base64");
    const p8Base64 = Buffer.from("-----BEGIN PRIVATE KEY-----\nabc123\n-----END PRIVATE KEY-----\n").toString("base64");

    await prepareBuildConfig(
      {
        mode: "legacy",
        runNonce: "20261224-01020304",
        phase: "all",
        requireSigning: true,
        env: {
          UPDATE_SERVER_URL: "https://mybuddy.mingya.com.cn",
          MYBUDDY_BUILD_SECRET: "mbbld_secret_token",
          GITHUB_ENV: envPath,
          RUNNER_TEMP: runnerTemp,
        },
      },
      {
        request: async (url) => {
          assert.equal(String(url), "https://mybuddy.mingya.com.cn/releases/ci/v1/legacy/build-config/20261224-01020304");
          return new Response(
            JSON.stringify({
              pilotUpdatePublicKeys: '{"k":"-----BEGIN PUBLIC KEY-----\\nx\\n-----END PUBLIC KEY-----\\n"}',
              wps365AppSecret: "wps-secret",
              macos: {
                identity: "Developer ID Application: Beijing Mingya Insurance Brokers Ltd. (2A5G279X96)",
                certificateP12Base64: p12Base64,
                p12Password: "p12-super-secret",
                notaryApiKeyP8Base64: p8Base64,
                notaryKeyId: "KEY1234567",
                notaryIssuerId: "11111111-2222-3333-4444-555555555555",
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
        retryOptions: { wait: async () => {} },
        execute: (cmd, args) => {
          commands.push([cmd, ...args]);
          if (args[0] === "import") {
            assert.ok(existsSync(args[1]), "certificate.p12 must exist during security import");
          }
        },
        writeLine: (line) => masked.push(line),
        log: () => {},
      },
    );

    assert.equal(existsSync(join(runnerTemp, "certificate.p12")), false, "temporary p12 must be removed immediately");
    assert.equal(existsSync(join(runnerTemp, "notary-key.p8")), true);
    assert.equal(statSync(join(runnerTemp, "notary-key.p8")).mode & 0o777, 0o600);
    assert.equal(existsSync(join(runnerTemp, "mybuddy-signing-keychain.pass")), true);
    assert.equal(statSync(join(runnerTemp, "mybuddy-signing-keychain.pass")).mode & 0o777, 0o600);
    assert.equal(commands.length, 7);
    assert.equal(commands[0][0], "security");
    assert.equal(commands[0][1], "create-keychain");

    const keychainPass = readFileSync(join(runnerTemp, "mybuddy-signing-keychain.pass"), "utf8");
    assert.ok(keychainPass.length >= 32);
    assert.ok(masked.includes(`::add-mask::${keychainPass}`));
    assert.ok(masked.includes("::add-mask::p12-super-secret"));
    assert.ok(masked.includes("::add-mask::KEY1234567"));
    assert.ok(masked.includes("::add-mask::11111111-2222-3333-4444-555555555555"));
    assert.ok(masked.includes("::add-mask::abc123"));

    const written = readFileSync(envPath, "utf8");
    assert.match(written, /MYBUDDY_MAC_RELEASE_SIGNING=1/);
    assert.match(written, /IDENTITY=Developer ID Application: Beijing Mingya Insurance Brokers Ltd\. \(2A5G279X96\)/);
    assert.match(written, /CSC_NAME=Developer ID Application: Beijing Mingya Insurance Brokers Ltd\. \(2A5G279X96\)/);
    assert.match(written, /NOTARY_KEY_ID=KEY1234567/);
    assert.match(written, /NOTARY_ISSUER_ID=11111111-2222-3333-4444-555555555555/);
    assert.doesNotMatch(written, /p12-super-secret/);
    assert.doesNotMatch(written, new RegExp(keychainPass));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setupMacOSSigning rejects invalid certificate or missing required certificate and cleans up temp p12", () => {
  const dir = makeTempDir();
  try {
    const envPath = join(dir, "github-env");
    const runnerTemp = join(dir, "runner-temp");
    assert.throws(
      () => setupMacOSSigning({}, { runnerTemp, envPath, requireSigning: true, log: () => {} }),
      /macCertificateP12Base64 is missing/,
    );
    assert.throws(
      () =>
        setupMacOSSigning(
          { certificateP12Base64: Buffer.from("not-a-p12").toString("base64") },
          { runnerTemp, envPath, log: () => {} },
        ),
      /PKCS#12/,
    );
    assert.throws(
      () =>
        setupMacOSSigning(
          {
            certificateP12Base64: Buffer.from([0x30, 0x82, 0x01]).toString("base64"),
            p12Password: "pw",
          },
          {
            runnerTemp,
            envPath,
            execute: () => {
              throw new Error("security failed");
            },
            writeLine: () => {},
            log: () => {},
          },
        ),
      /security failed/,
    );
    assert.equal(existsSync(join(runnerTemp, "certificate.p12")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseCliArgs validates modes and flags", () => {
  assert.deepEqual(parseCliArgs(["task", "darwin-arm64", "--phase", "desktop"]), {
    mode: "task",
    target: "darwin-arm64",
    runNonce: "",
    phase: "desktop",
    requireSigning: false,
  });
  assert.deepEqual(parseCliArgs(["legacy", "20261224-01020304", "--phase", "all", "--require-signing"]), {
    mode: "legacy",
    target: "",
    runNonce: "20261224-01020304",
    phase: "all",
    requireSigning: true,
  });
  assert.throws(() => parseCliArgs(["invalid", "x"]), /Usage:/);
});

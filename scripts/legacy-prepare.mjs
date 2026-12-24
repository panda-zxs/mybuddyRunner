import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateRunNonce } from "./legacy-transfer.mjs";
import { normalizeLegacyCoreTag, validateLegacyAppVersion } from "./legacy-set-version.mjs";

const SHA256_RE = /^[a-f0-9]{64}$/;
const COMMITS_RE = /^(?:[a-f0-9]{7,64}:[a-f0-9]{7,64})?$/;

const LEGACY_MAC_TARGETS = {
  arm64: {
    target: "darwin-arm64",
    os: "macos-latest",
    rustTarget: "aarch64-apple-darwin",
    arch: "arm64",
    desktopCommand: "node scripts/build-with-builder.js arm64 --mac --arm64",
  },
  x64: {
    target: "darwin-x64",
    os: "macos-15-intel",
    rustTarget: "x86_64-apple-darwin",
    arch: "x64",
    desktopCommand: "node scripts/build-with-builder.js x64 --mac --x64",
  },
};

export function prepareLegacyBuildPlan(env = process.env) {
  const version = validateLegacyAppVersion(env.INPUT_VERSION);
  const coreVersion = normalizeLegacyCoreTag(env.INPUT_CORE_VERSION);
  const runNonce = validateRunNonce(env.INPUT_RUN_NONCE);

  const desktopSourceSha256 = String(env.INPUT_DESKTOP_SOURCE_SHA256 || "").trim().toLowerCase();
  const coreSourceSha256 = String(env.INPUT_CORE_SOURCE_SHA256 || "").trim().toLowerCase();
  if (!SHA256_RE.test(desktopSourceSha256)) {
    throw new Error("desktop_source_sha256 must be a 64-character lowercase hex SHA-256 digest");
  }
  if (!SHA256_RE.test(coreSourceSha256)) {
    throw new Error("core_source_sha256 must be a 64-character lowercase hex SHA-256 digest");
  }

  const sourceCommits = String(env.INPUT_SOURCE_COMMITS || "").trim().toLowerCase();
  if (!COMMITS_RE.test(sourceCommits)) {
    throw new Error("source_commits must be empty or <desktop_sha>:<core_sha>");
  }

  const rawTargets = String(env.INPUT_TARGETS || "both").trim().toLowerCase();
  let selectedArches;
  if (rawTargets === "both") selectedArches = ["arm64", "x64"];
  else if (rawTargets === "arm64" || rawTargets === "x64") selectedArches = [rawTargets];
  else throw new Error(`Unsupported targets "${rawTargets}". Expected both, arm64, or x64`);

  const allowOverwrite = String(env.INPUT_ALLOW_OVERWRITE || "false").trim().toLowerCase() === "true";

  return {
    version,
    coreVersion,
    runNonce,
    desktopSourceSha256,
    coreSourceSha256,
    sourceCommits,
    allowOverwrite,
    matrix: { include: selectedArches.map((arch) => LEGACY_MAC_TARGETS[arch]) },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const plan = prepareLegacyBuildPlan(process.env);
  const outputPath = process.env.GITHUB_OUTPUT;
  const lines = [
    `version=${plan.version}`,
    `core_version=${plan.coreVersion}`,
    `run_nonce=${plan.runNonce}`,
    `desktop_source_sha256=${plan.desktopSourceSha256}`,
    `core_source_sha256=${plan.coreSourceSha256}`,
    `source_commits=${plan.sourceCommits}`,
    `allow_overwrite=${String(plan.allowOverwrite)}`,
    `matrix=${JSON.stringify(plan.matrix)}`,
  ];
  if (outputPath) {
    appendFileSync(outputPath, `${lines.join("\n")}\n`);
  }
  console.log(`Prepared macOS legacy build plan: version=${plan.version}, core=${plan.coreVersion}, targets=${plan.matrix.include.map((i) => i.target).join(",")}`);
}

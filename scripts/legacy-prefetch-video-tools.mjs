import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { downloadGitHubBytes } from "./github-release.mjs";

const pinned = JSON.parse(readFileSync(new URL("./legacy-video-tools-release.json", import.meta.url), "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function legacyVideoTarget(arch, manifest = pinned) {
  if (!["arm64", "x64"].includes(arch)) {
    throw new Error(`Unsupported macOS legacy video encoder arch: ${arch}`);
  }
  const targetKey = `darwin-${arch}`;
  const assets = manifest.targets?.[targetKey];
  if (!assets) {
    throw new Error(`Missing pinned legacy FFmpeg metadata for ${targetKey}`);
  }
  return {
    repository: manifest.repository,
    release: assets.release,
    assets,
    platform: "darwin",
    binaryArch: arch,
    name: "ffmpeg",
  };
}

export async function prefetchLegacyVideoTools(root, arch, options = {}) {
  const manifest = options.manifest || pinned;
  const hookPath = join(root, "scripts", "beforePack.js");
  if (!existsSync(hookPath)) {
    throw new Error("Legacy Desktop source missing scripts/beforePack.js");
  }
  const hookSource = readFileSync(hookPath, "utf8");
  const { repository, release, assets, platform, binaryArch, name } = legacyVideoTarget(arch, manifest);

  // Guard against accidentally feeding master (b6.1.1 on arm64) into the legacy workflow.
  if (arch === "arm64") {
    if (!hookSource.includes("'b4.4'") && !hookSource.includes('"b4.4"')) {
      throw new Error("Desktop source does not appear to be the macOS 11+ legacy branch (expected FFmpeg b4.4 for darwin-arm64)");
    }
  } else if (!hookSource.includes(`'${release}'`) && !hookSource.includes(`"${release}"`)) {
    throw new Error(`Desktop source FFmpeg release mismatch for darwin-${arch} (expected ${release})`);
  }

  const parent = join(root, "resources", "video-tools");
  const destination = join(parent, `${platform}-${arch}`);
  try {
    const previous = JSON.parse(readFileSync(join(destination, "source.json"), "utf8"));
    if (
      previous.release === release &&
      previous.platform === platform &&
      previous.binaryArch === binaryArch &&
      previous.sha256 === assets.binarySha256 &&
      sha256(readFileSync(join(destination, name))) === assets.binarySha256 &&
      sha256(readFileSync(join(destination, `${name}.LICENSE`))) === assets.license.sha256 &&
      sha256(readFileSync(join(destination, `${name}.README`))) === assets.readme.sha256
    ) {
      console.log(`Verified cached legacy FFmpeg ${release} for ${platform}-${arch}`);
      return destination;
    }
  } catch {
    /* Recreate an absent or incomplete cache from pinned assets. */
  }

  async function assetBytes(asset) {
    const bytes = await downloadGitHubBytes(
      `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`,
      "application/octet-stream",
      options,
    );
    if (bytes.length !== asset.size || sha256(bytes) !== asset.sha256) {
      throw new Error(`Legacy FFmpeg ${asset.name} checksum or size mismatch`);
    }
    return bytes;
  }

  const archive = await assetBytes(assets.archive);
  const binary = gunzipSync(archive, { maxOutputLength: 200 * 1024 * 1024 });
  if (sha256(binary) !== assets.binarySha256) {
    throw new Error("Legacy FFmpeg decompressed binary checksum mismatch");
  }
  const license = await assetBytes(assets.license);
  const readme = await assetBytes(assets.readme);

  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".ffmpeg-legacy-stage-"));
  try {
    writeFileSync(join(staging, name), binary);
    chmodSync(join(staging, name), 0o755);
    writeFileSync(join(staging, `${name}.LICENSE`), license);
    writeFileSync(join(staging, `${name}.README`), readme);
    writeFileSync(
      join(staging, "source.json"),
      JSON.stringify({ release, platform, binaryArch, sha256: assets.binarySha256 }),
    );
    rmSync(destination, { recursive: true, force: true });
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }

  console.log(`Verified legacy FFmpeg ${release} for ${platform}-${arch}, including required notices`);
  return destination;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [root, arch] = process.argv.slice(2);
  if (!root || !arch) {
    throw new Error("Usage: legacy-prefetch-video-tools.mjs <source-directory> <arm64|x64>");
  }
  await prefetchLegacyVideoTools(resolve(root), arch);
}

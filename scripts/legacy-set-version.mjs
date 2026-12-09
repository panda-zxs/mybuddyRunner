import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { applyCoreVersion } from "./set-core-version.mjs";

const LEGACY_APP_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const CONCRETE_CORE_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

export function validateLegacyAppVersion(rawVersion) {
  const version = String(rawVersion || "").trim();
  if (!LEGACY_APP_VERSION_RE.test(version)) {
    throw new Error(
      `Invalid legacy application version "${rawVersion}". Expected SemVer such as 1.1.187 or 1.1.187-legacy.1`,
    );
  }
  return version;
}

export function normalizeLegacyCoreTag(rawCoreVersion, desktopSourceDir = "") {
  let value = String(rawCoreVersion || "").trim();
  if (!value && desktopSourceDir) {
    const pkg = JSON.parse(readFileSync(resolve(desktopSourceDir, "package.json"), "utf8"));
    value = String(pkg.mybuddyCoreVersion || "").trim();
  }
  const match = CONCRETE_CORE_VERSION_RE.exec(value);
  if (!match) {
    throw new Error(
      `Invalid Core version "${value}". Expected concrete three-part version such as v0.2.31`,
    );
  }
  return `v${match[1]}.${match[2]}.${match[3]}`;
}

export function applyLegacyApplicationVersion(desktopSourceDir, rawVersion) {
  if (!desktopSourceDir) throw new Error("Missing Desktop source directory");
  const version = validateLegacyAppVersion(rawVersion);
  const pkgPath = resolve(desktopSourceDir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.version = version;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  return version;
}

export function applyLegacyCoreTag(coreSourceDir, rawCoreVersion, desktopSourceDir = "") {
  if (!coreSourceDir) throw new Error("Missing Core source directory");
  const coreTag = normalizeLegacyCoreTag(rawCoreVersion, desktopSourceDir);
  applyCoreVersion(coreSourceDir, coreTag);
  return coreTag;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [mode, targetDir, version, extraDir = ""] = process.argv.slice(2);
  if (mode === "desktop") {
    const applied = applyLegacyApplicationVersion(targetDir, version);
    console.log(`Applied legacy Desktop version: ${applied}`);
  } else if (mode === "core") {
    const applied = applyLegacyCoreTag(targetDir, version, extraDir);
    console.log(`Applied legacy Core tag: ${applied}`);
  } else {
    throw new Error("Usage: legacy-set-version.mjs <desktop|core> <source-dir> <version> [desktop-dir]");
  }
}

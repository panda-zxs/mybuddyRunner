import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function parseToolchainChannel(toolchainFile) {
  if (!existsSync(toolchainFile)) return "";
  const raw = readFileSync(toolchainFile, "utf8");
  const match = raw.match(/^\s*channel\s*=\s*"([^"]+)"/m);
  return match ? match[1].trim() : "";
}

/**
 * Resolve Core workspace layout across legacy root Cargo workspaces (`master`/`tauri`)
 * and v5 `codex-rs/` workspaces (`integration`).
 */
export function resolveCoreLayout(sourceDirectory, defaultToolchain = "1.95.0") {
  if (!sourceDirectory) throw new Error("missing Core source directory");
  const absSource = resolve(sourceDirectory);
  const rootCargo = join(absSource, "Cargo.toml");
  const codexCargo = join(absSource, "codex-rs", "Cargo.toml");
  const dirLabel = basename(absSource);

  if (existsSync(rootCargo)) {
    return {
      layout: "legacy",
      cargoDir: absSource,
      relativeCargoDir: dirLabel,
      cacheWorkspace: `${dirLabel} -> target`,
      toolchain: parseToolchainChannel(join(absSource, "rust-toolchain.toml")) || defaultToolchain,
    };
  }

  if (existsSync(codexCargo)) {
    const codexDir = join(absSource, "codex-rs");
    return {
      layout: "codex-v5",
      cargoDir: codexDir,
      relativeCargoDir: `${dirLabel}/codex-rs`,
      cacheWorkspace: `${dirLabel}/codex-rs -> target`,
      toolchain: parseToolchainChannel(join(codexDir, "rust-toolchain.toml")) || "1.99.1",
    };
  }

  throw new Error(`No Cargo.toml found in ${absSource} or ${join(absSource, "codex-rs")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [sourceDirectory, defaultToolchain = "1.95.0"] = process.argv.slice(2);
  const resolved = resolveCoreLayout(sourceDirectory, defaultToolchain);
  if (process.env.GITHUB_ENV) {
    appendFileSync(
      process.env.GITHUB_ENV,
      `CORE_CARGO_DIR=${resolved.cargoDir}\nCORE_LAYOUT=${resolved.layout}\n`,
    );
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `layout=${resolved.layout}\ncargo_dir=${resolved.cargoDir}\ntoolchain=${resolved.toolchain}\ncache_workspace=${resolved.cacheWorkspace}\n`,
    );
  }
  console.log(JSON.stringify(resolved));
}

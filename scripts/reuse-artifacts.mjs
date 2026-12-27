import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, createWriteStream, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchWithRetry } from "./request-retry.mjs";
import { taskAttemptHeaders } from "./task-state.mjs";
import { checkDesktopPackages } from "./desktop-artifacts.mjs";

const [target, directory] = process.argv.slice(2);
const base = new URL(process.env.UPDATE_SERVER_URL || "");
const taskId = process.env.TASK_ID || "";
const secret = process.env.MYBUDDY_BUILD_SECRET || "";
if (base.protocol !== "https:" || !/^bt_[a-f0-9]{24}$/.test(taskId) || !/^(darwin|windows|linux)-(arm64|x64)$/.test(target) || !secret || !directory) throw new Error("invalid artifact reuse configuration");
const restored = [];
const missing = new Set();
const entries = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile());
checkDesktopPackages(target, entries.map(entry => entry.name), process.env.APPLICATION_VERSION);
for (const entry of entries) {
  const file = join(directory, entry.name);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const response = await fetchWithRetry(new URL(`/releases/ci/v1/tasks/${taskId}/artifacts/desktop/${target}/${encodeURIComponent(entry.name)}`, base), {
    headers: { Authorization: `Bearer ${secret}`, ...taskAttemptHeaders(process.env.TASK_ATTEMPT), "If-None-Match": `"${hash.digest("hex")}"` }, redirect: "error",
  }, { label: `artifact reuse check for ${entry.name}` });
  if (response.status === 404) missing.add(entry.name);
  if (response.status === 304 || response.status === 404) { await response.body?.cancel(); continue; }
  if (!response.ok || !response.body) throw new Error(`artifact reuse failed (${response.status})`);
  const digest = response.headers.get("x-content-sha256");
  const size = Number(response.headers.get("content-length"));
  if (!/^[a-f0-9]{64}$/.test(digest || "") || !Number.isSafeInteger(size) || size < 1) throw new Error("invalid artifact metadata");
  const temporary = `${file}.partial`;
  try {
    const actual = createHash("sha256");
    await pipeline(Readable.fromWeb(response.body), new Transform({ transform(chunk, encoding, callback) { actual.update(chunk); callback(null, chunk); } }), createWriteStream(temporary));
    if (statSync(temporary).size !== size || actual.digest("hex") !== digest) throw new Error(`artifact integrity check failed: ${entry.name}`);
    renameSync(temporary, file);
    restored.push(entry.name);
    console.log(`Reused uploaded ${entry.name}`);
  } finally { rmSync(temporary, { force: true }); }
}

// A newly signed installer can differ from a previous upload. Rebuild any
// unregistered map against the actual bytes, in a step without the CI secret.
const rebuild = restored.filter((name) => missing.has(`${name}.blockmap`));
if (rebuild.length) {
  appendFileSync(process.env.GITHUB_OUTPUT, `rebuild_blockmaps=${JSON.stringify(rebuild)}\n`);
}

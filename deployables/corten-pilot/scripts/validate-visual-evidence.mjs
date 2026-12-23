import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const [manifestPath, expectedCommit = process.env.GITHUB_SHA] = process.argv.slice(2);
assert(manifestPath, "usage: node scripts/validate-visual-evidence.mjs <manifest> [commit]");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
assert.equal(manifest.schemaVersion, 2, "unsupported visual evidence schema");
if (expectedCommit) assert.equal(manifest.commit, expectedCommit, "visual evidence commit does not match release");
assert.ok(manifest.entries?.length > 0, "visual evidence contains no captures");
const screenshots = new Set();
for (const entry of manifest.entries) {
  assert.match(entry.route, /^\//, "capture route must be a path");
  assert.ok(entry.viewport?.width && entry.viewport?.height, "capture viewport is missing");
  const { theme, motion, forcedColors, state } = entry.visual ?? {};
  assert.ok(["light", "dark"].includes(theme), "capture theme is invalid");
  assert.ok(["reduce", "no-preference"].includes(motion), "capture motion is invalid");
  assert.ok(["active", "none"].includes(forcedColors), "capture forced-colors state is invalid");
  assert.ok(["loading", "ready", "empty", "error"].includes(state), "capture state is invalid");
  // One route can hold several captures in the same state (a sheet, a scrolled section). Each is its own file.
  assert(!screenshots.has(entry.screenshot), `duplicate visual evidence screenshot: ${entry.screenshot}`);
  screenshots.add(entry.screenshot);
  const bytes = await readFile(entry.screenshot);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    entry.sha256,
    `screenshot hash mismatch: ${entry.screenshot}`,
  );
}
console.log(`validated ${manifest.entries.length} visual evidence captures for ${manifest.commit ?? "unknown commit"}`);

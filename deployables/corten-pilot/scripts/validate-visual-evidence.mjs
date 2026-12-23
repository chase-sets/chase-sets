import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const [manifestPath, expectedCommit = process.env.GITHUB_SHA] = process.argv.slice(2);
assert(manifestPath, "usage: node scripts/validate-visual-evidence.mjs <manifest> [commit]");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
assert.equal(manifest.schemaVersion, 1, "unsupported visual evidence schema");
if (expectedCommit) assert.equal(manifest.commit, expectedCommit, "visual evidence commit does not match release");
assert.ok(manifest.entries?.length > 0, "visual evidence contains no captures");
const cells = new Set();
for (const entry of manifest.entries) {
  assert.match(entry.route, /^\//, "capture route must be a path");
  assert.ok(entry.viewport?.width && entry.viewport?.height, "capture viewport is missing");
  assert.ok(["light", "dark", "unknown"].includes(entry.theme), "capture theme is invalid");
  assert.ok(["reduce", "no-preference"].includes(entry.motion), "capture motion is invalid");
  assert.ok(["active", "none"].includes(entry.forcedColors), "capture forced-colors state is invalid");
  assert.ok(["loading", "ready", "empty", "error"].includes(entry.state), "capture state is invalid");
  const cell = [
    entry.route,
    entry.viewport.width,
    entry.viewport.height,
    entry.theme,
    entry.motion,
    entry.forcedColors,
    entry.state,
  ].join("|");
  assert(!cells.has(cell), `duplicate visual evidence cell: ${cell}`);
  cells.add(cell);
  const bytes = await readFile(entry.screenshot);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    entry.sha256,
    `screenshot hash mismatch: ${entry.screenshot}`,
  );
}
console.log(`validated ${manifest.entries.length} visual evidence captures for ${manifest.commit ?? "unknown commit"}`);

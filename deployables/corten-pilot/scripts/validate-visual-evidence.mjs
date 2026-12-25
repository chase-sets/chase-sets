import assert from "node:assert/strict";
import { readVisualEvidence } from "./visual-evidence.mjs";

const [manifestPath, expectedCommit = process.env.GITHUB_SHA] = process.argv.slice(2);
assert(manifestPath, "usage: node scripts/validate-visual-evidence.mjs <manifest> [commit]");
const manifest = await readVisualEvidence(manifestPath, expectedCommit);
console.log(`validated ${manifest.entries.length} visual evidence captures for ${manifest.commit ?? "unknown commit"}`);

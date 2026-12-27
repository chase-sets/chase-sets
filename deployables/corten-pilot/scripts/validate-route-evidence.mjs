// The release's route evidence, whole: every capture packages/design-system/ROUTE_VISUAL_CONTRACT.json
// requires, from the commit under test, with each picture as it was taken.
import assert from "node:assert/strict";
import { assertRouteEvidence, readRouteContract } from "./route-evidence.mjs";
import { readVisualEvidence } from "./visual-evidence.mjs";

const [commit, ...paths] = process.argv.slice(2);
assert(
  /^[0-9a-f]{40}$/.test(commit ?? "") && paths.length > 0,
  "usage: node scripts/validate-route-evidence.mjs <full commit> <manifest>...",
);
const manifests = [];
for (const path of paths) manifests.push(await readVisualEvidence(path, commit));
const count = assertRouteEvidence(readRouteContract(), manifests);
console.log(`validated ${count} route captures for ${commit}`);

#!/usr/bin/env node
import { canaryIdsOf, compareStaged, readStagedExport } from "./src/staged-export.ts";
const [baselineFile, currentFile, canaryFile] = process.argv.slice(2);
if (!baselineFile || !currentFile || !canaryFile)
  throw new Error("usage: node --import tsx compare-staged.mjs baseline.csv current.csv canary.csv");
const baseline = await readStagedExport(baselineFile),
  current = await readStagedExport(currentFile);
const ids = canaryIdsOf(await readStagedExport(canaryFile));
// Every seller column of every row must be the baseline's; only the provider's market columns may drift.
const result = compareStaged(baseline, current, ids);
const equal =
  !result.headerChanged &&
  result.rowsAddedOrMissing === 0 &&
  result.otherRowsDiffering === 0 &&
  result.canaryRowsOtherColumns === 0 &&
  result.canaryRowsDiffering.length === 0;
console.log(
  `equal=${equal ? "yes" : "no"}; canaryRows=${ids.length}; baselineRows=${baseline.rows.size}; currentRows=${current.rows.size}; canaryRowsDiffering=${result.canaryRowsDiffering.length}; canaryRowsOtherColumns=${result.canaryRowsOtherColumns}; otherRowsDiffering=${result.otherRowsDiffering}; rowsAddedOrMissing=${result.rowsAddedOrMissing}; headerChanged=${result.headerChanged ? "yes" : "no"}`,
);
if (!equal) process.exitCode = 2;

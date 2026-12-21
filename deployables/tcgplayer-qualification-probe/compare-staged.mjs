#!/usr/bin/env node
import { canaryIdsOf, compareSparseWindow, compareStaged, readStagedExport } from "./src/staged-export.ts";
const args = process.argv.slice(2);
if (args[0] === "--sparse") {
  // The Move to Live window: Staged is a sparse list of staged rows, not a copy of Live. Before the window
  // the current Staged export is the baseline itself; after it, the closing export.
  const [liveFile, stagedBaselineFile, stagedCurrentFile, canaryFile] = args.slice(1);
  if (!liveFile || !stagedBaselineFile || !stagedCurrentFile || !canaryFile || args.length !== 5)
    throw new Error(
      "usage: node --import tsx compare-staged.mjs --sparse live-baseline.csv staged-baseline.csv staged-current.csv canary.csv",
    );
  const live = await readStagedExport(liveFile),
    stagedBaseline = await readStagedExport(stagedBaselineFile),
    stagedCurrent = await readStagedExport(stagedCurrentFile);
  const ids = canaryIdsOf(await readStagedExport(canaryFile));
  const result = compareSparseWindow(live, stagedBaseline, stagedCurrent, ids);
  const yes = (value) => (value ? "yes" : "no");
  console.log(
    `equal=${yes(result.equal)}; admissible=${yes(result.admissible)}; liveRows=${live.rows.size}; stagedBaselineRows=${stagedBaseline.rows.size}; stagedCurrentRows=${stagedCurrent.rows.size}; foreignRows=${result.foreignRows}; foreignRowsOnLive=${result.foreignRowsOnLive}; foreignRowsPendingPrice=${result.foreignRowsPendingPrice}; foreignRowsPendingQuantity=${result.foreignRowsPendingQuantity}; foreignTotalsNotLive=${result.foreignTotalsNotLive}; canaryRowsNotOnLive=${result.canaryRowsNotOnLive}; canaryRowsInStagedBaseline=${result.canaryRowsInStagedBaseline}; foreignRowsDiffering=${result.foreignRowsDiffering}; rowsAddedOrMissing=${result.rowsAddedOrMissing}; canaryRowsInStaged=${result.canaryRowsInStaged}; canaryRowsNotSettled=${result.canaryRowsNotSettled}; headerChanged=${yes(result.headerChanged)}`,
  );
  if (!result.equal || !result.admissible) process.exitCode = 2;
} else {
  const [baselineFile, currentFile, canaryFile] = args;
  if (!baselineFile || !currentFile || !canaryFile)
    throw new Error(
      "usage: node --import tsx compare-staged.mjs baseline.csv current.csv canary.csv | --sparse live-baseline.csv staged-baseline.csv staged-current.csv canary.csv",
    );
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
}

#!/usr/bin/env node
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeCsv } from "./src/csv.ts";
import { canaryIdsOf, compareStaged, planSparseRestore, readStagedExport } from "./src/staged-export.ts";
import { ADD, PRICE, TOTAL, strictPrice, strictUploadPrice } from "./src/staged-rows.ts";
const refuse = (reason) => {
  console.log(`restore=refused; reason=${reason}`);
  process.exit(2);
};
if (process.argv[2] === "--sparse") {
  // The Move to Live window on a sparse Staged export: the restore is planned from all four page exports.
  const [liveBaselineFile, liveCurrentFile, stagedBaselineFile, stagedCurrentFile, canaryFile, outputFile] =
    process.argv.slice(3);
  if (!outputFile || process.argv.length !== 9)
    throw new Error(
      "usage: node --import tsx make-restore.mjs --sparse live-baseline.csv live-current.csv staged-baseline.csv staged-current.csv canary.csv restore.csv",
    );
  const liveBaseline = await readStagedExport(liveBaselineFile);
  const ids = canaryIdsOf(await readStagedExport(canaryFile));
  // At most one restore per pair of baselines and canary rows, as below.
  const identity = createHash("sha256")
    .update(await readFile(liveBaselineFile))
    .update("\n")
    .update(await readFile(stagedBaselineFile))
    .update(`\n${[...ids].sort().join(",")}`)
    .digest("hex");
  const marker = join(dirname(resolve(liveBaselineFile)), `staged-restore-${identity}.used`);
  try {
    await access(marker);
    refuse("one-shot-marker-present");
  } catch {}
  const plan = planSparseRestore(
    liveBaseline,
    await readStagedExport(liveCurrentFile),
    await readStagedExport(stagedBaselineFile),
    await readStagedExport(stagedCurrentFile),
    ids,
  );
  if ("refusal" in plan) refuse(plan.refusal);
  const facts = `compensationRows=${plan.compensationRows}; canaryRestoreRows=${plan.canaryRestoreRows}; foreignRestoreRows=${plan.foreignRestoreRows}; restoresWaiting=${plan.restoresWaiting}; rowsSold=${plan.rowsSold}`;
  // A move is needed only for rows whose Live value must change; a cancelled pending delta is never moved.
  const move = plan.canaryRestoreRows + plan.foreignRestoreRows + plan.restoresWaiting > 0 ? "needed" : "not-needed";
  if (!plan.rows.length) {
    console.log(`restore=not-needed; ${facts}; move=${move}`);
    process.exit();
  }
  try {
    await writeFile(marker, "one-shot restore marker\n", { encoding: "utf8", flag: "wx" });
  } catch {
    refuse("one-shot-marker-present");
  }
  await writeCsv(outputFile, { header: liveBaseline.header, rows: plan.rows });
  console.log(
    `restore=written; rows=${plan.rows.length}; ${facts}; move=${move}; values=live-baseline; prices=strict-two-place`,
  );
  process.exit();
}
const [baselineFile, currentFile, canaryFile, outputFile] = process.argv.slice(2);
if (!baselineFile || !currentFile || !canaryFile || !outputFile)
  throw new Error(
    "usage: node --import tsx make-restore.mjs baseline.csv current.csv canary.csv restore.csv | --sparse live-baseline.csv live-current.csv staged-baseline.csv staged-current.csv canary.csv restore.csv",
  );
const baseline = await readStagedExport(baselineFile),
  current = await readStagedExport(currentFile);
const ids = canaryIdsOf(await readStagedExport(canaryFile));
// At most one restore per baseline and pair of canary rows. The marker is named for the baseline's bytes and
// those two rows and sits beside the baseline, so the output path and the baseline's file name do not matter.
const identity = createHash("sha256")
  .update(await readFile(baselineFile))
  .update(`\n${[...ids].sort().join(",")}`)
  .digest("hex");
const marker = join(dirname(resolve(baselineFile)), `staged-restore-${identity}.used`);
try {
  await access(marker);
  refuse("one-shot-marker-present");
} catch {}
// Any difference the canary does not explain is refused: a restore must never write over an unrelated change.
const result = compareStaged(baseline, current, ids);
if (result.headerChanged) refuse("header-changed");
if (result.rowsAddedOrMissing) refuse("rows-added-or-missing");
if (result.otherRowsDiffering) refuse("non-canary-row-diff");
if (result.canaryRowsOtherColumns) refuse("canary-row-unrelated-column-diff");
const rows = [];
for (const id of result.canaryRowsDiffering) {
  const source = baseline.rows.get(id),
    target = current.rows.get(id);
  const before = source.sellerColumns[TOTAL],
    after = target.sellerColumns[TOTAL];
  if (!/^\d+$/.test(before) || !/^\d+$/.test(after)) refuse("quantity-not-nonnegative");
  let price;
  try {
    price = strictUploadPrice(strictPrice(source.sellerColumns[PRICE]));
    // A pending delta with the baseline's total and price is not something a quantity delta can undo.
    if (before === after && strictPrice(target.sellerColumns[PRICE]) === strictPrice(source.sellerColumns[PRICE]))
      refuse("pending-delta-unexplained");
  } catch {
    refuse("price-invalid");
  }
  // The row is the baseline's own, not the current one: only the delta and the two-place price are derived.
  rows.push(
    Object.freeze({
      ...source.marketColumns,
      ...source.sellerColumns,
      [ADD]: String(Number(before) - Number(after)),
      [PRICE]: price,
    }),
  );
}
if (!rows.length) {
  console.log("restore=not-needed");
  process.exit();
}
try {
  // Created exclusively, so two runs started together cannot both write a restore.
  await writeFile(marker, "one-shot restore marker\n", { encoding: "utf8", flag: "wx" });
} catch {
  refuse("one-shot-marker-present");
}
await writeCsv(outputFile, { header: baseline.header, rows });
console.log(`restore=written; rows=${rows.length}; values=baseline; prices=strict-two-place`);

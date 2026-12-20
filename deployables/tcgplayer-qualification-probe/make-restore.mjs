#!/usr/bin/env node
import { createHash } from "node:crypto";
import { access, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeCsv } from "./src/csv.ts";
import { canaryIdsOf, compareStaged, readStagedExport } from "./src/staged-export.ts";
import { ADD, PRICE, TOTAL, strictPrice, strictUploadPrice } from "./src/staged-rows.ts";
const [baselineFile, currentFile, canaryFile, outputFile] = process.argv.slice(2);
if (!baselineFile || !currentFile || !canaryFile || !outputFile)
  throw new Error("usage: node --import tsx make-restore.mjs baseline.csv current.csv canary.csv restore.csv");
const refuse = (reason) => {
  console.log(`restore=refused; reason=${reason}`);
  process.exit(2);
};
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

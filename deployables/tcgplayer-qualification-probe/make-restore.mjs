#!/usr/bin/env node
import { readCsv, strictPrice, strictUploadPrice, writeCsv } from "./src/csv.ts";
const [baselineFile, currentFile, outputFile] = process.argv.slice(2);
if (!baselineFile || !currentFile || !outputFile)
  throw new Error("usage: make-restore.mjs baseline.csv current.csv restore.csv");
const baseline = await readCsv(baselineFile),
  current = await readCsv(currentFile);
const currentById = new Map(current.rows.map((row) => [row["TCGplayer Id"], row]));
const changed = [];
for (const source of baseline.rows) {
  const target = currentById.get(source["TCGplayer Id"]);
  if (!target) {
    console.log("restore=refused; reason=missing-current-row");
    process.exitCode = 2;
    break;
  }
  if (
    source["Total Quantity"] === target["Total Quantity"] &&
    source["TCG Marketplace Price"] === target["TCG Marketplace Price"]
  )
    continue;
  if (!/^\d+$/.test(source["Total Quantity"]) || !/^\d+$/.test(target["Total Quantity"])) {
    console.log("restore=refused; reason=quantity-not-nonnegative");
    process.exitCode = 2;
    break;
  }
  const delta = Number(source["Total Quantity"]) - Number(target["Total Quantity"]);
  const price = strictUploadPrice(strictPrice(source["TCG Marketplace Price"]));
  changed.push(Object.freeze({ ...target, "Add to Quantity": String(delta), "TCG Marketplace Price": price }));
}
if (process.exitCode) process.exit();
if (!changed.length) {
  console.log("restore=not-needed");
  process.exit();
}
await writeCsv(outputFile, { header: baseline.header, rows: changed });
console.log(`restore=written; rows=${changed.length}; prices=strict-two-place; source=read-derived`);

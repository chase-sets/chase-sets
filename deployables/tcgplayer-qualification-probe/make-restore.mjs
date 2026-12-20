#!/usr/bin/env node
import { access, readFile, writeFile } from "node:fs/promises";
import { readCsv, strictPrice, strictUploadPrice, writeCsv } from "./src/csv.ts";
const [baselineFile, currentFile, canaryFile, outputFile] = process.argv.slice(2);
if (!baselineFile || !currentFile || !canaryFile || !outputFile)
  throw new Error("usage: make-restore.mjs baseline.csv current.csv canary.csv restore.csv");
const marker = `${outputFile}.used`;
try {
  await access(marker);
  console.log("restore=refused; reason=one-shot-marker-present");
  process.exitCode = 2;
  process.exit();
} catch {}
const baseline = await readCsv(baselineFile),
  current = await readCsv(currentFile),
  canary = await readCsv(canaryFile);
const ids = new Set(canary.rows.map((row) => row["TCGplayer Id"]));
const currentById = new Map(current.rows.map((row) => [row["TCGplayer Id"], row]));
const baselineById = new Map(baseline.rows.map((row) => [row["TCGplayer Id"], row]));
const differing = new Set(
  [...baselineById.keys(), ...currentById.keys()].filter(
    (id) =>
      JSON.stringify([baselineById.get(id)?.["Total Quantity"], baselineById.get(id)?.["TCG Marketplace Price"]]) !==
      JSON.stringify([currentById.get(id)?.["Total Quantity"], currentById.get(id)?.["TCG Marketplace Price"]]),
  ),
);
if ([...differing].some((id) => !ids.has(id))) {
  console.log("restore=refused; reason=non-canary-row-diff");
  process.exitCode = 2;
  process.exit();
}
const changed = [];
for (const id of ids) {
  const source = baselineById.get(id),
    target = currentById.get(id);
  if (!source || !target) {
    console.log("restore=refused; reason=missing-canary-row");
    process.exitCode = 2;
    process.exit();
  }
  if (
    source["Total Quantity"] === target["Total Quantity"] &&
    source["TCG Marketplace Price"] === target["TCG Marketplace Price"]
  )
    continue;
  if (!/^\d+$/.test(source["Total Quantity"]) || !/^\d+$/.test(target["Total Quantity"])) {
    console.log("restore=refused; reason=quantity-not-nonnegative");
    process.exitCode = 2;
    process.exit();
  }
  changed.push(
    Object.freeze({
      ...target,
      "Add to Quantity": String(Number(source["Total Quantity"]) - Number(target["Total Quantity"])),
      "TCG Marketplace Price": strictUploadPrice(strictPrice(source["TCG Marketplace Price"])),
    }),
  );
}
await writeFile(marker, "one-shot restore marker\n", "utf8");
if (!changed.length) {
  console.log("restore=not-needed");
  process.exit();
}
await writeCsv(outputFile, { header: baseline.header, rows: changed });
console.log(`restore=written; rows=${changed.length}; prices=strict-two-place; source=read-derived`);

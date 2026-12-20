#!/usr/bin/env node
import { readCsv } from "./src/csv.ts";
const [baselineFile, currentFile, canaryFile] = process.argv.slice(2);
if (!baselineFile || !currentFile || !canaryFile)
  throw new Error("usage: compare-staged.mjs baseline.csv current.csv canary.csv");
const baseline = await readCsv(baselineFile),
  current = await readCsv(currentFile),
  canary = await readCsv(canaryFile);
const ids = [...new Set(canary.rows.map((row) => row["TCGplayer Id"]))];
const byId = (table, id) => table.rows.find((row) => row["TCGplayer Id"] === id);
const values = (table, id) => {
  const row = byId(table, id);
  return row ? [row["Total Quantity"], row["Add to Quantity"], row["TCG Marketplace Price"]] : null;
};
const equal = ids.every((id) => JSON.stringify(values(baseline, id)) === JSON.stringify(values(current, id)));
console.log(
  `equal=${equal ? "yes" : "no"}; canaryRows=${ids.length}; baselineRows=${baseline.rows.length}; currentRows=${current.rows.length}`,
);
if (!equal) process.exitCode = 2;

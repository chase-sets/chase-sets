#!/usr/bin/env node
import { preferredOrFirstTwo, readCsv, strictPrice, strictUploadPrice, writeCsv } from "./src/csv.ts";
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("usage: make-canary.mjs baseline.csv canary.csv");
const table = await readCsv(input);
const selected = preferredOrFirstTwo(table);
if (selected.length !== 2) throw new Error("canary-needs-two-eligible-rows");
const ids = new Set(selected.map((row) => row["TCGplayer Id"]));
const rows = table.rows.map((row) => {
  if (!ids.has(row["TCGplayer Id"])) return row;
  const price = strictPrice(row["TCG Marketplace Price"]);
  return Object.freeze({ ...row, "Add to Quantity": "-1", "TCG Marketplace Price": strictUploadPrice(price + 1) });
});
await writeCsv(output, { header: table.header, rows });
console.log(`canary=written; rows=${selected.length}; ids=${[...ids].join(",")}; priceDelta=+0.01; quantity=-1`);

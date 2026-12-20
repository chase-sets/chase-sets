#!/usr/bin/env node
import { preferredOrFirstTwo, readCsv, strictPrice, strictUploadPrice, writeCsv } from "./src/csv.ts";
const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("usage: node --import tsx make-canary.mjs baseline.csv canary.csv");
const table = await readCsv(input);
const selected = preferredOrFirstTwo(table);
if (selected.length !== 2) throw new Error("canary-needs-two-eligible-rows");
const rows = selected.map((row) =>
  Object.freeze({
    ...row,
    "Add to Quantity": "-1",
    "TCG Marketplace Price": strictUploadPrice(strictPrice(row["TCG Marketplace Price"]) + 1),
  }),
);
await writeCsv(output, { header: table.header, rows });
console.log(
  `canary=written; rows=2; ids=${rows.map((row) => row["TCGplayer Id"]).join(",")}; priceDelta=+0.01; quantity=-1`,
);

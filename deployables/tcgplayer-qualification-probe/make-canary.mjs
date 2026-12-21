#!/usr/bin/env node
import { preferredOrFirstTwo, readCsv, strictPrice, strictUploadPrice, writeCsv } from "./src/csv.ts";
const [input, output, stagedFile] = process.argv.slice(2);
if (!input || !output)
  throw new Error("usage: node --import tsx make-canary.mjs baseline.csv canary.csv [staged-baseline.csv]");
const table = await readCsv(input);
// For the Move to Live window the baseline is the Live export and the third file is the Staged export: a row
// Staged already holds is somebody else's staged change and is never a canary row.
const staged = stagedFile ? new Set((await readCsv(stagedFile)).rows.map((row) => row["TCGplayer Id"])) : new Set();
const selected = preferredOrFirstTwo(table, staged);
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
  `canary=written; rows=2; ids=${rows.map((row) => row["TCGplayer Id"]).join(",")}; priceDelta=+0.01; quantity=-1${stagedFile ? `; stagedRowsExcluded=${staged.size}` : ""}`,
);

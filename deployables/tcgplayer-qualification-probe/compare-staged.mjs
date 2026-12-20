#!/usr/bin/env node
import { readCsv } from "./src/csv.ts";
const [leftFile, rightFile] = process.argv.slice(2);
if (!leftFile || !rightFile) throw new Error("usage: compare-staged.mjs baseline.csv current.csv");
const left = await readCsv(leftFile),
  right = await readCsv(rightFile);
const normalize = (table) =>
  JSON.stringify({
    header: table.header,
    rows: [...table.rows]
      .sort((a, b) => String(a["TCGplayer Id"]).localeCompare(String(b["TCGplayer Id"])))
      .map((row) => table.header.map((column) => row[column] ?? "")),
  });
const equal = normalize(left) === normalize(right);
console.log(`equal=${equal ? "yes" : "no"}; baselineRows=${left.rows.length}; currentRows=${right.rows.length}`);
if (!equal) process.exitCode = 2;

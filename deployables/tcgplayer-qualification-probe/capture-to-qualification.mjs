#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { qualificationFromCapture } from "./src/capture.ts";
const args = process.argv.slice(2);
const input = args[0],
  output = args[1];
const atIndex = args.indexOf("--recorded-at");
const recordedAt = atIndex >= 0 ? args[atIndex + 1] : undefined;
if (!input || !output || (atIndex >= 0 && !recordedAt) || args.length !== (atIndex >= 0 ? 4 : 2))
  throw new Error(
    "usage: node --import tsx capture-to-qualification.mjs capture.json qualification.json [--recorded-at UTC]",
  );
const receipt = JSON.parse(await readFile(input, "utf8"));
// Without --recorded-at the qualification carries the receipt's own capture time. This machine's clock is never read.
const qualification = qualificationFromCapture(receipt, recordedAt);
await writeFile(output, `${JSON.stringify(qualification, null, 2)}\n`, "utf8");
console.log(
  `qualification=written; captureDigest=${qualification.captureDigest}; recordedAt=${qualification.recordedAt}; recordedAtSource=${recordedAt ? "stated" : "receipt-captured-at"}; providerBuild=${qualification.providerBuild}; review=required`,
);

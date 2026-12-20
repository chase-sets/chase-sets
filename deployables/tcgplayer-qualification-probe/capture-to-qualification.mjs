#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { qualificationFromCapture } from "./src/capture.ts";
const [input, output] = process.argv.slice(2);
if (!input || !output)
  throw new Error("usage: node --import tsx capture-to-qualification.mjs capture.json qualification.json");
const receipt = JSON.parse(await readFile(input, "utf8"));
const qualification = qualificationFromCapture(receipt);
await writeFile(output, `${JSON.stringify(qualification, null, 2)}\n`, "utf8");
console.log(`qualification=written; captureDigest=${qualification.captureDigest}`);

#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { moveToLiveQualificationFromCapture } from "./src/move-to-live-capture.ts";
const args = process.argv.slice(2);
const input = args[0],
  output = args[1];
const atIndex = args.indexOf("--recorded-at");
const recordedAt = atIndex >= 0 ? args[atIndex + 1] : undefined;
if (!input || !output || (atIndex >= 0 && !recordedAt) || args.length !== (atIndex >= 0 ? 4 : 2))
  throw new Error(
    "usage: node --import tsx move-to-live-capture-to-qualification.mjs capture.json qualification.json [--recorded-at UTC]",
  );
const receipt = JSON.parse(await readFile(input, "utf8"));
// Without --recorded-at the qualification carries the time the window's last request completed. This
// machine's clock is never read.
const { qualification, review } = moveToLiveQualificationFromCapture(receipt, recordedAt);
await writeFile(output, `${JSON.stringify(qualification, null, 2)}\n`, "utf8");
console.log(
  `qualification=written; captureDigest=${qualification.captureDigest}; recordedAt=${qualification.recordedAt}; recordedAtSource=${recordedAt ? "stated" : "window-end"}; providerBuild=${qualification.providerBuild}; stagedAfterMove=${qualification.stagedAfterMove}; moves=${review.moves}; foreignRows=${review.foreignRows}; foreignRowsWaiting=${review.foreignRowsWaiting}; liveReads=${review.liveReads}; stepsArmedAgain=${review.stepsArmedAgain}; rowsChangedElsewhere=${review.rowsChangedElsewhere}; listsNeverFilled=${review.listsNeverFilled}; review=required`,
);

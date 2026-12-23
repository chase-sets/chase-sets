#!/usr/bin/env node
import process from "node:process";
import { readOption } from "./lib/cli-options.mjs";
import { preparePlaywrightFlakeReport } from "./lib/playwright-flake-report.mjs";

const { artifactName } = await preparePlaywrightFlakeReport({ lane: readOption(process.argv.slice(2), "--lane") });
console.log(`Prepared ${artifactName}.`);

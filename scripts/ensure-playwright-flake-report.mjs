#!/usr/bin/env node
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const PLAYWRIGHT_FLAKE_REPORT_PATH = resolve("artifacts/playwright-flake/report.json");

export async function ensurePlaywrightFlakeReport(path = PLAYWRIGHT_FLAKE_REPORT_PATH) {
  try {
    await access(path);
    return false;
  } catch {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `${JSON.stringify({ schemaVersion: "playwright-flake/v1", truncated: false, tests: [] }, null, 2)}\n`,
    );
    return true;
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replaceAll("\\", "/")}`).href) {
  const created = await ensurePlaywrightFlakeReport();
  console.log(created ? "Created empty Playwright flake report." : "Playwright flake report already exists.");
}

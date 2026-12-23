import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

export const PLAYWRIGHT_FLAKE_SCHEMA_VERSION = "playwright-flake/v1";
export const PLAYWRIGHT_FLAKE_REPORT_PATH = resolve("artifacts/playwright-flake/report.json");

// One lane per Platform PR job that runs Playwright. The weekly digest asks GitHub for these exact artifact
// names, so a job whose lane is missing here is invisible to it. scripts/playwright-flake-report.test.mjs
// checks this list against the workflow and the largest E2E matrix.
export const PLAYWRIGHT_FLAKE_LANES = Object.freeze([
  "catalog-uat-synthetic",
  "corten-admin-1",
  "corten-admin-2",
  "corten-admin-3",
  "corten-marketplace",
  "corten-public",
  "e2e-0",
  "e2e-1",
  "e2e-2",
  "e2e-3",
]);

export const PLAYWRIGHT_FLAKE_OUTCOMES = Object.freeze(["findings", "clean", "empty", "unreadable"]);

const FAILED_STATUSES = new Set(["failed", "timedOut", "interrupted"]);

export function playwrightFlakeArtifactName(lane, outcome) {
  return `playwright-flake-${lane}-${outcome}`;
}

export function playwrightFlakeTestFinding(test) {
  const results = Array.isArray(test?.results) ? test.results : [];
  const passed = results.some((result) => result?.status === "passed");
  return {
    passedOnRetry: results.some((result) => result?.status === "passed" && Number(result.retry) > 0),
    failed: !passed && results.some((result) => FAILED_STATUSES.has(result?.status)),
  };
}

// The outcome is part of the artifact name, so the digest downloads only the reports that hold a finding.
export function classifyPlaywrightFlakeReport(report) {
  if (report?.schemaVersion !== PLAYWRIGHT_FLAKE_SCHEMA_VERSION || !Array.isArray(report.tests)) return "unreadable";
  if (report.tests.length === 0) return "empty";
  // A truncated report cannot prove that the tests it left out were clean.
  if (report.truncated) return "findings";
  return report.tests.some((test) => {
    const { passedOnRetry, failed } = playwrightFlakeTestFinding(test);
    return passedOnRetry || failed;
  })
    ? "findings"
    : "clean";
}

export async function preparePlaywrightFlakeReport({
  lane,
  path = PLAYWRIGHT_FLAKE_REPORT_PATH,
  githubOutputPath = process.env.GITHUB_OUTPUT,
}) {
  if (!PLAYWRIGHT_FLAKE_LANES.includes(lane)) throw new Error("Unknown Playwright flake report lane.");
  let outcome;
  try {
    outcome = classifyPlaywrightFlakeReport(JSON.parse(await readFile(path, "utf8")));
  } catch (error) {
    // A suite without the Playwright reporter writes no file. Anything else means a report was lost.
    outcome = error?.code === "ENOENT" ? "empty" : "unreadable";
  }
  if (outcome === "empty" || outcome === "unreadable") {
    // Never upload contents that are not a sanitized report. The artifact name still records the loss.
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      `${JSON.stringify({ schemaVersion: PLAYWRIGHT_FLAKE_SCHEMA_VERSION, truncated: false, tests: [] }, null, 2)}\n`,
    );
  }
  const artifactName = playwrightFlakeArtifactName(lane, outcome);
  if (githubOutputPath) await appendFile(githubOutputPath, `artifact-name=${artifactName}\n`);
  return { lane, outcome, artifactName };
}

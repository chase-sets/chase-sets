import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { batchBrowserE2eSuiteIds, e2eSuites } from "./e2e-suites.mjs";
import {
  classifyPlaywrightFlakeReport,
  PLAYWRIGHT_FLAKE_LANES,
  preparePlaywrightFlakeReport,
} from "./lib/playwright-flake-report.mjs";

const EMPTY = { schemaVersion: "playwright-flake/v1", truncated: false, tests: [] };
const report = (results, extra = {}) => ({
  schemaVersion: "playwright-flake/v1",
  truncated: false,
  tests: [{ file: "a.spec.ts", titlePath: ["a"], results }],
  ...extra,
});
const passed = { status: "passed", retry: 0 };
const failed = { status: "failed", retry: 0 };

const tempDirs = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function prepare(lane, contents) {
  const directory = await mkdtemp(join(tmpdir(), "playwright-flake-"));
  tempDirs.push(directory);
  const path = join(directory, "report.json");
  const githubOutputPath = join(directory, "output");
  if (contents !== undefined) await writeFile(path, contents);
  const result = await preparePlaywrightFlakeReport({ lane, path, githubOutputPath });
  return { result, written: await readFile(path, "utf8"), output: await readFile(githubOutputPath, "utf8") };
}

describe("Playwright flake report", () => {
  it.each([
    ["clean", report([passed])],
    ["clean", report([{ status: "skipped", retry: 0 }])],
    ["findings", report([failed, { status: "passed", retry: 1 }])],
    ["findings", report([failed])],
    ["findings", report([{ status: "timedOut", retry: 0 }])],
    ["findings", report([passed], { truncated: true })],
    ["empty", EMPTY],
    ["unreadable", { ...report([failed]), schemaVersion: "other/v1" }],
    ["unreadable", { schemaVersion: "playwright-flake/v1" }],
    ["unreadable", null],
  ])("classifies a %s report", (outcome, value) => {
    expect(classifyPlaywrightFlakeReport(value)).toBe(outcome);
  });

  it("names the artifact after the lane and outcome and leaves a real report unchanged", async () => {
    const contents = JSON.stringify(report([failed, { status: "passed", retry: 1 }]));
    const { result, written, output } = await prepare("corten-admin-2", contents);
    expect(result.outcome).toBe("findings");
    expect(output).toBe("artifact-name=playwright-flake-corten-admin-2-findings\n");
    expect(written).toBe(contents);
  });

  it.each([
    ["missing", undefined, "empty"],
    ["half-written", '{"schemaVersion":"playwright-fl', "unreadable"],
    ["another schema", '{"schemaVersion":"other/v1","secret":"x"}', "unreadable"],
  ])(
    "replaces a %s report with an empty body and records the outcome in the name",
    async (_name, contents, outcome) => {
      const { written, output } = await prepare("e2e-0", contents);
      expect(JSON.parse(written)).toEqual(EMPTY);
      expect(output).toBe(`artifact-name=playwright-flake-e2e-0-${outcome}\n`);
    },
  );

  it("refuses a lane the digest does not read", async () => {
    await expect(prepare("e2e-99", JSON.stringify(EMPTY))).rejects.toThrow("Unknown Playwright flake report lane.");
  });

  it("publishes one listed lane from every Platform PR job that runs Playwright", async () => {
    const workflow = parseYaml(await readFile(".github/workflows/platform-pr.yml", "utf8"));
    const published = [];
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const runsPlaywright = (job.steps ?? []).filter(({ run }) =>
        /playwright test |pnpm run test:e2e:suite /u.test(run ?? ""),
      );
      const publishers = (job.steps ?? []).filter(
        ({ uses }) => uses === "./.github/actions/publish-playwright-flake-report",
      );
      expect(publishers.length, id).toBe(runsPlaywright.length > 0 ? 1 : 0);
      if (publishers.length === 0) continue;
      expect(runsPlaywright, id).toHaveLength(1);
      const [producer] = runsPlaywright;
      expect(publishers[0], id).toMatchObject({
        if: `\${{ !cancelled() && steps.${producer.id}.outcome != 'skipped' }}`,
        "continue-on-error": true,
      });
      expect(job.steps.indexOf(publishers[0]), id).toBe(job.steps.indexOf(producer) + 1);
      const { lane } = publishers[0].with;
      if (lane.includes("matrix.shard")) {
        published.push(...job.strategy.matrix.shard.map((shard) => lane.replace("${{ matrix.shard }}", shard)));
      } else if (lane.includes("strategy.job-index")) {
        const batches = batchBrowserE2eSuiteIds(e2eSuites.map((suite) => suite.id));
        published.push(...batches.map((_batch, index) => lane.replace("${{ strategy.job-index }}", index)));
      } else {
        published.push(lane);
      }
    }
    expect(published.sort()).toEqual([...PLAYWRIGHT_FLAKE_LANES].sort());
  });

  it("uploads only the sanitized report", async () => {
    const action = parseYaml(await readFile(".github/actions/publish-playwright-flake-report/action.yml", "utf8"));
    expect(action.runs.steps[1].with).toEqual({
      name: "${{ steps.report.outputs.artifact-name }}",
      path: "artifacts/playwright-flake/report.json",
      "if-no-files-found": "error",
      "retention-days": 14,
    });
  });
});

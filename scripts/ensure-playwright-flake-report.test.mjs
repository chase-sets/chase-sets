import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePlaywrightFlakeReport } from "./ensure-playwright-flake-report.mjs";

const tempDirs = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("ensurePlaywrightFlakeReport", () => {
  it("creates the bounded empty schema when no Playwright reporter ran", async () => {
    const directory = await mkdtemp(join(tmpdir(), "playwright-flake-"));
    tempDirs.push(directory);
    const path = join(directory, "report.json");

    await expect(ensurePlaywrightFlakeReport(path)).resolves.toBe(true);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      schemaVersion: "playwright-flake/v1",
      truncated: false,
      tests: [],
    });
  });

  it("does not replace a report emitted by a Playwright reporter", async () => {
    const directory = await mkdtemp(join(tmpdir(), "playwright-flake-"));
    tempDirs.push(directory);
    const path = join(directory, "report.json");
    const report = { schemaVersion: "playwright-flake/v1", truncated: true, tests: [{ file: "spec.ts" }] };
    await writeFile(path, JSON.stringify(report));

    await expect(ensurePlaywrightFlakeReport(path)).resolves.toBe(false);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(report);
  });
});

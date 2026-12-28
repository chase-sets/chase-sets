import { describe, expect, it } from "vitest";
import { listWorkspacePackages } from "../lib/repo.mjs";
import { databaseTestScriptViolations } from "./run.mjs";

const unit = 'vitest run --config ./tests/vitest.config.mjs --exclude "**/*.db.test.*"';
const database = "vitest run --config ./tests/vitest.config.mjs .db.test.";
const testFiles = ["bounded-contexts/example/api.test.ts", "bounded-contexts/example/api.db.test.ts"];

function violations(scripts, { files = testFiles, readsDatabaseUrl = () => false, testProfile = "db" } = {}) {
  return databaseTestScriptViolations({
    packageJson: { chaseSets: { testProfile }, scripts },
    testFiles: files,
    readsDatabaseUrl,
  });
}

describe("database test scripts", () => {
  it("accepts scripts that select database tests by file name", () => {
    expect(violations({ test: "vitest run", "test:unit": unit, "test:fast": unit, "test:db": database })).toEqual([]);
    expect(
      violations({
        "test:unit": unit,
        "test:db": "pnpm run test:db:1 && pnpm run test:db:2",
        "test:db:1": "vitest run --shard=1/2 .db.test.",
        "test:db:2": "vitest run --shard=2/2 .db.test.",
      }),
    ).toEqual([]);
  });

  it("accepts a workspace that only has a database run", () => {
    expect(violations({ "test:db": "vitest run" }, { readsDatabaseUrl: () => true })).toEqual([]);
  });

  it("refuses database tests that no script runs", () => {
    expect(violations({ "test:unit": unit })).toEqual(["workspace has .db.test. files but no test:db script"]);
  });

  it("refuses a list of files in either run", () => {
    expect(
      violations({ "test:unit": `${unit} --exclude api.db.test.ts`, "test:db": `${database} api.db.test.ts` }),
    ).toEqual(
      ["test:unit", "test:db"].map(
        (name) => `${name} names single .db.test. files; select them by the file name rule instead`,
      ),
    );
  });

  it("refuses a run without a database that does not exclude database tests", () => {
    const message = 'runs without a database and must carry --exclude "**/*.db.test.*"';
    expect(violations({ "test:unit": "vitest run", "test:db": database })).toEqual([`test:unit ${message}`]);
    // Without the db profile, the unit job runs the plain test script.
    expect(violations({ test: "vitest run", "test:db": database }, { testProfile: null })).toEqual([
      `test ${message}`,
    ]);
  });

  it("refuses a database run that also selects other tests", () => {
    expect(violations({ "test:unit": unit, "test:db": "vitest run" })).toEqual([
      "test:db must select its files with the .db.test. filter",
    ]);
  });

  it("refuses a test that reads the database URL under another name", () => {
    expect(violations({ "test:unit": unit, "test:db": database }, { readsDatabaseUrl: () => true })).toEqual([
      "bounded-contexts/example/api.test.ts reads TEST_DATABASE_URL, so its name must end in .db.test.ts or .db.test.tsx",
    ]);
  });

  it("runs every part of a database run that is split into shards", () => {
    const split = listWorkspacePackages().flatMap(({ name, packageJson }) => {
      const shards = Object.entries(packageJson.scripts ?? {}).flatMap(([script, command]) =>
        script.startsWith("test:db:") ? [...command.matchAll(/--shard=(\d+\/\d+)/g)].map(([, shard]) => shard) : [],
      );
      return shards.length > 0 ? [{ name, shards }] : [];
    });
    expect(split.length).toBeGreaterThan(0);
    for (const { name, shards } of split) {
      expect(shards, name).toEqual(shards.map((_, index) => `${index + 1}/${shards.length}`));
    }
  });
});

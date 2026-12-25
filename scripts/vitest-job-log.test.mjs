import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { findVitestJob, readVitestFailures, VITEST_JOBS } from "./lib/vitest-job-log.mjs";

const at = "2026-07-07T00:00:00.0000000Z ";
const banner = (kind, count) =>
  `\u001b[31m⎯⎯⎯⎯\u001b[39m\u001b[1m\u001b[41m Failed ${kind} ${count} \u001b[49m\u001b[22m\u001b[31m⎯⎯⎯⎯\u001b[39m`;
const fail = (...names) => `\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m ${names.join("\u001b[2m > \u001b[22m")}`;
const exit = "##[error]Process completed with exit code 1.";

function workspaceLog(workspaces, { failed = Object.keys(workspaces), ended = true } = {}) {
  const lines = Object.entries(workspaces).flatMap(([name, body]) => body.map((line) => `[${name}] ${line}`));
  if (failed.length > 0) lines.push(`Failed workspaces: ${failed.join(", ")}`);
  if (ended) lines.push(exit);
  return lines.map((line) => at + line).join("\n");
}
const read = (log, workspaces = true) => readVitestFailures(log, { workspaces });

describe("Vitest job log", () => {
  it("reads the failed suites and tests of each workspace", () => {
    const log = workspaceLog({
      "@chase-sets/pricing": ["✓ passes", banner("Tests", 1), fail("a.test.ts", "prices", "one"), "Error: no"],
      "@chase-sets/auth": [
        banner("Suites", 1),
        // Vitest repeats a suite that failed in both beforeAll and afterAll.
        fail("b.test.ts", "suite"),
        fail("b.test.ts", "suite"),
        banner("Tests", 1),
        fail("c.test.ts", "two"),
      ],
    });
    expect(read(log)).toEqual({
      failures: [
        { workspace: "@chase-sets/pricing", name: "a.test.ts > prices > one" },
        { workspace: "@chase-sets/auth", name: "b.test.ts > suite" },
        { workspace: "@chase-sets/auth", name: "c.test.ts > two" },
      ],
      gaps: [],
    });
  });

  it("reads a script job, whose lines have no workspace", () => {
    const log = [banner("Tests", 1), fail("scripts/a.test.mjs", "one"), exit].map((line) => at + line).join("\n");
    expect(read(log, false)).toEqual({ failures: [{ workspace: "", name: "scripts/a.test.mjs > one" }], gaps: [] });
  });

  it.each([
    ["a blank test name", [banner("Tests", 1), fail("a.test.ts", "suite", "")], 0],
    ["a test name with only control characters", [banner("Tests", 1), fail("a.test.ts", "\u0000\u202e\u0007")], 0],
    ["a blank suite name", [banner("Tests", 1), fail("a.test.ts", "", "one")], 0],
    ["two failures with one name", [banner("Tests", 2), fail("a.test.ts", "one"), fail("a.test.ts", "one")], 1],
    ["a missing failure", [banner("Tests", 2), fail("a.test.ts", "one")], 1],
  ])("reports %s as a gap", (_case, lines, named) => {
    const { failures, gaps } = read(workspaceLog({ "@chase-sets/auth": lines }));
    expect(failures).toHaveLength(named);
    expect(gaps).toEqual([expect.stringMatching(/^@chase-sets\/auth-named-\d-of-\d-failures$/u)]);
  });

  it.each([
    ["colors", "\u001b[31mone\u001b[39m two"],
    ["cursor movement", "one\u001b[2K two"],
    ["a terminal link", "\u001b]8;;https://example.com\u0007one\u001b]8;;\u0007 two"],
    ["a terminal link with a string terminator", "\u001b]8;;https://example.com\u001b\\one\u001b]8;;\u001b\\ two"],
    ["an unfinished terminal sequence", "one two\u001b"],
    ["an 8-bit terminal sequence", "\u009b31mone two"],
    ["an 8-bit control character", "one\u0085two"],
    ["NUL", "one\u0000two"],
    ["a carriage return", "one\rtwo"],
    ["a line separator", "one\u2028two"],
    ["a text direction override", "\u202eone\u202c two"],
    ["a text direction isolate", "\u2066one\u2069\u200f two"],
    ["invisible characters", "o\u200bn\ufeffe\u{e0041} two"],
  ])("removes %s from a test name", (_case, name) => {
    const { failures, gaps } = read(
      workspaceLog({ "@chase-sets/auth": [banner("Tests", 1), fail("a.test.ts", name)] }),
    );
    expect(failures).toEqual([{ workspace: "@chase-sets/auth", name: "a.test.ts > one two" }]);
    expect(gaps).toEqual([]);
  });

  it("cuts a long name without leaving half a character", () => {
    const name = `${"x".repeat(287)}\u{1f600}`;
    const { failures } = read(workspaceLog({ "@chase-sets/auth": [banner("Tests", 1), fail("a.test.ts", name)] }));
    expect(failures[0].name).toHaveLength(300);
    expect(failures[0].name.isWellFormed()).toBe(true);
  });

  it("reports a log that was cut off", () => {
    const body = { "@chase-sets/auth": [banner("Tests", 1), fail("a.test.ts", "one")] };
    expect(read(workspaceLog(body, { failed: [], ended: false })).gaps).toEqual([
      "log-incomplete",
      "failed-workspaces-not-listed",
    ]);
  });

  it("reports a failure that names no test", () => {
    expect(read(at + exit)).toEqual({ failures: [], gaps: ["no-failed-test-named"] });
    const body = { "@chase-sets/auth": [banner("Tests", 1), fail("a.test.ts", "one")] };
    expect(read(workspaceLog(body, { failed: ["@chase-sets/auth", "@chase-sets/catalog"] })).gaps).toEqual([
      "@chase-sets/catalog-named-no-failed-test",
    ]);
  });

  it("names the Platform PR jobs and steps that run Vitest suites", async () => {
    const workflow = parseYaml(await readFile(".github/workflows/platform-pr.yml", "utf8"));
    const found = [];
    for (const job of Object.values(workflow.jobs)) {
      const names = job.strategy?.matrix?.include?.map(({ name }) => name) ?? [job.name];
      for (const step of job.steps ?? []) {
        if (!/run-workspaces\.mjs "?test|pnpm run test:scripts|context-proof-sets\.mjs run/u.test(step.run ?? ""))
          continue;
        const definitions = new Set(names.map(findVitestJob).filter(Boolean));
        expect(definitions.size, job.name).toBe(1);
        const [definition] = definitions;
        expect(step.name).toBe(definition.step);
        expect(definition.workspaces).toBe(step.run.includes("run-workspaces.mjs"));
        // Without prefixed output the reader could not tell which workspace a failure belongs to.
        if (definition.workspaces) expect(step.run).toMatch(/--concurrency=(?:[2-9]|"\$DB_WORKSPACE_CONCURRENCY")/u);
        found.push(definition.name);
      }
    }
    expect(found.sort()).toEqual(VITEST_JOBS.map(({ name }) => name).sort());
    expect(workflow.name).toBe("Platform PR");
  });
});

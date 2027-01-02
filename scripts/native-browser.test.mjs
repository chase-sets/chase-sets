import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handoverIn, handoverTable, suiteCommand, suites } from "./native-browser.mjs";

const workflow = readFileSync(new URL("../.github/workflows/platform-pr.yml", import.meta.url), "utf8");
const line = (type, rest) =>
  `[WebServer] [platform-api-native] 2027-01-01T00:00:00Z  INFO Words. type="${type}" ${rest}`;
const relayed = "platform-api.native.relayed";

describe("browser suites with the API's native host in front", () => {
  it.each(suites)("runs the specs of the required %s job against its system", (suite) => {
    const { run, system } = suiteCommand(workflow, suite);
    expect(system).toBe(`corten-${suite}`);
    expect(run).toContain("pnpm exec playwright test");
  });

  it("refuses a suite it does not know, and a step it could not run by itself", () => {
    expect(() => suiteCommand(workflow, "mobile")).toThrow("name a suite");
    const given = { run: "echo ${{ github.sha }}", system: "corten-admin" };
    const jobs = {
      "corten-admin-browser": {
        steps: [{ id: "specs", run: given.run, env: { CHASE_SETS_BROWSER_E2E_SYSTEM: given.system } }],
      },
    };
    expect(() => suiteCommand(JSON.stringify({ jobs }), "admin")).toThrow("need more than their command");
    expect(() => suiteCommand("jobs: {}", "admin")).toThrow("has no specs");
  });

  it("reads what the host left to the TypeScript API, with colors or without", () => {
    const said = 'method="GET" route="/api/lists/:id" reason="not-enabled"';
    const wanted = { kind: "relayed", method: "GET", route: "/api/lists/:id", reason: "not-enabled" };
    expect(handoverIn(line(relayed, said))).toEqual(wanted);
    const colored = line(relayed, said).replaceAll(/(\w+)=/gu, "\u001b[3m$1\u001b[0m\u001b[2m=\u001b[0m");
    expect(handoverIn(colored)).toEqual(wanted);
    expect(handoverIn(line("platform-api.native.failed", said))).toBeUndefined();
    expect(handoverIn("[platform-api] GET /api/lists 200")).toBeUndefined();
  });

  it("tells each route once, and how often one was refused", () => {
    const refused = { kind: "refused", method: "POST", route: "/api/lists", reason: "setting" };
    const left = { kind: "relayed", method: "GET", route: "none", reason: "no-rule" };
    const table = handoverTable("admin", [refused, left, refused]);
    expect(table.split("\n").slice(4, -1)).toEqual([
      "| no-rule | GET | `none` | relayed |",
      "| setting | POST | `/api/lists` | refused 2 |",
    ]);
    expect(handoverTable("admin", [])).toContain("None.");
  });
});

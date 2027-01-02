import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { answerIn, askedIn, handoverIn, handoverReport, suiteCommand, suites } from "./native-browser.mjs";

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
    expect(handoverIn(line(relayed, said.replace("/api/lists/:id", "/api/health/ready")))).toBeUndefined();
    expect(handoverIn("[platform-api] GET /api/lists 200")).toBeUndefined();
  });

  it("knows which of the two completed a request, by its route's pattern", () => {
    const completed = "http.request.completed";
    const said = 'method="GET" route="/api/lists/:id" status=200 statusClass="2xx" durationMs=3';
    expect(answerIn(line(completed, said))).toEqual({ of: "native", method: "GET", route: "/api/lists/:id" });
    const json = (route, type = completed) =>
      `[WebServer] [platform-api] ${JSON.stringify({ level: "info", message: "Words.", type, method: "POST", route, status: 200 })}`;
    expect(answerIn(json("/api/lists"))).toEqual({ of: "typescript", method: "POST", route: "/api/lists" });
    expect(answerIn(json("/api/health/ready"))).toBeUndefined();
    expect(answerIn(json("/api/healthy"))).toBeDefined();
    expect(answerIn(json("/api/lists", "http.request.error"))).toBeUndefined();
    expect(answerIn(json("/api/lists").replace("platform-api", "platform-worker"))).toBeUndefined();
    expect(answerIn(line(relayed, said))).toBeUndefined();
  });

  it("tells the share the host answered, and every route it left with how often and why", () => {
    const refused = { kind: "refused", method: "POST", route: "/api/lists", reason: "setting" };
    const named = { kind: "relayed", method: "GET", route: "/api/lists/:id", reason: "not-enabled" };
    const unknown = { kind: "relayed", method: "GET", route: "none", reason: "no-rule" };
    const answer = (of, route) => ({ of, method: "GET", route });
    const answers = [
      ...Array.from({ length: 5 }, () => answer("native", "/api/carts")),
      answer("typescript", "/api/lists/:id"),
      answer("typescript", "/api/lists/:id"),
      answer("typescript", "/api/odd"),
    ];
    const handovers = [refused, named, unknown, refused];
    const report = handoverReport("admin", { handovers, answers, minutes: 9.26, memory: 140 });
    expect(report).toContain("answered 5 of 10 requests itself (50.0 %), left 3 to the TypeScript API and refused 2.");
    expect(report).toContain("took 9.3 minutes. The host's memory was 140 MiB at most.");
    expect(report).toContain("The worker was the TypeScript one.");
    expect(report.split("\n").slice(8, -1)).toEqual([
      "| 2 | refused | setting | POST | `/api/lists` |",
      "| 2 | relayed | not-enabled | GET | `/api/lists/:id` |",
      "| 1 | relayed | no-rule | GET | `/api/odd` |",
    ]);
    const line = "[provider-stand-ins] stripe was asked POST /v1/customers";
    expect(askedIn(`[WebServer] ${line}`)).toBe("stripe was asked POST /v1/customers");
    expect(askedIn("[platform-api] stripe was asked POST /v1/customers")).toBeUndefined();
    const asked = [askedIn(line), askedIn(line)];
    const told = handoverReport("admin", { handovers: [], answers: [], minutes: 1, memory: 0, asked });
    expect(told).toContain("\n- stripe was asked POST /v1/customers: 2\n");
    expect(askedIn("[provider-stand-ins] social-sign-in was asked POST /x")).toBe("social-sign-in was asked POST /x");
    const worker = { memory: 90 };
    const nothing = handoverReport("admin", { handovers: [], answers: [], minutes: 1, memory: 0, worker });
    expect(nothing).toContain("The worker ran without Node. Its memory was 90 MiB at most.");
    expect(nothing).toContain("answered 0 of 0 requests itself, left 0");
    expect(nothing).toContain("not measured");
    expect(nothing).not.toContain("| Requests |");
  });

  it("runs all suites against main each day, unless main is the one that passed last", () => {
    const { on, jobs } = parse(
      readFileSync(new URL("../.github/workflows/native-browser.yml", import.meta.url), "utf8"),
    );
    expect(on.schedule).toEqual([{ cron: "3 3 * * *" }]);
    // A schedule has no inputs.
    const text = JSON.stringify(jobs);
    for (const [input, otherwise] of [
      ["suite", "all"],
      ["contexts", "preview"],
      ["relays", "counted"],
      ["worker", "typescript"],
    ])
      expect(text.split(`inputs.${input}`).length, input).toBe(text.split(`inputs.${input} || '${otherwise}'`).length);
    expect(jobs.host.if).toBe("needs.due.outputs.due == 'true' && (inputs.suite || 'all') != 'worker'");
    expect(jobs.worker.if).toContain(`contains(fromJSON('["all","worker"]'), inputs.suite || 'all')`);
    expect(on.workflow_dispatch.inputs.suite.options).toEqual(["all", ...suites, "worker"]);
    expect(jobs.report.if).toContain("github.event_name == 'schedule'");
    expect(jobs.report.needs).toEqual(["due", "host", "browser", "worker"]);
  });
});

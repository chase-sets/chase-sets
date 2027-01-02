import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  censusSeconds,
  censusSourceUrl,
  disposableUrl,
  parseBinaryReport,
  planCensus,
} from "../src/native-group-census";

const CA = "/runner/tmp/digitalocean-managed-postgres-ca.pem";
const BUNDLE = "/census/runner/digitalocean-managed-postgres-ca.pem";
const managed = (extra = "") =>
  `postgresql://reader:secret@db.example.ondigitalocean.com:25060/inventory?sslmode=verify-full&uselibpqcompat=true&sslrootcert=${encodeURIComponent(CA)}${extra}`;

describe("planCensus", () => {
  it("keeps the named order and collects each source once", () => {
    const plan = planCensus(["allocation", "hold", "item"], undefined);
    expect(plan).toEqual({
      groups: ["allocation", "hold", "item"],
      target: "inventory",
      sources: ["inventory"],
      indexing: undefined,
    });
  });

  it("reads the target context too when a group appends to it, after the contexts it reads", () => {
    // Its streams are what the group folds before it decides.
    expect(planCensus(["reserve-outcome", "payment-capture"], undefined).sources).toEqual([
      "inventory",
      "payments",
      "ordering",
    ]);
    // One that appends to the context it reads, one over several sources, and one that only writes rows.
    expect(planCensus(["order-page"], undefined).sources).toEqual(["ordering"]);
    expect(planCensus(["listing-supply"], undefined).sources).toEqual(["marketplace", "catalog", "ordering"]);
    expect(planCensus(["fulfill-account"], undefined)).toMatchObject({ target: "fulfillment", sources: ["identity"] });
    // A reaction that appends nothing.
    expect(planCensus(["evidence-erasure"], undefined)).toMatchObject({ target: "channels", sources: ["identity"] });
  });

  it("refuses unregistered, repeated, empty and oversized group lists", () => {
    expect(() => planCensus([], undefined)).toThrow("between 1 and 32");
    expect(() => planCensus(["allocation", "nope"], undefined)).toThrow("registered native groups");
    expect(() => planCensus(["allocation", "allocation"], undefined)).toThrow("each once");
    expect(() =>
      planCensus(
        Array.from({ length: 33 }, () => "allocation"),
        undefined,
      ),
    ).toThrow("between 1 and 32");
    expect(() => planCensus(["__proto__"], undefined)).toThrow("registered native groups");
  });

  it("refuses groups that write different target contexts", () => {
    expect(() => planCensus(["allocation", "support-hold"], undefined)).toThrow("same target context");
  });

  it("requires the indexing decision exactly when a group reads it", () => {
    expect(planCensus(["market"], "off").indexing).toBe(false);
    expect(planCensus(["market"], "on").indexing).toBe(true);
    expect(planCensus(["market"], "on").sources).toEqual([
      "identity",
      "catalog",
      "inventory",
      "checkout",
      "marketplace",
      "ordering",
    ]);
    expect(() => planCensus(["market"], undefined)).toThrow("exactly when");
    expect(() => planCensus(["allocation"], "on")).toThrow("exactly when");
    expect(() => planCensus(["market"], "yes")).toThrow("on or off");
  });

  it("requires the prepaid balance setting exactly when funding-source is named", () => {
    expect(planCensus(["payment-source", "funding-source"], undefined, "on").prepaid).toBe(true);
    expect(planCensus(["funding-source"], undefined, "off").prepaid).toBe(false);
    expect(() => planCensus(["funding-source"], undefined)).toThrow("exactly when");
    expect(() => planCensus(["payment-source"], undefined, "on")).toThrow("exactly when");
    expect(() => planCensus(["funding-source"], undefined, "yes")).toThrow("on or off");
  });
});

describe("censusSourceUrl", () => {
  it("re-points a verified managed URL at the census CA bundle and changes nothing else", () => {
    const url = new URL(censusSourceUrl(managed(), CA, BUNDLE));
    expect(url.hostname).toBe("db.example.ondigitalocean.com");
    expect(url.port).toBe("25060");
    expect(url.pathname).toBe("/inventory");
    expect(url.username).toBe("reader");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sslmode: "verify-full",
      uselibpqcompat: "true",
      sslrootcert: BUNDLE,
    });
  });

  it("refuses a missing, unverified, extra-parameter or foreign-CA URL", () => {
    expect(() => censusSourceUrl(undefined, CA, BUNDLE)).toThrow("is missing");
    expect(() => censusSourceUrl(managed().replace("verify-full", "require"), CA, BUNDLE)).toThrow("not a verified");
    expect(() => censusSourceUrl(managed("&options=-c"), CA, BUNDLE)).toThrow("not a verified");
    expect(() => censusSourceUrl(managed().replace(encodeURIComponent(CA), "/other.pem"), CA, BUNDLE)).toThrow(
      "not a verified",
    );
    expect(() => censusSourceUrl(managed().replace("postgresql:", "http:"), CA, BUNDLE)).toThrow("not a verified");
  });
});

describe("disposableUrl", () => {
  it("admits only a loopback PostgreSQL", () => {
    expect(disposableUrl("postgresql://postgres:pw@127.0.0.1:5432/postgres").port).toBe("5432");
    expect(disposableUrl("postgres://postgres@localhost/postgres").hostname).toBe("localhost");
    expect(() => disposableUrl(undefined)).toThrow("loopback");
    expect(() => disposableUrl("postgresql://postgres@db.example.com/postgres")).toThrow("loopback");
    expect(() => disposableUrl("http://127.0.0.1/postgres")).toThrow("loopback");
  });
});

describe("parseBinaryReport", () => {
  const plan = planCensus(["allocation", "hold"], undefined);
  const entry = (group: string, extra: Record<string, unknown> = {}) => ({
    group,
    outcome: "completed",
    steps: 3,
    processed: 40,
    milliseconds: 900,
    longestStepMilliseconds: 400,
    ...extra,
  });
  const report = (groups: unknown[], target = "inventory", reference: unknown = [], history: unknown = []) =>
    JSON.stringify({ target, groups, reference, history });

  it("accepts the closed shape in plan order", () => {
    const parsed = parseBinaryReport(
      report(
        [entry("allocation", { checkpoints: [12, 40] }), entry("hold", { outcome: "failed", error: "unsettled" })],
        "inventory",
        [{ table: "inventory_reference", rows: 3 }],
        [{ streams: "inventory.channel-stock-allocation-", events: 40, later: 1 }],
      ),
      plan,
    );
    expect(parsed.groups.map((g) => [g.group, g.outcome, g.error])).toEqual([
      ["allocation", "completed", undefined],
      ["hold", "failed", "unsettled"],
    ]);
    expect(parsed.reference).toEqual([{ table: "inventory_reference", rows: 3 }]);
    expect(parsed.history).toEqual([{ streams: "inventory.channel-stock-allocation-", events: 40, later: 1 }]);
  });

  it("knows every word with which the binary names a failure", () => {
    const binary = readFileSync(new URL("../native/src/bin/native-group-census.rs", import.meta.url), "utf8");
    const words = [...binary.matchAll(/^\s+Error::\w+ => "([a-z-]+)",$/gmu)].map((match) => match[1]);
    expect(words).toEqual(expect.arrayContaining(["source", "overrun", "waiting"]));
    for (const error of words) {
      const failed = report([entry("allocation", { outcome: "failed", error }), entry("hold")]);
      expect(parseBinaryReport(failed, plan).groups[0]!.error).toBe(error);
    }
  });

  it("refuses a history entry other than a distinct stream prefix and its event counts", () => {
    const groups = [entry("allocation"), entry("hold")];
    expect(() => parseBinaryReport(JSON.stringify({ target: "inventory", groups, reference: [] }), plan)).toThrow(
      "unexpected report",
    );
    for (const bad of [
      [{ streams: "inventory.item-inv_1", events: 1, later: 0 }],
      [{ streams: "inventory.item", events: 1, later: 0 }],
      [{ streams: "inventory.item-", events: -1, later: 0 }],
      [{ streams: "inventory.item-", events: 1, later: -1 }],
      [{ streams: "inventory.item-", events: 1 }],
      [{ streams: "inventory.item-", events: 1, later: 0, stream: "x" }],
      [{ streams: "inventory.item-" }],
      [
        { streams: "inventory.item-", events: 1, later: 0 },
        { streams: "inventory.item-", events: 2, later: 0 },
      ],
      ["inventory.item-"],
    ])
      expect(() => parseBinaryReport(report(groups, "inventory", [], bad), plan)).toThrow("unexpected history entry");
  });

  it("refuses a reference entry other than a distinct plain table name and its row count", () => {
    const groups = [entry("allocation"), entry("hold")];
    expect(() => parseBinaryReport(JSON.stringify({ target: "inventory", groups }), plan)).toThrow("unexpected report");
    expect(() =>
      parseBinaryReport(JSON.stringify({ target: "inventory", groups, reference: [], history: [], extra: 1 }), plan),
    ).toThrow("unexpected report");
    for (const bad of [
      [{ table: "public.t", rows: 1 }],
      [{ table: "t", rows: -1 }],
      [{ table: "t", rows: 1, stream: "x" }],
      [{ table: "t" }],
      [
        { table: "t", rows: 1 },
        { table: "t", rows: 2 },
      ],
      ["t"],
    ])
      expect(() => parseBinaryReport(report(groups, "inventory", bad), plan)).toThrow("unexpected reference entry");
  });

  it("refuses another target, a skipped or reordered group, and unknown outcomes, errors or fields", () => {
    expect(() => parseBinaryReport(report([entry("allocation"), entry("hold")], "catalog"), plan)).toThrow(
      "unexpected report",
    );
    expect(() => parseBinaryReport(report([entry("allocation")]), plan)).toThrow("skipped a group");
    expect(() => parseBinaryReport(report([entry("hold"), entry("allocation")]), plan)).toThrow(
      "unexpected group entry",
    );
    expect(() => parseBinaryReport(report([entry("allocation", { outcome: "done" }), entry("hold")]), plan)).toThrow(
      "unexpected group entry",
    );
    const late = report([entry("allocation", { outcome: "time-limit" }), entry("hold")]);
    expect(parseBinaryReport(late, plan).groups[0]!.outcome).toBe("time-limit");
    expect(() =>
      parseBinaryReport(
        report([entry("allocation", { outcome: "failed", error: "postgres said x" }), entry("hold")]),
        plan,
      ),
    ).toThrow("unexpected group entry");
    expect(() => parseBinaryReport(report([entry("allocation", { outcome: "failed" }), entry("hold")]), plan)).toThrow(
      "unexpected group entry",
    );
    expect(() => parseBinaryReport(report([entry("allocation", { error: "stalled" }), entry("hold")]), plan)).toThrow(
      "unexpected group entry",
    );
    expect(() => parseBinaryReport(report([entry("allocation", { stream: "abc" }), entry("hold")]), plan)).toThrow(
      "unexpected group entry",
    );
    expect(() => parseBinaryReport(report([entry("allocation", { processed: -1 }), entry("hold")]), plan)).toThrow(
      "unexpected group entry",
    );
    for (const time of ["milliseconds", "longestStepMilliseconds"])
      for (const bad of [undefined, -1, 0.5, "1"])
        expect(() => parseBinaryReport(report([entry("allocation", { [time]: bad }), entry("hold")]), plan)).toThrow(
          "unexpected group entry",
        );
    expect(() => parseBinaryReport(report([entry("allocation", { checkpoints: ["1"] }), entry("hold")]), plan)).toThrow(
      "unexpected group entry",
    );
  });
});

describe("censusSeconds", () => {
  it("takes whole minutes that leave the last step its time, and nothing else", () => {
    expect(censusSeconds(undefined)).toBeUndefined();
    expect(censusSeconds("1")).toBe(60);
    expect(censusSeconds("70")).toBe(4200);
    for (const bad of ["", "0", "71", "100", "-5", "1.5", "5m", " 5", "1e1", "none"])
      expect(() => censusSeconds(bad)).toThrow("The minutes must be a whole number from 1 to 70.");
  });
});

describe("the census workflow", () => {
  // A recursive `pnpm --filter ... exec` reports any failing child as 1, so the
  // census's review status (2) would end the job as a failure without a summary.
  it("runs the census in the worker's directory so its exit status survives", () => {
    const workflow = readFileSync(
      new URL("../../../.github/workflows/native-group-census.yml", import.meta.url),
      "utf8",
    );
    const calls = workflow.split("\n").filter((line) => line.includes("src/native-group-census.ts"));
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call).toContain("pnpm --silent --dir deployables/platform-worker exec tsx src/native-group-census.ts");
      expect(call).not.toContain("--filter");
    }
    // Every choice of minutes is one the census takes, and only the census itself gets it: a plan reads nothing.
    const choices = workflow
      .split("      minutes:\n")[1]!
      .split("      confirm:\n")[0]!
      .matchAll(/- "([^"]+)"/gu);
    const minutes = [...choices].map((choice) => choice[1]!);
    expect(minutes).toEqual(["5", "10", "20", "40"]);
    for (const choice of minutes) expect(censusSeconds(choice)).toBe(Number(choice) * 60);
    expect(workflow.split('args+=(--minutes "$CENSUS_MINUTES")')).toHaveLength(2);
    expect(workflow).toContain('elif [ "$status" -eq 2 ]; then\n            echo "result=review" >> "$GITHUB_OUTPUT"');
  });
});

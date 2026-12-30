import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";

const root = fileURLToPath(new URL(".", import.meta.url));
const RULES = "stack/grafana/provisioning/alerting/platform-worker-missing-alerts.yml";
const METRIC = "chase_sets_projection_status_observed_timestamp_seconds";
const ENVIRONMENTS = ["production", "staging"] as const;
type Environment = (typeof ENVIRONMENTS)[number];

type Rule = {
  uid: string;
  condition: string;
  for: string;
  noDataState: string;
  execErrState: string;
  labels: Record<string, string>;
  data: Array<{
    refId: string;
    datasourceUid: string;
    model: {
      expr?: string;
      expression?: string;
      instant?: boolean;
      reducer?: string;
      type?: string;
      conditions?: Array<{ evaluator: { type: string; params: number[] } }>;
    };
  }>;
};

const group = (parse(readFileSync(join(root, RULES), "utf8")) as { groups: Array<{ interval: string; rules: Rule[] }> })
  .groups[0]!;
const uid = (environment: Environment) => `projection-worker-missing-${environment}`;
const model = (rule: Rule, refId: string) => rule.data.find((query) => query.refId === refId)!.model;

/** What one worker's gauge reads at a minute: the epoch second of its last pass, or null when no series is stored. */
type Reports = (minute: number) => number | null;
const reporting: Reports = (minute) => minute * 60;
/** No passes from `from` until `to`. The collector keeps a stopped worker's last value for five minutes. */
const stopped =
  (from: number, to = Number.POSITIVE_INFINITY): Reports =>
  (minute) =>
    minute < from || minute >= to ? minute * 60 : minute < from + 5 ? (from - 1) * 60 : null;

type Case = {
  name: string;
  minutes: number;
  reports: Record<string, Reports>;
  /** Minutes to check, and the environments whose alert fires then. */
  firing: Record<number, Environment[]>;
};

const cases: Case[] = [
  {
    name: "both environments report",
    minutes: 120,
    reports: { production: reporting, staging: reporting },
    firing: { 0: [], 5: [], 60: [], 120: [] },
  },
  {
    // The last pass is at minute 29, so its age passes 20 minutes at 50 and the alert fires at 52.
    name: "staging goes missing while production reports, then recovers",
    minutes: 220,
    reports: { production: reporting, staging: stopped(30, 210) },
    firing: { 49: [], 51: [], 52: ["staging"], 88: ["staging"], 120: ["staging"], 209: ["staging"], 210: [], 220: [] },
  },
  {
    name: "production goes missing while staging reports, then recovers",
    minutes: 220,
    reports: { production: stopped(30, 210), staging: reporting },
    firing: { 49: [], 51: [], 52: ["production"], 120: ["production"], 209: ["production"], 210: [] },
  },
  {
    name: "both go missing",
    minutes: 60,
    reports: { production: stopped(30), staging: stopped(30) },
    firing: { 51: [], 52: ["production", "staging"], 60: ["production", "staging"] },
  },
  {
    // A seed or a release may stop the workers for up to 15 minutes; 18 leaves time to start again.
    name: "planned stops",
    minutes: 100,
    reports: { production: stopped(60, 78), staging: stopped(30, 48) },
    firing: Object.fromEntries([31, 40, 47, 48, 50, 61, 70, 77, 78, 80, 100].map((minute) => [minute, []])),
  },
  {
    name: "a live staging process whose passes stopped",
    minutes: 60,
    reports: { production: reporting, staging: (minute) => Math.min(minute, 29) * 60 },
    firing: { 51: [], 52: ["staging"], 60: ["staging"] },
  },
  {
    name: "only a preview reports next to production",
    minutes: 10,
    reports: { production: reporting, preview: reporting },
    firing: { 1: [], 2: ["staging"], 10: ["staging"] },
  },
];

function promtool(directory: string): string {
  // Match the retained stack's Prometheus engine, without a server, credentials or network access.
  return execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--network",
      "none",
      "--user",
      `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
      "--entrypoint",
      "/bin/promtool",
      "--volume",
      `${directory}:/proof:ro`,
      "--workdir",
      "/proof",
      "prom/prometheus:v2.55.1",
      "test",
      "rules",
      "tests.yml",
    ],
    { encoding: "utf8" },
  );
}

describe("missing worker alerts", () => {
  it("gives each environment its own rule, which treats missing data as missing workers", () => {
    expect(group.rules.map((rule) => rule.uid)).toEqual(ENVIRONMENTS.map(uid));
    for (const [index, environment] of ENVIRONMENTS.entries()) {
      const rule = group.rules[index]!;
      expect(rule.labels.environment).toBe(environment);
      expect(rule.data.find((query) => query.refId === "A")!.datasourceUid).toBe("Prometheus");
      expect(model(rule, "A").instant).toBe(true);
      expect(model(rule, "A").expr).toContain(`${METRIC}{environment="${environment}"}`);
      expect(model(rule, "B")).toMatchObject({ type: "reduce", expression: "A", reducer: "last" });
      expect(model(rule, "C")).toMatchObject({
        type: "threshold",
        expression: "B",
        conditions: [{ evaluator: { type: "gt" } }],
      });
      expect(rule).toMatchObject({ condition: "C", noDataState: "Alerting", execErrState: "Alerting" });
    }
  });

  it("fires only for the environment whose workers are missing, and not during planned stops", () => {
    const scratch = join(root, "..", "..", ".tmp");
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, "worker-missing-alert-"));
    try {
      const rules = group.rules.map((rule) => ({
        alert: rule.uid,
        expr: `(${model(rule, "A").expr}) > ${model(rule, "C").conditions![0]!.evaluator.params[0]}`,
        for: rule.for,
        labels: rule.labels,
      }));
      writeFileSync(
        join(directory, "rules.yml"),
        stringify({ groups: [{ name: "missing-worker", interval: group.interval, rules }] }),
      );
      writeFileSync(
        join(directory, "tests.yml"),
        stringify({
          rule_files: ["rules.yml"],
          evaluation_interval: group.interval,
          tests: cases.map(({ name, minutes, reports, firing }) => ({
            name,
            interval: "1m",
            input_series: Object.entries(reports).map(([environment, value]) => ({
              series: `${METRIC}{environment="${environment}",target_context="synthetic",projection="synthetic"}`,
              values: Array.from({ length: minutes + 1 }, (_, minute) => value(minute) ?? "_").join(" "),
            })),
            alert_rule_test: Object.entries(firing).flatMap(([minute, environments]) =>
              ENVIRONMENTS.map((environment) => ({
                eval_time: `${minute}m`,
                alertname: uid(environment),
                exp_alerts: environments.includes(environment)
                  ? [{ exp_labels: group.rules[ENVIRONMENTS.indexOf(environment)]!.labels }]
                  : [],
              })),
            ),
          })),
        }),
      );
      expect(promtool(directory)).toContain("SUCCESS");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

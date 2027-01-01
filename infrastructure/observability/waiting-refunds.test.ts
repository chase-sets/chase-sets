import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
  DataPointType,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { trackWaitingRefunds } from "./index";

const root = fileURLToPath(new URL(".", import.meta.url));
const METRIC = "chase_sets_payments_refund_waiting_seconds";
type Stage = "reserved" | "asked" | "unread";

describe("the age of waiting refunds", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    metrics.disable();
  });

  it("rises between two readings, falls with the next, and says how old the last one is", async () => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const provider = new MeterProvider({
      readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
    });
    metrics.setGlobalMeterProvider(provider);
    const report = trackWaitingRefunds();
    const published = async (at: number) => {
      vi.setSystemTime(at * 1_000);
      exporter.reset();
      await provider.forceFlush();
      const points = exporter
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics)
        .flatMap((scope) => scope.metrics)
        .filter((metric) => metric.descriptor.name === METRIC)
        .flatMap((metric) => (metric.dataPointType === DataPointType.GAUGE ? metric.dataPoints : []));
      for (const point of points) expect(point.attributes.environment).toBe("production");
      return Object.fromEntries(points.map((point) => [point.attributes.stage as Stage, point.value]));
    };
    try {
      expect(await published(1_060)).toEqual({ reserved: 0, asked: 0, unread: 60 });
      report({ reservedSeconds: 300, askedSeconds: 0 });
      expect(await published(1_060)).toEqual({ reserved: 300, asked: 0, unread: 0 });
      expect(await published(1_160)).toEqual({ reserved: 400, asked: 0, unread: 100 });
      report({ reservedSeconds: 0, askedSeconds: 400 });
      expect(await published(1_170)).toEqual({ reserved: 0, asked: 410, unread: 10 });
    } finally {
      await provider.shutdown();
    }
  });
});

type Rule = {
  uid: string;
  for: string;
  noDataState: string;
  labels: Record<string, string>;
  data: Array<{
    refId: string;
    model: { expr?: string; conditions?: Array<{ evaluator: { type: string; params: number[] } }> };
  }>;
};

describe("the alerts on waiting refunds", () => {
  const source = readFileSync(join(root, "stack/grafana/provisioning/alerting/payments-alerts.yml"), "utf8");
  const group = (parse(source) as { groups: Array<{ interval: string; rules: Rule[] }> }).groups[0]!;
  const model = (rule: Rule, refId: string) => rule.data.find((query) => query.refId === refId)!.model;
  const [unsent, unsentInStaging, unread, unreadInStaging] = [
    "payments-refund-not-sent",
    "payments-refund-not-sent-staging",
    "payments-refund-waiting-unread",
    "payments-refund-waiting-unread-staging",
  ];

  /** Each series' age in minutes, minute by minute, and the alert that fires for it in which minutes.
   * Without an age it sends nothing. */
  const series: ReadonlyArray<
    Readonly<{ environment: string; stage: Stage; age: (minute: number) => number | null; fires?: [string, number[]] }>
  > = [
    // Reserved at minute 0, so past 15 minutes at 16, and five minutes later at 21. Sent at 30.
    {
      environment: "production",
      stage: "reserved",
      age: (minute) => (minute < 30 ? minute : 0),
      fires: [unsent!, [21, 29]],
    },
    { environment: "production", stage: "asked", age: (minute) => minute },
    // Last seen at minute 10, so missing for over 15 minutes at 26.
    { environment: "production", stage: "unread", age: (minute) => (minute > 10 ? null : 1), fires: [unread!, [40]] },
    // Resumed at minute 18, when the pass that sent it had not come.
    {
      environment: "staging",
      stage: "reserved",
      age: (minute) => (minute < 18 ? minute : minute - 18),
      fires: [unsentInStaging!, [40]],
    },
    { environment: "staging", stage: "unread", age: (minute) => minute, fires: [unreadInStaging!, [21, 29, 30, 40]] },
    { environment: "preview", stage: "reserved", age: (minute) => minute },
  ];

  it("fire five minutes after the fifteenth, each for its own stage, and when nothing arrives", () => {
    expect(group.rules.map(({ uid, labels }) => [uid, labels.severity])).toEqual([
      [unsent, "critical"],
      [unsentInStaging, "warning"],
      [unread, "warning"],
      [unreadInStaging, "warning"],
    ]);
    const rules = group.rules.map((rule) => {
      expect(rule.noDataState).toBe(rule.uid.startsWith(unsent!) ? "OK" : "Alerting");
      const threshold = model(rule, "C").conditions![0]!.evaluator;
      expect(threshold.type).toBe("gt");
      const expr = `(${model(rule, "A").expr}) > ${threshold.params[0]}`;
      return { alert: rule.uid, expr, for: rule.for, labels: rule.labels };
    });
    const scratch = join(root, "..", "..", ".tmp");
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, "refund-alert-"));
    try {
      writeFileSync(
        join(directory, "rules.yml"),
        stringify({ groups: [{ name: "payments", interval: group.interval, rules }] }),
      );
      writeFileSync(
        join(directory, "tests.yml"),
        stringify({
          rule_files: ["rules.yml"],
          evaluation_interval: group.interval,
          tests: [
            {
              interval: "1m",
              input_series: series.map(({ environment, stage, age }) => ({
                series: `${METRIC}{environment="${environment}",stage="${stage}",instance="worker"}`,
                values: Array.from({ length: 41 }, (_, minute) => {
                  const minutes = age(minute);
                  return minutes === null ? "_" : minutes * 60;
                }).join(" "),
              })),
              alert_rule_test: [15, 20, 21, 29, 30, 40].flatMap((minute) =>
                group.rules.map((rule) => ({
                  eval_time: `${minute}m`,
                  alertname: rule.uid,
                  exp_alerts: series
                    .filter(({ fires }) => fires?.[0] === rule.uid && fires[1].includes(minute))
                    .map(({ environment, stage }) => ({
                      exp_labels: { ...rule.labels, environment, ...(rule.labels.environment ? {} : { stage }) },
                    })),
                })),
              ),
            },
            // Nothing arrives at all: the two rules on that metric say so, and the other two stay silent.
            {
              interval: "1m",
              input_series: [],
              alert_rule_test: [4, 5].flatMap((minute) =>
                group.rules.map((rule) => ({
                  eval_time: `${minute}m`,
                  alertname: rule.uid,
                  exp_alerts: minute === 5 && !rule.uid.startsWith(unsent!) ? [{ exp_labels: rule.labels }] : [],
                })),
              ),
            },
          ],
        }),
      );
      // The retained stack's Prometheus engine, without a server, credentials or network access.
      const user = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`;
      const container = ["run", "--rm", "--network", "none", "--user", user, "--entrypoint", "/bin/promtool"];
      const proof = ["--volume", `${directory}:/proof:ro`, "--workdir", "/proof", "prom/prometheus:v2.55.1"];
      const output = execFileSync("docker", [...container, ...proof, "test", "rules", "tests.yml"], {
        encoding: "utf8",
      });
      expect(output).toContain("SUCCESS");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

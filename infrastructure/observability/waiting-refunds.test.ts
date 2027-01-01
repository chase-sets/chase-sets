import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import { metrics } from "@opentelemetry/api";
import {
  AggregationTemporality,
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
        .flatMap((metric) => metric.dataPoints);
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

describe("the alert on a refund that was never sent", () => {
  const source = readFileSync(join(root, "stack/grafana/provisioning/alerting/payments-alerts.yml"), "utf8");
  const group = (parse(source) as { groups: Array<{ interval: string; rules: Rule[] }> }).groups[0]!;
  const rule = group.rules[0]!;
  const model = (refId: string) => rule.data.find((query) => query.refId === refId)!.model;

  /** Each series' age in minutes, minute by minute, and the minutes in which the alert fires for it. */
  const series: ReadonlyArray<
    Readonly<{ environment: string; stage: Stage; age: (minute: number) => number; fires: readonly number[] }>
  > = [
    // Reserved at minute 0, so past 15 minutes at 16, and five minutes later at 21. Sent at 30.
    { environment: "production", stage: "reserved", age: (minute) => (minute < 30 ? minute : 0), fires: [21, 29] },
    { environment: "production", stage: "asked", age: (minute) => minute, fires: [] },
    { environment: "production", stage: "unread", age: () => 1, fires: [] },
    { environment: "staging", stage: "reserved", age: (minute) => minute % 15, fires: [] },
    { environment: "staging", stage: "unread", age: (minute) => minute, fires: [21, 29, 30, 40] },
    { environment: "preview", stage: "reserved", age: (minute) => minute, fires: [] },
  ];

  it("fires five minutes after the fifteenth, also when nothing is read, and not once Stripe was asked", () => {
    expect(rule.noDataState).toBe("OK");
    const threshold = model("C").conditions![0]!.evaluator;
    expect(threshold.type).toBe("gt");
    const scratch = join(root, "..", "..", ".tmp");
    mkdirSync(scratch, { recursive: true });
    const directory = mkdtempSync(join(scratch, "refund-alert-"));
    try {
      const expr = `(${model("A").expr}) > ${threshold.params[0]}`;
      const rules = [{ alert: rule.uid, expr, for: rule.for, labels: rule.labels }];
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
                values: Array.from({ length: 41 }, (_, minute) => age(minute) * 60).join(" "),
              })),
              alert_rule_test: [15, 20, 21, 29, 30, 40].map((minute) => ({
                eval_time: `${minute}m`,
                alertname: rule.uid,
                exp_alerts: series
                  .filter(({ fires }) => fires.includes(minute))
                  .map(({ environment, stage }) => ({ exp_labels: { ...rule.labels, environment, stage } })),
              })),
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

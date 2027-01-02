import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
import {
  ProjectionDispatchRecoveryRequiredError,
  ProjectionRebuildBlockedError,
  startProjectionDispatchPump,
} from "../platform-runtime/worker";
import {
  recordMcpAuditRecord,
  recordProjectionStatus,
  trackLateJobs,
  trackProjectionPasses,
  trackScheduleWait,
} from "./index";

const root = fileURLToPath(new URL(".", import.meta.url));

function readStackFile(path: string) {
  return readFileSync(join(root, "stack", path), "utf8");
}

function readObservabilityFile(path: string) {
  return readFileSync(join(root, path), "utf8");
}

function readRepoFile(path: string) {
  return readFileSync(join(root, "..", "..", path), "utf8");
}

function extractCheckoutEventNames(contractSource: string) {
  return [...contractSource.matchAll(/eventName: "(checkout\.[^"]+)"/g)].map((match) => match[1]);
}

type DurableAlertRule = {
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
      instant?: boolean;
      expression?: string;
      type?: string;
      reducer?: string;
      conditions?: Array<{ evaluator: { type: string; params: number[] } }>;
    };
  }>;
};

function durableAlertWiring(ruleSource: string, contactSource: string) {
  const provisioning = parse(ruleSource) as { groups: Array<{ interval: string; rules: DurableAlertRule[] }> };
  const matches = provisioning.groups.flatMap((group) =>
    group.rules
      .filter((rule) => rule.uid === "projection-durable-stream-attention")
      .map((rule) => ({ rule, interval: group.interval })),
  );
  expect(matches).toHaveLength(1);
  const { rule, interval } = matches[0]!;
  const query = rule.data.find((item) => item.refId === "A")!;
  expect(query.datasourceUid).toBe("Prometheus");
  expect(query.model.instant).toBe(true);
  expect(rule.condition).toBe("C");
  expect(rule.data.find((item) => item.refId === "B")?.model).toMatchObject({
    type: "reduce",
    expression: "A",
    reducer: "last",
  });
  const threshold = rule.data.find((item) => item.refId === "C")!.model;
  expect(threshold).toMatchObject({
    type: "threshold",
    expression: "B",
    conditions: [{ evaluator: { type: "gt", params: [0] } }],
  });
  expect(rule.for).toBe("2m");
  expect(interval).toBe("1m");
  expect(rule.noDataState).toBe("Alerting");
  expect(rule.execErrState).toBe("Alerting");
  const contact = parse(contactSource.replace("${alert_emails}", "synthetic-operator@example.invalid")) as {
    contactPoints: Array<{ orgId: number; name: string; receivers: Array<{ uid: string; type: string }> }>;
    policies: Array<{ orgId: number; receiver: string; group_by: string[] }>;
  };
  expect(contact.policies).toHaveLength(1);
  expect(contact.policies[0]).toMatchObject({ orgId: 1, receiver: "chase-sets-platform-alert-email" });
  expect(contact.policies[0]!.group_by).toContain("environment");
  expect(
    contact.contactPoints.filter(
      (point) => point.orgId === contact.policies[0]!.orgId && point.name === contact.policies[0]!.receiver,
    ),
  ).toEqual([
    expect.objectContaining({
      receivers: [expect.objectContaining({ uid: "chase-sets-platform-alert-email", type: "email" })],
    }),
  ]);
  return { rule, interval, expression: `${query.model.expr} > ${threshold.conditions![0]!.evaluator.params[0]}` };
}

function addExportedSamples(
  series: Map<string, (number | string)[]>,
  exporter: InMemoryMetricExporter,
  minute: number,
  resource: Readonly<Record<string, string>> = {},
) {
  const exported = exporter
    .getMetrics()
    .at(-1)!
    .scopeMetrics.flatMap((scope) => scope.metrics);
  for (const metric of exported) {
    for (const point of metric.dataPoints) {
      const labels = Object.entries({ ...point.attributes, ...resource })
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
        .join(",");
      const key = `${metric.descriptor.name}{${labels}}`;
      const values = series.get(key) ?? Array.from({ length: minute }, () => "_");
      values.push(point.value as number);
      series.set(key, values);
    }
  }
}

/** Matches the retained stack's Prometheus engine, without a server, credentials or network access. */
function testRuleWithPrometheus(
  checked: Readonly<{ rule: DurableAlertRule; interval: string; expression: string }>,
  series: ReadonlyMap<string, readonly (number | string)[]>,
  checks: Readonly<Record<string, unknown>>,
) {
  const { rule, interval, expression } = checked;
  const scratchRoot = join(root, "..", "..", ".tmp");
  mkdirSync(scratchRoot, { recursive: true });
  const proof = mkdtempSync(join(scratchRoot, "projection-alert-"));
  writeFileSync(
    join(proof, "rules.yml"),
    stringify({
      groups: [
        {
          name: "synthetic-alert-proof",
          interval,
          rules: [{ alert: rule.uid, expr: expression, for: rule.for, labels: rule.labels }],
        },
      ],
    }),
  );
  writeFileSync(
    join(proof, "tests.yml"),
    stringify({
      rule_files: ["rules.yml"],
      evaluation_interval: interval,
      tests: [
        {
          name: "synthetic-publication-to-checked-in-rule",
          interval,
          input_series: [...series].map(([name, values]) => ({ series: name, values: values.join(" ") })),
          ...checks,
        },
      ],
    }),
  );
  const output = execFileSync(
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
      `${proof}:/proof:ro`,
      "--workdir",
      "/proof",
      "prom/prometheus:v2.55.1",
      "test",
      "rules",
      "tests.yml",
    ],
    { encoding: "utf8" },
  );
  writeFileSync(join(proof, "promtool.log"), output);
  return output;
}

describe("durable projection stream alert proof", () => {
  const ruleSource = () => readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml");
  const contactSource = () =>
    readRepoFile("infrastructure/digitalocean/observability/templates/contact-points.yml.tftpl");

  it("requires the deployed rule and existing environment-separated receiver mapping", () => {
    durableAlertWiring(ruleSource(), contactSource());
    expect(() =>
      durableAlertWiring(
        ruleSource().replace("uid: projection-durable-stream-attention", "uid: synthetic-removed-rule"),
        contactSource(),
      ),
    ).toThrow();
    expect(() =>
      durableAlertWiring(
        ruleSource(),
        contactSource().replace("receiver: chase-sets-platform-alert-email", "receiver: synthetic-unmapped-receiver"),
      ),
    ).toThrow();
    for (const collector of [
      readStackFile("collector-config.yml"),
      readRepoFile("infrastructure/digitalocean/observability/templates/collector-config.yml.tftpl"),
    ]) {
      const config = parse(collector);
      expect(config.exporters.prometheus.resource_to_telemetry_conversion.enabled).toBe(true);
      expect(config.service.pipelines.metrics.exporters).toContain("prometheus");
    }
    const locals = readRepoFile("infrastructure/digitalocean/observability/locals.tf");
    expect(locals).toContain("stack_file_exclusions = toset([])");
    expect(locals).toContain("generated_alerting_files = var.grafana_smtp_enabled ?");
    expect(locals).toContain("merge(local.stack_files, local.generated_stack_files, local.generated_alerting_files)");
    const callers = readRepoFile("deployables/platform-worker/src/main.ts");
    expect(callers).toContain("createWorkerObserver(logger, workerKind, undefined, recordProjectionStatus)");
    expect(callers).toContain("createWorkerObserver(logger, workerKind, group.name, recordProjectionStatus)");
    expect(callers).toContain("onStatus: recordProjectionStatus");
  });

  it("evaluates real published samples with Prometheus against the checked-in expression and window", async () => {
    const { rule, interval, expression } = durableAlertWiring(ruleSource(), contactSource());
    const cases = [
      { name: "healthy-zero", blocked: 0, poison: 0, firing: false },
      { name: "blocked-only-flat-no-read-traffic", blocked: 1, poison: 0, firing: true },
      { name: "active-poison-only", blocked: 0, poison: 1, firing: true },
      { name: "transient-error-without-durable-attention", blocked: 0, poison: 0, firing: false },
      { name: "recovery", blocked: 1, poison: 1, firing: true, recover: true },
      { name: "stale-observation", blocked: 1, poison: 0, firing: false, stale: true },
      { name: "missing-publication", blocked: 1, poison: 0, firing: false, missing: true },
      { name: "staging-is-not-production", blocked: 1, poison: 0, firing: true, environment: "staging" },
      { name: "local-is-not-production", blocked: 1, poison: 0, firing: false, environment: "local" },
    ];
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const provider = new MeterProvider({
      readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
    });
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    const now = vi.spyOn(Date, "now");
    const series = new Map<string, (number | string)[]>();
    try {
      for (let minute = 0; minute <= 8; minute += 1) {
        now.mockReturnValue(minute * 60_000);
        for (const control of cases) {
          if (control.missing || (control.stale && minute > 0)) continue;
          vi.stubEnv("DEPLOYMENT_ENVIRONMENT", control.environment ?? "production");
          const recovered = control.recover && minute >= 4;
          recordProjectionStatus({
            targetContextName: "synthetic-context",
            projectionName: control.name,
            blockedStreamCount: recovered ? 0 : control.blocked,
            poisonEventCount: recovered ? 0 : control.poison,
          });
        }
        await provider.forceFlush();
        addExportedSamples(series, exporter, minute);
      }
    } finally {
      now.mockRestore();
      vi.unstubAllEnvs();
      await provider.shutdown();
      metrics.disable();
    }
    const expected = (minute: number) =>
      cases
        .filter((control) => control.firing && !(control.recover && minute >= 4))
        .map((control) => ({
          exp_labels: {
            ...rule.labels,
            environment: control.environment ?? "production",
            target_context: "synthetic-context",
            projection: control.name,
          },
          exp_annotations: {},
        }));
    const output = testRuleWithPrometheus({ rule, interval, expression }, series, {
      alert_rule_test: [0, 1, 2, 3, 4, 5, 8].map((minute) => ({
        eval_time: `${minute}m`,
        alertname: rule.uid,
        exp_alerts: minute < 2 ? [] : expected(minute),
      })),
      promql_expr_test: [3, 8].flatMap((minute) =>
        ["stale-observation", "missing-publication", "healthy-zero"].map((name) => ({
          expr: `(${rule.data.find((item) => item.refId === "A")!.model.expr}) and on (projection) {projection="${name}"}`,
          eval_time: `${minute}m`,
          exp_samples:
            name === "healthy-zero"
              ? [
                  {
                    labels: '{environment="production",projection="healthy-zero",target_context="synthetic-context"}',
                    value: 0,
                  },
                ]
              : [],
        })),
      ),
    });
    expect(output).toContain("SUCCESS");
  });

  it("fires for a natively hosted group with a blocked stream, through the real pump", async () => {
    const { rule, interval, expression } = durableAlertWiring(ruleSource(), contactSource());
    type Pump = Parameters<typeof startProjectionDispatchPump>[0];
    type Status = ConstructorParameters<typeof ProjectionRebuildBlockedError>[0];
    const minute = () => Date.now() / 60_000;
    const untilRetried = () => (minute() < 5.5 ? 1 : 0);
    // The blocked streams each read finds, how long a pass takes, and the minutes in which the alert must fire.
    const cases: Record<
      string,
      Readonly<{ fires?: readonly [number, number]; blocked: () => number; passMs?: () => number; held?: boolean }>
    > = {
      healthy: { blocked: () => 0 },
      "blocked-and-idle": { fires: [2, 12], blocked: () => 1 },
      "blocked-with-long-passes": { fires: [5, 12], blocked: () => 1, passMs: () => 150_000 },
      "retried-by-an-operator": { fires: [2, 5], blocked: untilRetried },
      "rebuild-held-open": { fires: [2, 12], blocked: () => 1, held: true },
      "rebuild-held-open-then-retried": { fires: [2, 5], blocked: untilRetried, held: true },
      // Counts nobody has read again for five minutes are not repeated.
      "no-longer-read": { fires: [2, 6], blocked: () => 1, passMs: () => (minute() === 0 ? 0 : 3_600_000) },
    };
    vi.useFakeTimers({ now: 0 });
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production");
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const provider = new MeterProvider({
      readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
    });
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    const series = new Map<string, (number | string)[]>();
    const pumps = Object.entries(cases).map(([projectionName, control]) => {
      const status = () =>
        ({
          targetContextName: "native",
          projectionName,
          blockedStreamCount: control.blocked(),
          poisonEventCount: 0,
          subscriptions: [],
        }) as unknown as Status;
      const dispatch = {
        group: { subscriptionRunners: [] },
        pass: async ({ signal }: { signal: AbortSignal }) => {
          const ms = control.passMs?.() ?? 0;
          if (ms > 0)
            await new Promise<void>((resolve) => {
              setTimeout(resolve, ms);
              signal.addEventListener("abort", () => resolve());
            });
          if (control.held && control.blocked() > 0) throw new ProjectionDispatchRecoveryRequiredError();
          const read = { snapshot: status() };
          return { kind: "satisfied", before: read, after: read, processed: 0 };
        },
        stop: async () => true,
      } as unknown as Pump["dispatch"];
      return startProjectionDispatchPump({
        dispatch,
        workSignalStore: {} as Pump["workSignalStore"],
        pollIntervalMs: 1_000,
        onFailure: () => {},
        recover: async () => {
          throw new ProjectionRebuildBlockedError(status());
        },
        onStatus: recordProjectionStatus,
        now: () => Date.now(),
      });
    });
    try {
      for (let at = 0; at <= 12; at += 1) {
        await vi.advanceTimersByTimeAsync(at === 0 ? 0 : 60_000);
        // The exporter answers from a timer.
        await Promise.all([provider.forceFlush(), vi.advanceTimersByTimeAsync(1)]);
        addExportedSamples(series, exporter, at);
      }
    } finally {
      for (const pump of pumps) await pump.stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await provider.shutdown();
      metrics.disable();
    }
    const output = testRuleWithPrometheus({ rule, interval, expression }, series, {
      alert_rule_test: Array.from({ length: 13 }, (_, at) => ({
        eval_time: `${at}m`,
        alertname: rule.uid,
        exp_alerts: Object.entries(cases)
          .filter(([, { fires }]) => fires && at >= fires[0] && at <= fires[1])
          .map(([projection]) => ({
            exp_labels: { ...rule.labels, environment: "production", target_context: "native", projection },
            exp_annotations: {},
          })),
      })),
    });
    expect(output).toContain("SUCCESS");
  });
});

// Both read one value that each worker tells in milliseconds and that rises while it tells nothing.
describe.each([
  ["projection-schedule-stalled", trackScheduleWait],
  ["worker-job-late", trackLateJobs],
] as const)("%s alert proof", (uid, track) => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    metrics.disable();
  });

  // What each worker tells in a minute: for how many minutes a group has waited or a job has been late, or nothing.
  // `null`: there is no such worker then.
  type Worker = (minute: number) => number | "silent" | null;
  const scenarios: Record<string, Readonly<{ workers: readonly Worker[]; fires?: readonly [number, number] }>> = {
    "nothing waits": { workers: [() => 0] },
    "one waits until minute 20": { workers: [(minute) => (minute < 20 ? minute : 0)], fires: [14, 19] },
    // Last heard of at minute 5, so silent for over ten minutes at minute 16.
    "a worker that tells nothing more": { workers: [(minute) => (minute <= 5 ? 0 : "silent")], fires: [19, 40] },
    "one of two workers goes on": { workers: [() => "silent", () => 0] },
    "neither of two workers goes on": { workers: [(minute) => minute, (minute) => minute], fires: [14, 40] },
    "a worker replaced after nine minutes": {
      workers: [(minute) => (minute < 9 ? minute : null), (minute) => (minute < 9 ? null : 0)],
    },
  };

  it.each(Object.entries(scenarios))("%s", async (_, { workers, fires }) => {
    const { groups } = parse(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")) as {
      groups: Array<{ interval: string; rules: DurableAlertRule[] }>;
    };
    const group = groups.find(({ rules }) => rules.some((rule) => rule.uid === uid))!;
    const rule = group.rules.find((rule) => rule.uid === uid)!;
    const threshold = rule.data.find((item) => item.refId === "C")!.model.conditions![0]!.evaluator;
    expect(threshold.type).toBe("gt");
    // Where no worker publishes it, other alerts tell of that.
    expect(rule.noDataState).toBe("OK");
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production");
    const now = vi.spyOn(Date, "now");
    const series = new Map<string, (number | string)[]>();
    for (const [index, told] of workers.entries()) {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const provider = new MeterProvider({
        readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
      });
      metrics.disable();
      metrics.setGlobalMeterProvider(provider);
      let report: ReturnType<typeof track> | undefined;
      for (let minute = 0; minute <= 40; minute += 1) {
        now.mockReturnValue(minute * 60_000);
        const waited = told(minute);
        if (waited === null) {
          if (report) for (const [name, values] of series) if (name.includes(`"worker-${index}"`)) values.push("stale");
          continue;
        }
        report ??= track();
        if (waited !== "silent") report(waited * 60_000);
        await provider.forceFlush();
        addExportedSamples(series, exporter, minute, { k8s_pod_name: `worker-${index}` });
      }
      await provider.shutdown();
    }
    const expression = `(${rule.data.find((item) => item.refId === "A")!.model.expr}) > ${threshold.params[0]}`;
    const output = testRuleWithPrometheus({ rule, interval: group.interval, expression }, series, {
      alert_rule_test: Array.from({ length: 41 }, (_, minute) => ({
        eval_time: `${minute}m`,
        alertname: rule.uid,
        exp_alerts:
          fires && minute >= fires[0] && minute <= fires[1]
            ? [{ exp_labels: { ...rule.labels, environment: "production" }, exp_annotations: {} }]
            : [],
      })),
    });
    expect(output).toContain("SUCCESS");
  });
});

describe("agent tool failure alert proof", () => {
  afterEach(() => {
    metrics.disable();
  });

  // The minutes in which a call of each tool ends so, in one API process.
  type Calls = Readonly<{ tool: string; reason: string | null; at: readonly number[]; environment?: string }>;
  const scenarios: Record<string, Readonly<{ calls: readonly Calls[]; fires: Record<string, [number, number][]> }>> = {
    "calls that work and calls that are refused": {
      calls: [
        { tool: "checkout.get-cart", reason: null, at: [3, 4] },
        { tool: "checkout.get-cart", reason: "Missing required permission: orders.view.", at: [5] },
        { tool: "checkout.add-cart-line", reason: "owner-command-failed", at: [6] },
      ],
      fires: {},
    },
    "the first failure of a tool": {
      calls: [{ tool: "checkout.get-cart", reason: "internal-error", at: [5] }],
      fires: { "checkout.get-cart": [[5, 14]] },
    },
    "a tool that fails again after an hour": {
      calls: [{ tool: "checkout.get-cart", reason: "internal-error", at: [0, 60] }],
      fires: {
        "checkout.get-cart": [
          [0, 9],
          [60, 69],
        ],
      },
    },
    "calls that cannot be counted or let in": {
      calls: [
        { tool: "checkout.get-cart", reason: "MCP tool call limiter is unavailable.", at: [5] },
        { tool: "identity.list-users", reason: "operator-authority-authority-unavailable", at: [20] },
      ],
      fires: { "checkout.get-cart": [[5, 14]], "identity.list-users": [[20, 29]] },
    },
    "a failure in a preview": {
      calls: [{ tool: "checkout.get-cart", reason: "internal-error", at: [5], environment: "preview" }],
      fires: {},
    },
  };

  it.each(Object.entries(scenarios))("%s", async (_, { calls, fires }) => {
    const { groups } = parse(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")) as {
      groups: Array<{ interval: string; rules: DurableAlertRule[] }>;
    };
    const uid = "platform-api-agent-tool-failures";
    const group = groups.find(({ rules }) => rules.some((rule) => rule.uid === uid))!;
    const rule = group.rules.find((rule) => rule.uid === uid)!;
    const threshold = rule.data.find((item) => item.refId === "C")!.model.conditions![0]!.evaluator;
    expect(threshold.type).toBe("gt");
    expect(rule.noDataState).toBe("OK");
    const series = new Map<string, (number | string)[]>();
    for (const { tool, reason, at, environment = "production" } of calls) {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const provider = new MeterProvider({
        readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
      });
      metrics.disable();
      metrics.setGlobalMeterProvider(provider);
      for (let minute = 0; minute <= 75; minute += 1) {
        if (at.includes(minute))
          recordMcpAuditRecord({
            outcome: reason ? "failed" : "allowed",
            method: "tools/call",
            toolName: tool,
            reason,
          });
        await provider.forceFlush();
        if (minute >= at[0]!)
          addExportedSamples(series, exporter, minute, {
            deployment_environment: environment,
            pod: `${tool} ${reason}`,
          });
      }
      await provider.shutdown();
    }
    const expression = `(${rule.data.find((item) => item.refId === "A")!.model.expr}) > ${threshold.params[0]}`;
    const output = testRuleWithPrometheus({ rule, interval: group.interval, expression }, series, {
      alert_rule_test: Array.from({ length: 76 }, (_, minute) => ({
        eval_time: `${minute}m`,
        alertname: rule.uid,
        exp_alerts: Object.entries(fires)
          .filter(([, spans]) => spans.some(([first, last]) => minute >= first && minute <= last))
          .map(([tool]) => ({
            exp_labels: { ...rule.labels, deployment_environment: "production", tool },
            exp_annotations: {},
          })),
      })),
    });
    expect(output).toContain("SUCCESS");
  });
});

/** A worker with its own exporter. */
function projectionWorker(groups: Parameters<typeof trackProjectionPasses>[0]) {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const provider = new MeterProvider({
    readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 })],
  });
  metrics.disable();
  metrics.setGlobalMeterProvider(provider);
  return { exporter, provider, record: trackProjectionPasses(groups) };
}

/** The last exported value of each gauge, for a worker with one group. */
async function published({ exporter, provider }: ReturnType<typeof projectionWorker>) {
  await provider.forceFlush();
  return Object.fromEntries(
    exporter
      .getMetrics()
      .at(-1)!
      .scopeMetrics.flatMap((scope) => scope.metrics)
      .map((metric) => [metric.descriptor.name, metric.dataPoints[0]!.value]),
  );
}

type Position = {
  initialized: boolean;
  lastGlobalPosition: string;
  sourceHeadGlobalPosition: string;
  blockedStreamCount?: number;
};
const at = (position: number, head: number, initialized = true): Position => ({
  initialized,
  lastGlobalPosition: String(position),
  sourceHeadGlobalPosition: String(head),
});
const blockedAt = (position: number, head: number): Position => ({ ...at(position, head), blockedStreamCount: 1 });
const projectionGroup = (
  targetContextName: string,
  projectionName: string,
  positions: readonly Position[],
  independentSources?: boolean,
) => ({
  targetContextName,
  projectionName,
  independentSources,
  subscriptionRunners: positions.map((_, order) => ({ order, getStatus: () => ({ ...positions[order]! }) })),
});

describe("stalled projection pass alert proof", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    metrics.disable();
  });

  it("takes a failing group's progress from whoever read it", async () => {
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production");
    const now = vi.spyOn(Date, "now").mockReturnValue(60_000);
    // This worker's own runners read nothing while the native host schedules the group.
    const worker = projectionWorker([projectionGroup("discovery", "p", [at(3, 9), at(0, 9)])]);
    const progress = async () => {
      const values = await published(worker);
      return values.chase_sets_projection_pass_progress_timestamp_seconds;
    };
    try {
      worker.record("discovery.p", "failed", [at(3, 9), at(0, 9)]);
      now.mockReturnValue(120_000);
      worker.record("discovery.p", "failed", [at(3, 9), at(0, 9)]);
      expect(await progress()).toBe(0);
      now.mockReturnValue(180_000);
      worker.record("discovery.p", "failed", [at(4, 9), at(0, 9)]);
      expect(await progress()).toBe(180);
    } finally {
      now.mockRestore();
      await worker.provider.shutdown();
    }
  });

  type Step = Parameters<ReturnType<typeof trackProjectionPasses>>[1];
  type Turn = Readonly<{ minute: number; workerAge: number; positions: Position[] }>;
  const failing = (): readonly Step[] => ["started", "failed"];
  /** A pass that applies one source's events and leaves the second where it is. */
  const besideStuck = ({ minute, positions }: Turn): readonly Step[] => {
    positions[0] = at(minute, minute);
    positions[1] = at(3, minute + 3);
    return ["started", "completed"];
  };
  // What a worker does with each group in a minute, and the minutes in which the alert must fire.
  const cases: Record<
    string,
    Readonly<{ fires?: readonly [number, number]; independent?: boolean; turn: (turn: Turn) => readonly Step[] }>
  > = {
    "never-completes": { fires: [45, 120], turn: failing },
    "native-never-completes": { fires: [45, 120], turn: () => ["failed"] },
    "pass-never-ends": { fires: [45, 120], turn: ({ workerAge }) => (workerAge === 0 ? ["started"] : []) },
    "one-of-two-subscriptions-is-stuck": {
      fires: [45, 120],
      turn: ({ minute, positions }) => {
        positions[0] = at(minute, minute);
        positions[1] = at(3, minute + 3);
        return failing();
      },
    },
    "one-independent-source-is-stuck": { fires: [45, 120], independent: true, turn: besideStuck },
    // Any other group's pass that completes is progress, as far as it got.
    "completes-behind-its-sources": { turn: besideStuck },
    "one-independent-source-is-blocked": {
      fires: [45, 120],
      independent: true,
      // Its other source moves once in five minutes, which is as often as the group is passed.
      turn: ({ minute, workerAge, positions }) => {
        if (workerAge % 5 > 0) return [];
        positions[0] = at(minute, minute);
        positions[1] = blockedAt(minute, minute);
        return ["started", "completed"];
      },
    },
    "independent-sources-with-a-backlog": {
      independent: true,
      turn: ({ minute, positions }) => {
        positions[0] = at(minute, 1_000);
        positions[1] = at(minute, 1_000);
        return ["started", "completed"];
      },
    },
    "independent-sources-caught-up": {
      independent: true,
      turn: ({ minute, positions }) => {
        positions[0] = at(minute, minute);
        positions[1] = at(9, 9);
        return ["started", "completed"];
      },
    },
    "fixed-by-a-release": { fires: [45, 63], turn: ({ minute }) => (minute < 64 ? failing() : ["completed"]) },
    "caught-up-and-polled": { turn: () => ["started", "completed"] },
    "caught-up-and-waiting-its-turn": { turn: ({ minute }) => (minute === 0 ? ["started", "completed"] : []) },
    "failed-once-after-each-release": { turn: ({ workerAge }) => (workerAge === 0 ? failing() : []) },
    // Nor does a native group whose lease another owner holds report any step.
    "leased-elsewhere": { turn: () => [] },
    "rebuilt-by-an-operator": { turn: ({ minute }) => (minute < 10 ? failing() : []) },
    // This one may fire before the rebuild starts to show, but must stop.
    "rebuilt-after-half-an-hour": { turn: ({ minute }) => (minute < 28 ? failing() : []) },
    "typescript-replay": { turn: () => ["started", "completed"] },
    // A native replay reports nothing until it ends.
    "native-replay": { turn: ({ minute }) => (minute === 0 ? ["failed"] : minute === 110 ? ["completed"] : []) },
    "replay-that-waits-for-another-projection": {
      turn: ({ minute, positions }) => {
        positions[0] = at(Math.floor(minute / 5), 1_000);
        positions[1] = at(0, 1_000);
        return failing();
      },
    },
  };
  // Each release leaves two minutes without any worker.
  const fleets: Record<string, (minute: number) => number | null> = {
    "no-release": () => 0,
    "release-every-34-minutes": (minute) => (minute >= 34 && minute % 34 < 2 ? null : Math.floor(minute / 34)),
    "release-every-10-minutes": (minute) => (minute >= 10 && minute % 10 < 2 ? null : Math.floor(minute / 10)),
    // Its workers stop while every group is failing.
    quiesced: (minute) => (minute < 15 ? 0 : null),
  };

  it("fires for a group without progress, whatever the releases, and for nothing else", async () => {
    const provisioning = parse(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")) as {
      groups: Array<{ interval: string; rules: DurableAlertRule[] }>;
    };
    const group = provisioning.groups.find((candidate) =>
      candidate.rules.some((rule) => rule.uid === "projection-pass-stalled"),
    )!;
    const rule = group.rules.find((candidate) => candidate.uid === "projection-pass-stalled")!;
    const threshold = rule.data.find((item) => item.refId === "C")!.model.conditions![0]!.evaluator;
    expect(threshold.type).toBe("gt");
    // Workers that stopped on purpose publish nothing, which is not a stalled projection.
    expect(rule.noDataState).toBe("OK");
    const expression = `(${rule.data.find((item) => item.refId === "A")!.model.expr}) > ${threshold.params[0]}`;

    const now = vi.spyOn(Date, "now");
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", "production");
    const series = new Map<string, (number | string)[]>();
    try {
      for (const [fleet, generationAt] of Object.entries(fleets)) {
        const positions = Object.fromEntries(Object.keys(cases).map((name) => [name, [at(0, 9), at(0, 9)]]));
        const groups = Object.keys(cases).map((name) =>
          projectionGroup(fleet, name, positions[name]!, cases[name]!.independent),
        );
        let worker: (ReturnType<typeof projectionWorker> & { generation: number; since: number }) | null = null;
        for (let minute = 0; minute <= 120; minute += 1) {
          now.mockReturnValue(minute * 60_000);
          const generation = generationAt(minute);
          if (worker && worker.generation !== generation) {
            await worker.provider.shutdown();
            for (const [name, values] of series)
              if (name.includes(`"${fleet}-${worker.generation}"`)) values.push("stale");
            worker = null;
          }
          if (generation === null) continue;
          worker ??= { ...projectionWorker(groups), generation, since: minute };
          for (const [name, control] of Object.entries(cases)) {
            const turn = { minute, workerAge: minute - worker.since, positions: positions[name]! };
            for (const step of control.turn(turn)) worker.record(`${fleet}.${name}`, step);
          }
          await worker.provider.forceFlush();
          addExportedSamples(series, worker.exporter, minute, { k8s_pod_name: `${fleet}-${generation}` });
        }
        await worker?.provider.shutdown();
      }
    } finally {
      now.mockRestore();
    }
    const expected = (minute: number) =>
      Object.keys(fleets)
        .filter((fleet) => fleet !== "quiesced")
        .flatMap((fleet) =>
          Object.entries(cases)
            .filter(([, { fires }]) => fires && minute >= fires[0] && minute <= fires[1])
            .map(([projection]) => ({
              exp_labels: { ...rule.labels, environment: "production", target_context: fleet, projection },
              exp_annotations: {},
            })),
        );
    const minutes = [5, 10, 15, 20, 25, 30, ...Array.from({ length: 76 }, (_, index) => 45 + index)];
    const output = testRuleWithPrometheus({ rule, interval: group.interval, expression }, series, {
      alert_rule_test: minutes.map((minute) => ({
        eval_time: `${minute}m`,
        alertname: rule.uid,
        exp_alerts: expected(minute),
      })),
    });
    expect(output).toContain("SUCCESS");
  });

  it("counts a failed pass as progress only when the subscription that holds the group moved", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Each look: the positions a failed pass leaves behind, and whether that was progress.
    const looks: ReadonlyArray<readonly [string, readonly Position[], boolean]> = [
      ["first look", [at(5, 9), at(2, 9)], false],
      ["the first subscription advances", [at(6, 9), at(2, 9)], true],
      ["and catches up, so the second now holds the group", [at(9, 12), at(2, 12)], false],
      ["the first follows its source while the second is stuck", [at(12, 15), at(2, 15)], false],
      ["the second advances", [at(15, 18), at(3, 18)], true],
      ["nothing moves", [at(15, 18), at(3, 18)], false],
      ["a reset", [at(0, 18, false), at(0, 18, false)], false],
      ["the first checkpoint after it", [at(1, 18), at(0, 18, false)], false],
      ["the replay", [at(4, 18), at(0, 18, false)], true],
    ];
    const positions = [at(0, 0, false), at(0, 0, false)];
    const worker = projectionWorker([projectionGroup("catalog", "item", positions)]);
    try {
      for (const [index, [name, next, progress]] of looks.entries()) {
        vi.setSystemTime((index + 1) * 1_000);
        positions.splice(0, 2, ...next);
        worker.record("catalog.item", "failed");
        const progressedAt = (await published(worker)).chase_sets_projection_pass_progress_timestamp_seconds;
        expect(progressedAt === index + 1, name).toBe(progress);
      }
    } finally {
      await worker.provider.shutdown();
    }
  });

  it("counts a pass over independent sources as progress only when none of them is stuck", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // Each look: how the pass ended, the positions it left behind, and whether that was progress.
    const looks: ReadonlyArray<readonly [string, Step, readonly Position[], boolean]> = [
      ["first look, one behind", "completed", [at(5, 9), at(9, 9)], false],
      ["it advances", "completed", [at(6, 9), at(9, 9)], true],
      ["it waits while the other follows its source", "completed", [at(6, 12), at(12, 12)], false],
      ["and fails for it once the other has nothing left", "failed", [at(6, 12), at(12, 12)], false],
      ["what it waited for is there", "completed", [at(12, 12), at(12, 12)], true],
      ["an event is stored after the pass", "completed", [at(12, 13), at(12, 12)], true],
      ["a stream is blocked", "completed", [at(13, 13), blockedAt(14, 14)], false],
      ["the others move past it", "failed", [at(14, 14), blockedAt(15, 15)], false],
      ["it is repaired", "completed", [at(14, 14), at(15, 15)], true],
      ["one fails, and all were where their sources had been", "failed", [at(14, 16), at(16, 16)], true],
      ["a reset", "completed", [at(0, 16, false), at(16, 16)], false],
      ["a source without an event", "completed", [at(16, 16), at(0, 0, false)], true],
    ];
    const positions = [at(0, 0, false), at(0, 0, false)];
    const worker = projectionWorker([projectionGroup("channels", "listing", positions, true)]);
    try {
      for (const [index, [name, step, next, progress]] of looks.entries()) {
        vi.setSystemTime((index + 1) * 1_000);
        positions.splice(0, 2, ...next);
        worker.record("channels.listing", step);
        const values = await published(worker);
        expect(values.chase_sets_projection_pass_progress_timestamp_seconds === index + 1, name).toBe(progress);
        expect(values.chase_sets_projection_pass_unfinished, name).toBe(progress && step === "completed" ? 0 : 1);
      }
    } finally {
      await worker.provider.shutdown();
    }
  });

  it("stops counting a group as tried when it completes, is interrupted or is left alone", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
    const worker = projectionWorker([projectionGroup("catalog", "item", [at(0, 9)])]);
    const unfinished = async () => (await published(worker)).chase_sets_projection_pass_unfinished;
    try {
      expect(await unfinished()).toBe(0);
      worker.record("catalog.item", "started");
      expect(await unfinished()).toBe(1);
      worker.record("catalog.item", "ended");
      expect(await unfinished()).toBe(0);
      worker.record("catalog.item", "failed");
      vi.setSystemTime(1_240_000);
      expect(await unfinished()).toBe(1);
      vi.setSystemTime(1_241_000);
      expect(await unfinished()).toBe(0);
      worker.record("catalog.item", "failed");
      worker.record("catalog.item", "completed");
      expect(await unfinished()).toBe(0);
      expect((await published(worker)).chase_sets_projection_pass_progress_timestamp_seconds).toBe(1_241);
      worker.record("another.group", "failed");
      expect(await unfinished()).toBe(0);
    } finally {
      await worker.provider.shutdown();
    }
  });
});

describe("observability stack contracts", () => {
  it("accepts OTLP and exports all three signal pipelines", () => {
    const config = readStackFile("collector-config.yml");

    expect(config).toContain("receivers:");
    expect(config).toContain("otlp:");
    expect(config).toContain("traces:");
    expect(config).toContain("metrics:");
    expect(config).toContain("logs:");
    expect(config).toContain("filelog/platform_api");
    expect(config).toContain("otlp/tempo");
    expect(config).toContain("otlphttp/loki");
    expect(config).toContain("prometheus:");
  });

  it("labels local Prometheus scrape data with bounded environment and stack labels", () => {
    const config = readStackFile("prometheus.yml");

    expect(config).toContain("target_label: deployment_environment");
    expect(config).toContain("replacement: local");
    expect(config).toContain("target_label: chase_sets_observability_stack");
    expect(config).toContain("replacement: single-shared-stack");
  });

  it("defines the DOKS collector contract for k8s-native signals into the shared stack", () => {
    const config = readRepoFile("infrastructure/helm/platform/templates/observability-config.yaml");
    const workloads = readRepoFile("infrastructure/helm/platform/templates/observability-workloads.yaml");
    const readme = readObservabilityFile("kubernetes/README.md");

    expect(config).toContain("kubeletstats:");
    expect(config).toContain("kube-state-metrics");
    expect(config).toContain("k8sattributes:");
    expect(config).toContain("deployment.environment");
    expect(config).toContain("${env:CHASE_SETS_DEPLOYMENT_ENVIRONMENT}");
    expect(config).toContain("k8s.cluster.name");
    expect(config).toContain("chase_sets.observability_stack");
    expect(config).toContain("otlphttp/central_stack");
    expect(config).toContain("X-Chase-Sets-Observability-Token: ${env:CHASE_SETS_OTLP_TOKEN}");
    expect(config).not.toContain("account.id");
    expect(config).not.toContain("payment.id");
    expect(config).not.toContain("session.id");
    expect(config).toContain('delete_key(attributes, "db.connection_string")');
    expect(config).toContain('delete_key(attributes, "url.full")');
    expect(config).toContain('delete_key(attributes, "user_agent.original")');
    expect(workloads).toContain("kind: DaemonSet");
    expect(workloads).toContain("checksum/config:");
    expect(workloads).toContain(".Values.observability.kubeStateMetrics.image.repository");
    expect(readme).toContain("single shared Chase Sets observability stack");
    expect(readme).toContain("platform Helm release");
  });

  it("drops every URL attribute in both statement sets", () => {
    const config = readRepoFile("infrastructure/helm/platform/templates/observability-config.yaml");
    const blocks = [
      config.slice(config.indexOf("        trace_statements:"), config.indexOf("        log_statements:")),
      config.slice(config.indexOf("        log_statements:"), config.indexOf("      batch:")),
    ];
    for (const block of blocks) {
      for (const attribute of ["http.target", "http.url", "url.full", "url.query"]) {
        expect(block).toContain(`delete_key(attributes, \"${attribute}\")`);
      }
    }
  });

  it("provisions Grafana datasources, dashboard, and alert rules", () => {
    expect(readStackFile("grafana/provisioning/datasources/datasources.yml")).toContain("Prometheus");
    expect(readStackFile("grafana/provisioning/datasources/datasources.yml")).toContain("Loki");
    expect(readStackFile("grafana/provisioning/datasources/datasources.yml")).toContain("Tempo");
    expect(readStackFile("grafana/dashboards/platform-api-overview.json")).toContain("Platform API Overview");
    expect(readStackFile("grafana/dashboards/platform-api-overview.json")).toContain("UCP operation rate");
    expect(readStackFile("grafana/dashboards/platform-api-overview.json")).toContain(
      "Stripe webhook ingestion classes",
    );
    expect(readStackFile("grafana/dashboards/public-presence-waitlist.json")).toContain(
      "Public Presence Waitlist Funnel",
    );
    expect(readStackFile("grafana/dashboards/public-presence-waitlist.json")).toContain(
      "chase_sets_public_presence_waitlist_events_total",
    );
    expect(readStackFile("grafana/dashboards/public-presence-waitlist.json")).toContain(
      "Campaign funnel by channel (visit -> signup -> Discord CTA -> referral share)",
    );
    expect(readStackFile("grafana/dashboards/public-presence-waitlist.json")).toContain(
      "Discord CTA click-through and referral share, last 24h",
    );
    expect(readStackFile("grafana/dashboards/public-presence-waitlist.json")).toContain("/campaign-analytics");
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain("Projection Freshness");
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain(
      "chase_sets_projection_freshness_evaluations_total",
    );
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain("Route wiring failures");
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain("Projection lag pending rows");
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain("checkout session SLO violations");
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain(
      "Readiness and semantic handoff failures",
    );
    expect(readStackFile("grafana/dashboards/projection-freshness.json")).toContain(
      "chase_sets_post_write_consistency_events_total",
    );
    expect(readStackFile("grafana/dashboards/checkout-observability.json")).toContain("Checkout Observability");
    expect(readStackFile("grafana/dashboards/checkout-observability.json")).toContain(
      "chase_sets_checkout_observability_events_total",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "Platform API elevated 5xx rate",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "Commercial Terms active policy overlap observed",
    );
    expect(readStackFile("grafana/provisioning/alerting/kubernetes-observability-alerts.yml")).toContain(
      "Staging Kubernetes telemetry missing",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "UCP signature verification failures",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "Checkout observability alert events",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "Checkout side-effect boundary violation",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "Checkout freshness timeout rate above SLO",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml")).toContain(
      "Projection freshness pending rows with projection errors",
    );
    expect(readStackFile("grafana/dashboards/projection-wake-pipeline.json")).toContain("Projection Wake Pipeline");
    expect(readStackFile("grafana/dashboards/projection-wake-pipeline.json")).toContain(
      "chase_sets_projection_wake_intents_total",
    );
    expect(readStackFile("grafana/dashboards/projection-wake-pipeline.json")).toContain(
      "chase_sets_projection_wake_intent_enqueue_outcomes_total",
    );
    expect(readStackFile("grafana/dashboards/projection-wake-pipeline.json")).toContain(
      "chase_sets_event_store_append_advisory_lock_hold_duration_ms",
    );
    expect(readStackFile("grafana/dashboards/catalog-integration-control-plane.json")).toContain(
      "Catalog Integration Control Plane",
    );
    expect(readStackFile("grafana/dashboards/catalog-integration-control-plane.json")).toContain(
      "chase_sets_catalog_control_plane_events_total",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-worker-wake-alerts.yml")).toContain(
      "Projection wake relay fan-out failures",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-worker-wake-alerts.yml")).toContain(
      "Projection wake hot lane queue age p95 above SLO",
    );
    expect(readStackFile("grafana/provisioning/alerting/platform-worker-wake-alerts.yml")).toContain(
      "Reaction append advisory-lock hold p95 above SLO",
    );
    expect(readStackFile("grafana/provisioning/alerting/catalog-integration-alerts.yml")).toContain(
      "Catalog option query failures",
    );
    expect(readStackFile("grafana/provisioning/alerting/stripe-webhook-alerts.yml")).toContain(
      "Sustained Stripe webhook signature failures",
    );
    expect(readStackFile("grafana/provisioning/alerting/stripe-webhook-alerts.yml")).toContain(
      "Stripe webhook handler-failure spike",
    );
    expect(readStackFile("grafana/provisioning/alerting/stripe-webhook-alerts.yml")).toContain(
      "Stripe webhook retry/dead-letter growth",
    );
    expect(readStackFile("grafana/provisioning/alerting/stripe-webhook-alerts.yml")).toContain(
      "Stripe report that the native API cannot read",
    );
  });

  it("keeps Grafana alert rule UIDs unique and within the provisioning limit", () => {
    const alertingDir = join(root, "stack", "grafana", "provisioning", "alerting");
    const uids = readdirSync(alertingDir)
      .filter((fileName) => fileName.endsWith(".yml"))
      .flatMap((fileName) => {
        const source = readFileSync(join(alertingDir, fileName), "utf8");

        return [...source.matchAll(/^\s+- uid: (.+)$/gm)].map((match) => ({
          fileName,
          uid: match[1],
        }));
      });

    expect(uids.length).toBeGreaterThan(0);
    expect(new Set(uids.map(({ uid }) => uid)).size).toBe(uids.length);
    for (const { fileName, uid } of uids) {
      expect(uid.length, `${fileName}: ${uid}`).toBeLessThanOrEqual(40);
    }
  });

  it("retires stale Grafana alert imports before provisioning replacement rules", () => {
    const platformApiAlerts = readStackFile("grafana/provisioning/alerting/platform-api-alerts.yml");

    expect(platformApiAlerts).toContain("deleteRules:");
    expect(platformApiAlerts).toContain("uid: checkout-operator-alert-events");
    expect(platformApiAlerts).toContain("uid: checkout-observability-alert-events");
    expect(platformApiAlerts).not.toContain("- uid: checkout-operator-alert-events");
    expect(platformApiAlerts).toContain("uid: platform-api-projection-errors");
    expect(platformApiAlerts).not.toContain("- uid: platform-api-projection-errors");
    for (const uid of [
      "checkout-launch-alert-events",
      "acceptance-staging-alert-path",
      "acceptance-production-alert-path",
      "acceptance-final-staging",
      "acceptance-final-production",
    ]) {
      expect(platformApiAlerts).toContain(`  - orgId: 1\n    uid: ${uid}\n`);
    }

    const catalogAlerts = readStackFile("grafana/provisioning/alerting/catalog-integration-alerts.yml");
    expect(catalogAlerts).toMatch(/deleteRules:\n  - orgId: 1\n    uid: catalog-control-plane-blockers\n/);
    expect(catalogAlerts).not.toContain("- uid: catalog-control-plane-blockers");
  });

  it("raises no option query alert when a lookup of stored options finds none", () => {
    const { groups } = parse(readStackFile("grafana/provisioning/alerting/catalog-integration-alerts.yml"));
    const expression = (uid: string) =>
      groups[0].rules.find((rule: { uid: string }) => rule.uid === uid).data[0].model.expr;

    expect(expression("catalog-option-query-failures")).toContain('{result="failure",cache_only="false"}');
    expect(expression("catalog-option-query-degraded")).toContain('{degraded="true",cache_status!="error"}');
  });

  it("asks both hosts of the API wherever a panel names the API", () => {
    const folder = "grafana/dashboards";
    let named = 0;
    for (const file of readdirSync(join(root, "stack", folder))) {
      for (const [selector] of readStackFile(`${folder}/${file}`).matchAll(/service_name[=~!]+\\"[^"]*\\"/gu)) {
        const services = selector.replace(/^[^"]*"|\\"$/gu, "").split("|");
        if (!services.includes("platform-api")) continue;
        named += 1;
        expect(services, `${file}: ${selector}`).toContain("platform-api-native");
      }
    }
    expect(named).toBeGreaterThan(0);
  });

  it("keeps the Checkout dashboard aligned with the typed observability profiles", () => {
    const dashboard = JSON.parse(readStackFile("grafana/dashboards/checkout-observability.json")) as {
      title: string;
      tags: string[];
      panels: unknown[];
      templating: { list: readonly { query?: string }[] };
    };
    const dashboardSource = JSON.stringify(dashboard);
    const contractSource = readRepoFile(
      "bounded-contexts/checkout/features/sessions/api/checkout-observability-contract.ts",
    );
    const eventNames = extractCheckoutEventNames(contractSource);

    expect(dashboard.title).toBe("Checkout Observability");
    expect(dashboard.tags).toEqual(expect.arrayContaining(["checkout", "observability"]));
    expect(dashboard.tags).not.toContain("launch");
    expect(dashboard.panels.length).toBeGreaterThanOrEqual(6);
    expect(new Set(eventNames).size).toBe(eventNames.length);
    expect(eventNames.length).toBeGreaterThan(20);

    for (const eventName of eventNames) {
      expect(dashboardSource, eventName).toContain(eventName);
    }

    expect(dashboardSource).toContain("chase_sets_checkout_observability_events_total");
    expect(dashboardSource).toContain("operator_signal_required");
    expect(dashboardSource).toContain("capability_decision");
    expect(dashboardSource).toContain("side_effect_status");
    expect(dashboardSource).toContain("support_reference_present");
    expect(dashboardSource).not.toContain("production_proof");
    expect(dashboardSource).not.toContain("fresh_state_cleanup_verified");
    expect(dashboardSource).not.toContain("release_run_id");
    expect(dashboardSource).not.toContain("canary_final_state");
    expect(dashboardSource).not.toContain("promotion_decision");
    expect(dashboardSource).not.toContain("raw-after-write");
    expect(dashboardSource).not.toContain("provider-payload");
    expect(dashboardSource).not.toContain("checkout-session-id");
    expect(dashboardSource).not.toContain("account-id");
    expect(dashboardSource).not.toContain("event-id");
    expect(dashboardSource).not.toContain("full-url");
    expect(dashboardSource).not.toContain("card-data");
    expect(dashboardSource).not.toContain("bank-data");
    expect(dashboardSource).not.toContain("sensitive-risk-signal");
  });
});

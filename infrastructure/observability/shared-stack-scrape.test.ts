import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8").replaceAll("\r\n", "\n");

const hostScrapeConfig = () =>
  parse(
    read("infrastructure/digitalocean/observability/templates/prometheus.yml.tftpl").replaceAll(
      "${stack_environment}",
      "shared",
    ),
  );

type TelemetryRule = {
  uid: string;
  noDataState?: string;
  labels: { environment: string };
  data: Array<{ refId: string; model: { expr?: string } }>;
};

const telemetryRules = () =>
  (
    parse(
      read("infrastructure/observability/stack/grafana/provisioning/alerting/kubernetes-observability-alerts.yml"),
    ) as { groups: Array<{ rules: TelemetryRule[] }> }
  ).groups.flatMap((group) => group.rules);

/** The resource attributes the cluster collector sets, as the metric labels the host's collector exports. */
function clusterCollectorLabels(environment: string) {
  const chart = read("infrastructure/helm/platform/templates/observability-config.yaml");
  const source = chart.slice(chart.indexOf("  cluster.yaml: |\n"), chart.lastIndexOf("{{- end }}"));
  const attributes = (
    parse(parse(source)["cluster.yaml"]) as {
      processors: { "resource/environment": { attributes: Array<{ key: string; value: string }> } };
    }
  ).processors["resource/environment"].attributes;
  const values: Record<string, string> = {
    "${env:CHASE_SETS_DEPLOYMENT_ENVIRONMENT}": environment,
    "${env:CHASE_SETS_K8S_CLUSTER_NAME}": `synthetic-${environment}`,
  };
  return Object.fromEntries(
    attributes.map(({ key, value }) => [key.replaceAll(/[^a-zA-Z0-9_]/g, "_"), values[value] ?? value]),
  );
}

function nodeReadySeries(environment: string) {
  const labels = {
    ...clusterCollectorLabels(environment),
    job: "kube-state-metrics",
    instance: "127.0.0.1:8080",
    node: "synthetic-node",
    condition: "Ready",
    status: "true",
  };
  const text = Object.entries(labels).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
  return `kube_node_status_condition{${text.join(",")}} 1`;
}

const quote = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`;

/** Scrapes each case with the given config in a real Prometheus and returns the rules whose query has a result. */
function rulesWithResult(config: object, rules: TelemetryRule[], cases: Record<string, string[]>) {
  // Only the pace differs from the checked-in file, so that a case does not wait 15 seconds.
  const scrapeConfig = { ...config, global: { scrape_interval: "1s" } };
  const script = [
    "set -eu",
    "mkdir /work/www",
    `printf '%s' ${quote(stringify(scrapeConfig))} > /work/prometheus.yml`,
    "httpd -p 9464 -h /work/www",
    "prometheus --config.file=/work/prometheus.yml --storage.tsdb.path=/work/data --log.level=error &",
    'query() { promtool query instant -o json http://127.0.0.1:9090 "$1"; }',
    ...Object.entries(cases).flatMap(([name, environments]) => [
      `printf '%s\n' ${[`scraped_case{name="${name}"} 1`, ...environments.map(nodeReadySeries)].map(quote).join(" ")} > /work/next`,
      "mv /work/next /work/www/metrics",
      "tries=0",
      `until query ${quote(`scraped_case{name="${name}"}`)} 2>/dev/null | grep -q '"value"'; do`,
      `  tries=$((tries + 1)); [ "$tries" -lt 60 ] || { echo "no scrape for ${name}" >&2; exit 1; }; sleep 1`,
      "done",
      ...rules.map((rule) => {
        const expression = rule.data.find((item) => item.refId === "A")!.model.expr!;
        return `result=$(query ${quote(expression)}); printf '%s\t%s\t%s\n' ${quote(name)} ${quote(rule.uid)} "$result"`;
      }),
    ]),
  ].join("\n");
  // The stack's own Prometheus, with no network: the scrape target resolves to the container itself.
  const output = execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--interactive",
      "--network",
      "none",
      "--add-host",
      "otel-collector:127.0.0.1",
      "--tmpfs",
      "/work:mode=1777",
      "--entrypoint",
      "/bin/sh",
      "prom/prometheus:v2.55.1",
      "-s",
    ],
    { encoding: "utf8", input: script },
  );
  const found: Record<string, string[]> = Object.fromEntries(Object.keys(cases).map((name) => [name, []]));
  for (const line of output.trim().split("\n")) {
    const [name, uid, result] = line.split("\t") as [string, string, string];
    if ((JSON.parse(result) as unknown[]).length > 0) found[name]!.push(uid);
  }
  return found;
}

describe("Kubernetes telemetry missing alerts through the shared scrape", () => {
  it("fires for exactly the environments whose cluster telemetry is absent", () => {
    const rules = telemetryRules();
    expect(rules.map((rule) => [rule.uid, rule.labels.environment])).toEqual([
      ["k8s-staging-telemetry-missing", "staging"],
      ["k8s-production-telemetry-missing", "production"],
    ]);

    expect(
      rulesWithResult(hostScrapeConfig(), rules, {
        both: ["staging", "production"],
        "production-only": ["production"],
        "staging-only": ["staging"],
        neither: [],
      }),
    ).toEqual({
      both: [],
      "production-only": ["k8s-staging-telemetry-missing"],
      "staging-only": ["k8s-production-telemetry-missing"],
      neither: ["k8s-staging-telemetry-missing", "k8s-production-telemetry-missing"],
    });
  }, 180_000);

  it("treats the empty result of a reporting environment as healthy", () => {
    // absent() returns nothing while telemetry arrives, which Grafana would otherwise report as a no-data alert.
    for (const rule of telemetryRules()) expect(rule.noDataState, rule.uid).toBe("OK");
  });

  it("scrapes the local stack the same way as the shared host", () => {
    const local = parse(read("infrastructure/observability/stack/prometheus.yml"));
    const host = hostScrapeConfig();
    host.scrape_configs[0].relabel_configs[0].replacement = "local";
    expect(local).toEqual(host);
  });
});

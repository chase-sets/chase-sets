// Whether Prometheus has what the API's native host counts: the requests it answered and how long its reads waited
// for a caller's own write. It asks after a release, prints names and counts only, and never fails the release.
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const nativeService = "platform-api-native";
const services = ["platform-api", nativeService];
const addresses = {
  staging: "https://prometheus.staging.chasesets.com",
  production: "https://prometheus.chasesets.com",
};
const metrics = [
  { title: "requests", name: "chase_sets_http_server_requests_total" },
  { title: "freshness of reads", name: "chase_sets_projection_freshness_evaluations_total" },
];

/** How many series of a metric each of the API's two hosts had in the last hour. */
export function seriesQuery(metric, environment) {
  const of = `service_name=~"${services.join("|")}",deployment_environment="${environment}"`;
  return `count by (service_name) (count_over_time(${metric}{${of}}[1h]))`;
}

async function ask(query, { environment, token, fetchImpl }) {
  const url = new URL("/api/v1/query", addresses[environment]);
  url.searchParams.set("query", query);
  const response = await fetchImpl(url, {
    headers: { "X-Chase-Sets-Observability-Query": token },
    // Another host must not be sent the token.
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const said = await response.json();
  if (said?.status !== "success" || !Array.isArray(said.data?.result)) throw new Error("no usable answer");
  const counts = said.data.result.map(({ metric, value }) => [metric?.service_name, Number(value?.[1])]);
  return Object.fromEntries(services.map((name) => [name, counts.find(([of]) => of === name)?.[1] || 0]));
}

/** What to print. The metrics are sent once a minute, so a host that has just started is asked for again. */
export async function nativeApiSeries({
  environment,
  token,
  fetchImpl = fetch,
  pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  rounds = 4,
}) {
  if (!Object.hasOwn(addresses, environment)) throw new Error("Usage: native-api-series.mjs staging|production");
  if (!token) return ["::warning::Prometheus was not asked for the native API's series: there is no query token."];
  const found = new Map();
  const missing = () => metrics.filter(({ name }) => !(found.get(name)?.counts?.[nativeService] > 0));
  for (let round = 1; round <= rounds && missing().length > 0; round += 1) {
    if (round > 1) await pause(30_000);
    for (const { name } of missing()) {
      try {
        found.set(name, { counts: await ask(seriesQuery(name, environment), { environment, token, fetchImpl }) });
      } catch (error) {
        // Only what `ask` itself says. Anything else may quote the request.
        const failure = /^(HTTP \d+|no usable answer)$/u.test(error?.message) ? error.message : "no connection";
        found.set(name, { failure });
      }
    }
  }
  return metrics.flatMap(({ title, name }) => {
    const { counts, failure } = found.get(name);
    if (failure) {
      return [`::warning::Prometheus did not say how many series of ${title} (${name}) there are: ${failure}.`];
    }
    const told = services.map((service) => `${service} ${counts[service]}`).join(", ");
    const line = `Series of ${title} in the last hour (${name}): ${told}.`;
    if (counts[nativeService] > 0) return [line];
    // Production may go an hour without a read that follows a change. Staging's probes make some.
    const level = title === "requests" || environment === "staging" ? "warning" : "notice";
    return [line, `::${level}::Prometheus has no series of ${title} from ${nativeService} in the last hour.`];
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const lines = await nativeApiSeries({ environment: process.argv[2], token: process.env.PROMETHEUS_QUERY_TOKEN });
  for (const line of lines) console.log(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${lines.map((line) => line.replace(/^::\w+::/u, "")).join("\n\n")}\n`);
}

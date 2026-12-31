// What Prometheus has of the API's two hosts, asked by hand through native-api-series.yml. The questions are the list
// below and nothing else. It prints metric names, bounded label values and counts.
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const nativeService = "platform-api-native";
const services = ["platform-api", nativeService];
const addresses = {
  staging: "https://prometheus.staging.chasesets.com",
  production: "https://prometheus.chasesets.com",
};
const requests = "chase_sets_http_server_requests_total";
const waits = "chase_sets_projection_freshness_evaluations_total";

/** Every question there is. `labels` are the only ones whose values are printed. */
export const questions = [
  { title: "Series of requests", metric: requests, labels: ["service_name"], series: true },
  { title: "Series of freshness checks", metric: waits, labels: ["service_name"], series: true },
  { title: "Requests by status", metric: requests, labels: ["service_name", "status_class"] },
  { title: "Freshness checks by outcome", metric: waits, labels: ["service_name", "outcome"] },
];

export function queryOf({ metric, labels, series }, environment) {
  const of = `${metric}{service_name=~"${services.join("|")}",deployment_environment="${environment}"}[1h]`;
  const by = labels.join(", ");
  return series ? `count by (${by}) (count_over_time(${of}))` : `sum by (${by}) (increase(${of}))`;
}

class Unanswered extends Error {}

/** A label's value as it may be printed: what the two hosts send is short and plain. */
const plain = (value) => (/^[\w.-]{1,60}$/u.test(value ?? "") ? value : "(other)");

async function ask(question, { environment, token, fetchImpl }) {
  const url = new URL("/api/v1/query", addresses[environment]);
  url.searchParams.set("query", queryOf(question, environment));
  const response = await fetchImpl(url, {
    headers: { "X-Chase-Sets-Observability-Query": token },
    // Another host must not be sent the token.
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Unanswered(`HTTP ${response.status}`);
  const said = await response.json().catch(() => undefined);
  if (said?.status !== "success" || !Array.isArray(said.data?.result)) throw new Unanswered("no usable answer");
  return said.data.result
    .map(({ metric, value }) => ({
      labels: question.labels.map((label) => plain(metric?.[label])),
      count: Math.round(Number(value?.[1])) || 0,
    }))
    .sort((one, other) => one.labels.join().localeCompare(other.labels.join()));
}

/** The lines to print, and whether every question was answered. */
export async function nativeApiSeries({ environment, token, fetchImpl = fetch }) {
  if (!Object.hasOwn(addresses, environment)) throw new Error("Usage: native-api-series.mjs staging|production");
  if (!token) return { answered: false, lines: ["::error::There is no query token in this environment."] };
  const lines = [`The API's two hosts in ${environment}, the last hour:`];
  let answered = true;
  for (const question of questions) {
    const heading = `${question.title} (${question.metric})`;
    try {
      const rows = await ask(question, { environment, token, fetchImpl });
      const told = rows.map(({ labels, count }) => `${labels.join(" ")} ${count}`).join(", ");
      lines.push(`${heading}: ${told || "none"}.`);
      if (question.series && !rows.some(({ labels, count }) => labels[0] === nativeService && count > 0)) {
        lines.push(`::warning::${heading}: none from ${nativeService}.`);
      }
    } catch (error) {
      answered = false;
      // Only this file's own words. Any other error may quote the request.
      lines.push(`::error::${heading}: ${error instanceof Unanswered ? error.message : "no connection"}.`);
    }
  }
  return { answered, lines };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { answered, lines } = await nativeApiSeries({
    environment: process.argv[2],
    token: process.env.PROMETHEUS_QUERY_TOKEN,
  });
  for (const line of lines) console.log(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${lines.map((line) => line.replace(/^::\w+::/u, "")).join("\n\n")}\n`);
  if (!answered) process.exitCode = 1;
}

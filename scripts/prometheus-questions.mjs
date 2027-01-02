// Asks Prometheus one of the lists of questions below, by hand through prometheus-questions.yml. A list is reviewed here:
// nobody can send a question of their own. It prints metric names, bounded label values and counts.
import { appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const addresses = {
  staging: "https://prometheus.staging.chasesets.com",
  production: "https://prometheus.chasesets.com",
};

export const typescriptApi = "platform-api";
export const nativeApi = "platform-api-native";
export const typescriptWorker = "platform-worker";
export const nativeWorker = "platform-worker-native";
const requests = "chase_sets_http_server_requests_total";
const relayed = "chase_sets_api_relayed_requests_total";
const waits = "chase_sets_projection_freshness_evaluations_total";
const holds = "chase_sets_event_store_append_advisory_lock_hold_duration_ms_milliseconds";
const turns = "chase_sets_projection_event_to_turn_ms_milliseconds";
const freshWaits = "chase_sets_projection_freshness_wait_duration_ms_milliseconds";

const ofApi = (environment) =>
  `{service_name=~"${typescriptApi}|${nativeApi}",deployment_environment="${environment}"}[1h]`;
const seriesOf = (metric) => (environment) =>
  `count by (service_name) (count_over_time(${metric}${ofApi(environment)}))`;
// The highest count of each pod seen in the hour. `increase` would leave out the first request of a new pod, and after a
// release that is often the only one.
const eventsOf = (metric, label) => (environment) =>
  `sum by (service_name, ${label}) (max_over_time(${metric}${ofApi(environment)}))`;

const ofNativeApi = (environment) => `{service_name="${nativeApi}",deployment_environment="${environment}"}[1h]`;

const ofReactions = (environment) =>
  `{service_name=~"${typescriptWorker}|${nativeWorker}",deployment_environment="${environment}",holder_kind="reaction"}[1h]`;

const ofTurns = (environment) =>
  `{service_name=~"${typescriptWorker}|${nativeWorker}",deployment_environment="${environment}"}[1h]`;
// The checks that found a checkout session's projection fresh, at once or after a wait, whichever host answered.
const ofSessions = (environment) =>
  `{service_name=~"${typescriptApi}|${nativeApi}",deployment_environment="${environment}",projection="checkout.session-projection",source_context="checkout",outcome="fresh"}[1h]`;
// Of the same turns or checks as the count beside it: `rate` would leave out what a new pod did before its first export.
const under = (share, metric, label, of) => (environment) =>
  `histogram_quantile(${share}, sum by (${label}, le) (max_over_time(${metric}_bucket${of(environment)}))) > 0`;

/** What the two hosts of the API sent. `answers` has the rows of each question, or nothing where it got no answer. */
function judgeApiHosts(answers) {
  const series = answers.slice(0, 2);
  if (series.some((rows) => !rows)) return [];
  const has = (rows, host) => rows.some(({ labels, count }) => labels[0] === host && count > 0);
  if (!series.some((rows) => has(rows, typescriptApi) || has(rows, nativeApi))) {
    return [
      "::error::No API series at all: check the label and the collector. This says nothing about the native host.",
    ];
  }
  return series.flatMap((rows, place) =>
    has(rows, typescriptApi) && !has(rows, nativeApi)
      ? [
          `::warning::${lists["api-hosts"].questions[place].title}: ${typescriptApi} has some and ${nativeApi} has none.`,
        ]
      : [],
  );
}

/** How much of the API the native host answers. Every request passes it, and it counts each one here or there. */
function judgeApiRelays([own, left]) {
  if (!own || !left) return [];
  const sum = (rows) => rows.reduce((all, { count }) => all + count, 0);
  const [answered, all] = [sum(own), sum(own) + sum(left)];
  if (all === 0) {
    return ["::error::No request at all: check the label and the collector. This says nothing about the native host."];
  }
  return [
    `${nativeApi} answered ${answered} of ${all} requests itself (${Math.round((1_000 * answered) / all) / 10} percent).`,
    ...(answered === all
      ? [`::warning::${nativeApi} left none to ${typescriptApi}, or a build that does not count them runs there.`]
      : []),
  ];
}

/** Whether the worker's native host sent any hold. An hour without one is no fault by itself. */
function judgeWorkerHosts([series]) {
  if (!series || series.some(({ labels, count }) => labels[0] === nativeWorker && count > 0)) return [];
  return [
    `::warning::${nativeWorker} has none: no native reaction appended, or the host sends no telemetry there (WORKER_NATIVE_TELEMETRY).`,
  ];
}

/** Every question there is. `labels` are the only ones whose values are printed. */
export const lists = {
  "api-hosts": {
    title: "The API's two hosts, pods of the last hour",
    questions: [
      { title: "Series of requests", metric: requests, labels: ["service_name"], query: seriesOf(requests) },
      { title: "Series of freshness checks", metric: waits, labels: ["service_name"], query: seriesOf(waits) },
      {
        title: "Requests by status since each pod started",
        metric: requests,
        labels: ["service_name", "status_class"],
        query: eventsOf(requests, "status_class"),
      },
      {
        title: "Freshness checks by outcome since each pod started",
        metric: waits,
        labels: ["service_name", "outcome"],
        query: eventsOf(waits, "outcome"),
      },
    ],
    judge: judgeApiHosts,
  },
  "api-relays": {
    title: "What the API's native host leaves to the TypeScript API, pods of the last hour",
    questions: [
      {
        title: "Requests it answered itself since each pod started",
        metric: requests,
        labels: ["service_name"],
        query: (environment) => `sum by (service_name) (max_over_time(${requests}${ofNativeApi(environment)}))`,
      },
      {
        title: "Requests it left, by reason",
        metric: relayed,
        labels: ["reason"],
        query: (environment) => `sum by (reason) (max_over_time(${relayed}${ofNativeApi(environment)}))`,
      },
      {
        title: "The 50 routes it left most often",
        metric: relayed,
        labels: ["reason", "method", "route"],
        isByCount: true,
        query: (environment) =>
          `topk(50, sum by (reason, method, route) (max_over_time(${relayed}${ofNativeApi(environment)})))`,
      },
    ],
    judge: judgeApiRelays,
  },
  "worker-hosts": {
    title: "How long reactions held the append lock at the worker's two hosts, pods of the last hour",
    questions: [
      {
        title: "Series of holds",
        metric: `${holds}_count`,
        labels: ["service_name"],
        query: (environment) => `count by (service_name) (count_over_time(${holds}_count${ofReactions(environment)}))`,
      },
      {
        title: "Holds by outcome since each pod started",
        metric: `${holds}_count`,
        labels: ["service_name", "outcome"],
        query: (environment) =>
          `sum by (service_name, outcome) (max_over_time(${holds}_count${ofReactions(environment)}))`,
      },
      {
        title: "Milliseconds that 95 percent of holds stayed under",
        metric: `${holds}_bucket`,
        labels: ["service_name"],
        query: (environment) =>
          `histogram_quantile(0.95, sum by (service_name, le) (rate(${holds}_bucket${ofReactions(environment)}))) > 0`,
      },
    ],
    judge: judgeWorkerHosts,
  },
  "event-to-turn": {
    title: "From an event to the end of its group's turn, pods of the last hour",
    questions: [
      {
        title: "Turns by how the schedule learnt of the event, since each pod started",
        metric: `${turns}_count`,
        labels: ["wake"],
        query: (environment) => `sum by (wake) (max_over_time(${turns}_count${ofTurns(environment)}))`,
      },
      {
        title: "Milliseconds that half of them took at most",
        metric: `${turns}_bucket`,
        labels: ["wake"],
        query: under(0.5, turns, "wake", ofTurns),
      },
      {
        title: "Milliseconds that 90 percent of them took at most",
        metric: `${turns}_bucket`,
        labels: ["wake"],
        query: under(0.9, turns, "wake", ofTurns),
      },
      {
        title: "Checks that found a checkout session's projection fresh, since each pod started",
        metric: `${freshWaits}_count`,
        labels: ["service_name"],
        query: (environment) => `sum by (service_name) (max_over_time(${freshWaits}_count${ofSessions(environment)}))`,
      },
      {
        title: "Milliseconds that 90 percent of those took at most",
        metric: `${freshWaits}_bucket`,
        labels: ["service_name"],
        query: under(0.9, freshWaits, "service_name", ofSessions),
      },
    ],
    judge: () => [],
  },
};

class Unanswered extends Error {}

/** A label's value as it may be printed. A route is a template, whose parameters are all `:id`, or how others begin. */
const route = /^(?:none|(?:\/(?::id|[\w.-]{1,60})){1,16}(?:\/\*)?)$/u;
const plain = (label, value) => ((label === "route" ? route : /^[\w.-]{1,60}$/u).test(value ?? "") ? value : "(other)");

async function ask(question, { environment, token, fetchImpl }) {
  const url = new URL("/api/v1/query", addresses[environment]);
  url.searchParams.set("query", question.query(environment));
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
      labels: question.labels.map((label) => plain(label, metric?.[label])),
      count: Math.round(Number(value?.[1])) || 0,
    }))
    .sort(
      (one, other) =>
        (question.isByCount ? other.count - one.count : 0) || one.labels.join().localeCompare(other.labels.join()),
    );
}

/** The lines to print. One that starts with `::error::` ends the run red. */
export async function askPrometheus({ list, environment, token, fetchImpl = fetch }) {
  if (!Object.hasOwn(lists, list) || !Object.hasOwn(addresses, environment)) {
    throw new Error(`Usage: prometheus-questions.mjs ${Object.keys(lists).join("|")} staging|production`);
  }
  if (!token) return ["::error::There is no query token in this environment."];
  const { title, questions, judge } = lists[list];
  const lines = [`${title}, in ${environment}:`];
  const answers = [];
  for (const question of questions) {
    const heading = `${question.title} (${question.metric})`;
    try {
      const rows = await ask(question, { environment, token, fetchImpl });
      answers.push(rows);
      lines.push(
        `${heading}: ${rows.map(({ labels, count }) => `${labels.join(" ")} ${count}`).join(", ") || "none"}.`,
      );
    } catch (error) {
      answers.push(undefined);
      // Only this file's own words. Any other error may quote the request.
      lines.push(`::error::${heading}: ${error instanceof Unanswered ? error.message : "no connection"}.`);
    }
  }
  return [...lines, ...judge(answers)];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [list, environment] = process.argv.slice(2);
  const lines = await askPrometheus({ list, environment, token: process.env.PROMETHEUS_QUERY_TOKEN });
  for (const line of lines) console.log(line);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `${lines.map((line) => line.replace(/^::\w+::/u, "")).join("\n\n")}\n`);
  if (lines.some((line) => line.startsWith("::error::"))) process.exitCode = 1;
}

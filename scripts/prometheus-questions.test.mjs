import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  askPrometheus,
  lists,
  nativeApi,
  nativeWorker,
  typescriptApi,
  typescriptWorker,
} from "./prometheus-questions.mjs";

const token = "a-token-nobody-may-see";
const { questions } = lists["api-hosts"];

/** Prometheus as a function from the question's place in the list to its rows. */
async function asked(answer, environment = "staging", list = "api-hosts") {
  const seen = [];
  const lines = await askPrometheus({
    list,
    environment,
    token,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      const rows = answer(seen.length - 1);
      if (rows instanceof Response) return rows;
      const result = rows.map(([metric, count]) => ({ metric, value: [0, String(count)] }));
      return Response.json({ status: "success", data: { resultType: "vector", result } });
    },
  });
  return { lines, seen, marked: lines.filter((line) => line.startsWith("::")) };
}
const from = (host, count = 7) => [{ service_name: host }, count];

describe("questions to Prometheus", () => {
  it("prints names, label values and counts", async () => {
    const { lines } = await asked((place) =>
      place < 2
        ? [from(nativeApi, 3), from(typescriptApi, 12)]
        : [[{ service_name: nativeApi, status_class: "2xx", outcome: "satisfied", route: "/hidden" }, 41.6]],
    );
    expect(lines).toEqual([
      "The API's two hosts, pods of the last hour, in staging:",
      "Series of requests (chase_sets_http_server_requests_total): platform-api 12, platform-api-native 3.",
      "Series of freshness checks (chase_sets_projection_freshness_evaluations_total): platform-api 12, platform-api-native 3.",
      "Requests by status since each pod started (chase_sets_http_server_requests_total): platform-api-native 2xx 42.",
      "Freshness checks by outcome since each pod started (chase_sets_projection_freshness_evaluations_total): platform-api-native satisfied 42.",
    ]);
  });

  it.each([
    ["staging", "https://prometheus.staging.chasesets.com"],
    ["production", "https://prometheus.chasesets.com"],
  ])("asks only the listed questions, and only %s's own host", async (environment, origin) => {
    const { seen } = await asked(() => [], environment);
    expect(seen.map(({ url }) => url.searchParams.get("query"))).toEqual(
      questions.map(({ query }) => query(environment)),
    );
    for (const { url, init } of seen) {
      expect(url.origin).toBe(origin);
      expect(url.pathname).toBe("/api/v1/query");
      expect(String(url)).not.toContain(token);
      expect(init).toMatchObject({ redirect: "error" });
      expect(init.method).toBeUndefined();
    }
    const of = `{service_name=~"platform-api|platform-api-native",deployment_environment="${environment}"}[1h]`;
    expect(questions[0].query(environment)).toBe(
      `count by (service_name) (count_over_time(chase_sets_http_server_requests_total${of}))`,
    );
    expect(questions[3].query(environment)).toBe(
      `sum by (service_name, outcome) (max_over_time(chase_sets_projection_freshness_evaluations_total${of}))`,
    );
  });

  it("ends red without a word on the native host when the API has no series at all", async () => {
    const { marked } = await asked(() => []);
    expect(marked).toEqual([
      "::error::No API series at all: check the label and the collector. This says nothing about the native host.",
    ]);
  });

  it("warns of the native host only where the other one has series", async () => {
    const none = await asked(() => [from(typescriptApi)]);
    expect(none.marked).toEqual([
      "::warning::Series of requests: platform-api has some and platform-api-native has none.",
      "::warning::Series of freshness checks: platform-api has some and platform-api-native has none.",
    ]);
    const quiet = await asked((place) => (place === 0 ? [from(typescriptApi), from(nativeApi)] : []));
    expect(quiet.marked).toEqual([]);
  });

  it("tells how much of the API the native host answers, and what it leaves", async () => {
    const of = (answer, environment) => asked(answer, environment, "api-relays");
    const left = (reason, route, count) => [{ reason, method: "GET", route, service_name: "hidden" }, count];
    const { lines, seen, marked } = await of(
      (place) =>
        [
          [from(nativeApi, 36)],
          [
            [{ reason: "not-enabled" }, 500],
            [{ reason: "excepted" }, 3],
          ],
          [
            left("excepted", "/api/orders/:id/lines", 3),
            left("not-enabled", "/.well-known/ucp", 480),
            left("no-rule", "none", 12),
            left("no-rule", "/api/identity/*", 10),
            left("no-rule", "/api/*/usr_1", 9),
            left("no-rule", "/api/orders/::error::", 8),
          ],
        ][place],
      "production",
    );
    const metric = "chase_sets_api_relayed_requests_total";
    expect(marked).toEqual([]);
    expect(lines).toEqual([
      "What the API's native host leaves to the TypeScript API, pods of the last hour, in production:",
      "Requests it answered itself since each pod started (chase_sets_http_server_requests_total): platform-api-native 36.",
      `Requests it left, by reason (${metric}): excepted 3, not-enabled 500.`,
      `The 50 routes it left most often (${metric}): not-enabled GET /.well-known/ucp 480, no-rule GET none 12, no-rule GET /api/identity/* 10, no-rule GET (other) 9, no-rule GET (other) 8, excepted GET /api/orders/:id/lines 3.`,
      "platform-api-native answered 36 of 539 requests itself (6.7 percent).",
    ]);
    for (const { url } of seen) {
      expect(url.searchParams.get("query")).toContain(
        '{service_name="platform-api-native",deployment_environment="production"}[1h]',
      );
    }
    expect((await of(() => [])).marked).toEqual([expect.stringMatching(/^::error::No request at all/u)]);
    const alone = await of((place) => (place === 0 ? [from(nativeApi)] : []));
    expect(alone.marked).toEqual([expect.stringMatching(/^::warning::platform-api-native left none/u)]);
  });

  it("reads how long reactions held the append lock at either host of the worker", async () => {
    const of = (answer) => asked(answer, "staging", "worker-hosts");
    const { lines, seen } = await of((place) =>
      place === 1
        ? [[{ service_name: nativeWorker, outcome: "committed", projection: "hidden" }, 12]]
        : [from(nativeWorker, 4.4), from(typescriptWorker, 2)],
    );
    const name = "chase_sets_event_store_append_advisory_lock_hold_duration_ms_milliseconds";
    expect(lines).toEqual([
      "How long reactions held the append lock at the worker's two hosts, pods of the last hour, in staging:",
      `Series of holds (${name}_count): platform-worker 2, platform-worker-native 4.`,
      `Holds by outcome since each pod started (${name}_count): platform-worker-native committed 12.`,
      `Milliseconds that 95 percent of holds stayed under (${name}_bucket): platform-worker 2, platform-worker-native 4.`,
    ]);
    for (const { url } of seen) {
      const query = url.searchParams.get("query");
      expect(query).toContain(
        '{service_name=~"platform-worker|platform-worker-native",deployment_environment="staging",holder_kind="reaction"}[1h]',
      );
    }
    const { marked } = await of(() => [from(typescriptWorker)]);
    expect(marked).toEqual([expect.stringMatching(/^::warning::platform-worker-native has none/u)]);
    const alert = readFileSync(
      resolve("infrastructure/observability/stack/grafana/provisioning/alerting/platform-worker-wake-alerts.yml"),
      "utf8",
    );
    expect(alert).toContain(`${name}_bucket{holder_kind="reaction"}`);
  });

  it("reads how long events took until their group's turn had ended, and how long checkouts took to be fresh", async () => {
    const { lines, seen, marked } = await asked(
      (place) =>
        place < 3
          ? [
              [{ wake: "told" }, 102.4],
              [{ wake: "stored" }, 906],
            ]
          : [from(nativeApi, 31)],
      "staging",
      "event-to-turn",
    );
    const turns = "chase_sets_projection_event_to_turn_ms_milliseconds";
    const waits = "chase_sets_projection_freshness_wait_duration_ms_milliseconds";
    expect(marked).toEqual([]);
    expect(lines).toEqual([
      "From an event to the end of its group's turn, pods of the last hour, in staging:",
      `Turns by how the schedule learnt of the event, since each pod started (${turns}_count): stored 906, told 102.`,
      `Milliseconds that half of them took at most (${turns}_bucket): stored 906, told 102.`,
      `Milliseconds that 90 percent of them took at most (${turns}_bucket): stored 906, told 102.`,
      `Checks that found a checkout session's projection fresh, since each pod started (${waits}_count): platform-api-native 31.`,
      `Milliseconds that 90 percent of those took at most (${waits}_bucket): platform-api-native 31.`,
    ]);
    const queries = seen.map(({ url }) => url.searchParams.get("query"));
    const worker = '{service_name=~"platform-worker|platform-worker-native",deployment_environment="staging"}[1h]';
    expect(queries[2]).toBe(`histogram_quantile(0.9, sum by (wake, le) (max_over_time(${turns}_bucket${worker}))) > 0`);
    const board = readFileSync(
      resolve("infrastructure/observability/stack/grafana/dashboards/projection-freshness.json"),
      "utf8",
    );
    expect(board).toContain(`${waits}_bucket{route_path`);
    for (const label of ['projection="checkout.session-projection"', 'source_context="checkout"', 'outcome="fresh"']) {
      expect(queries[4]).toContain(label);
      expect(board).toContain(JSON.stringify(label).slice(1, -1));
    }
  });

  it("prints no label value that is not short and plain", async () => {
    const { lines } = await asked(() => [
      [{ service_name: "::error::injected\nline", status_class: "x".repeat(61) }, 1],
    ]);
    expect(lines.join("\n")).not.toContain("injected");
    expect(lines.join("\n")).not.toContain("xxx");
    expect(lines[3]).toContain(": (other) (other) 1.");
  });

  it.each([
    ["a refusal", () => new Response(token, { status: 401 }), "HTTP 401"],
    ["an answer that is no result", () => Response.json({ status: "error", error: token }), "no usable answer"],
    ["an answer that is no JSON", () => new Response(token), "no usable answer"],
    [
      "a failed request",
      () => {
        throw new Error(`could not send ${token}`);
      },
      "no connection",
    ],
  ])("ends red after %s without quoting it", async (_, answer, reason) => {
    const { lines, marked } = await asked(answer);
    expect(marked).toHaveLength(questions.length);
    for (const line of marked) expect(line).toMatch(new RegExp(`^::error::.*: ${reason}\\.$`, "u"));
    expect(lines.join("\n")).not.toContain(token);
  });

  it("asks nobody without a token, for another environment or for another list", async () => {
    const fetchImpl = () => {
      throw new Error("asked");
    };
    const wanted = { list: "api-hosts", environment: "staging", token, fetchImpl };
    expect(await askPrometheus({ ...wanted, token: "" })).toEqual([
      expect.stringMatching(/^::error::.*no query token/u),
    ]);
    await expect(askPrometheus({ ...wanted, environment: "https://example.com" })).rejects.toThrow("Usage");
    await expect(askPrometheus({ ...wanted, list: "toString" })).rejects.toThrow("Usage");
  });

  it("asks for the name the native host reports by", () => {
    const main = readFileSync(resolve("deployables/platform-api/native/src/main.rs"), "utf8");
    expect(main).toContain(`chase_sets_observability::init("${nativeApi}"`);
    const observe = readFileSync(resolve("deployables/platform-api/native/src/observe.rs"), "utf8");
    for (const { metric } of lists["api-relays"].questions) expect(observe).toContain(`.u64_counter("${metric}")`);
    const worker = readFileSync(resolve("deployables/platform-worker/native/src/projections/telemetry.rs"), "utf8");
    expect(worker).toContain(`const SERVICE: &str = "${nativeWorker}";`);
  });

  it("is started by hand, on main, with nothing to fill in but two choices", () => {
    const workflow = parse(readFileSync(resolve(".github/workflows/prometheus-questions.yml"), "utf8"));
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    const { inputs } = workflow.on.workflow_dispatch;
    expect(Object.keys(inputs)).toEqual(["environment", "questions"]);
    expect(inputs.environment).toMatchObject({ type: "choice", options: ["staging", "production"] });
    expect(inputs.questions).toMatchObject({ type: "choice", options: Object.keys(lists) });
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["ask"]);
    expect(workflow.jobs.ask.if).toContain("github.ref == 'refs/heads/main'");
    for (const { run } of workflow.jobs.ask.steps) expect(run ?? "").not.toContain("${{");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { nativeApiSeries, nativeService, queryOf, questions } from "./native-api-series.mjs";

const token = "a-token-nobody-may-see";

/** Prometheus as a function from the question's place in the list to its rows. */
async function asked(answer, environment = "staging") {
  const seen = [];
  const said = await nativeApiSeries({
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
  return { ...said, seen };
}

describe("the series of the API's two hosts", () => {
  it("prints names, label values and counts", async () => {
    const { answered, lines } = await asked((place) =>
      place < 2
        ? [
            [{ service_name: nativeService }, 3],
            [{ service_name: "platform-api" }, 12],
          ]
        : [[{ service_name: nativeService, status_class: "2xx", outcome: "satisfied", route: "/hidden" }, 41.6]],
    );
    expect(answered).toBe(true);
    expect(lines).toEqual([
      "The API's two hosts in staging, the last hour:",
      "Series of requests (chase_sets_http_server_requests_total): platform-api 12, platform-api-native 3.",
      "Series of freshness checks (chase_sets_projection_freshness_evaluations_total): platform-api 12, platform-api-native 3.",
      "Requests by status (chase_sets_http_server_requests_total): platform-api-native 2xx 42.",
      "Freshness checks by outcome (chase_sets_projection_freshness_evaluations_total): platform-api-native satisfied 42.",
    ]);
  });

  it.each([
    ["staging", "https://prometheus.staging.chasesets.com"],
    ["production", "https://prometheus.chasesets.com"],
  ])("asks only the listed questions, and only %s's own host", async (environment, origin) => {
    const { seen } = await asked(() => [], environment);
    expect(seen.map(({ url }) => url.searchParams.get("query"))).toEqual(
      questions.map((question) => queryOf(question, environment)),
    );
    for (const { url, init } of seen) {
      expect(url.origin).toBe(origin);
      expect(url.pathname).toBe("/api/v1/query");
      expect(String(url)).not.toContain(token);
      expect(init).toMatchObject({ redirect: "error" });
      expect(init.method).toBeUndefined();
    }
    expect(queryOf(questions[0], environment)).toBe(
      `count by (service_name) (count_over_time(chase_sets_http_server_requests_total{service_name=~"platform-api|platform-api-native",deployment_environment="${environment}"}[1h]))`,
    );
  });

  it("warns when the native host has none, which is still an answer", async () => {
    const { answered, lines } = await asked(() => [[{ service_name: "platform-api" }, 7]]);
    expect(answered).toBe(true);
    expect(lines.filter((line) => line.startsWith("::warning::"))).toHaveLength(2);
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
  ])("fails after %s without quoting it", async (_, answer, reason) => {
    const { answered, lines } = await asked(answer);
    expect(answered).toBe(false);
    expect(lines.filter((line) => line.startsWith("::error::") && line.endsWith(`: ${reason}.`))).toHaveLength(
      questions.length,
    );
    expect(lines.join("\n")).not.toContain(token);
  });

  it("asks nobody without a token or for another environment", async () => {
    const fetchImpl = () => {
      throw new Error("asked");
    };
    expect(await nativeApiSeries({ environment: "staging", token: "", fetchImpl })).toMatchObject({ answered: false });
    await expect(nativeApiSeries({ environment: "https://example.com", token, fetchImpl })).rejects.toThrow("Usage");
  });

  it("asks for the name the native host reports by", () => {
    const main = readFileSync(resolve("deployables/platform-api/native/src/main.rs"), "utf8");
    expect(main).toContain(`chase_sets_observability::init("${nativeService}"`);
  });

  it("is started by hand, on main, with nothing to fill in but the environment", () => {
    const workflow = parse(readFileSync(resolve(".github/workflows/native-api-series.yml"), "utf8"));
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(Object.keys(workflow.on.workflow_dispatch.inputs)).toEqual(["environment"]);
    expect(workflow.on.workflow_dispatch.inputs.environment).toMatchObject({
      type: "choice",
      options: ["staging", "production"],
    });
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["series"]);
    expect(workflow.jobs.series.if).toContain("github.ref == 'refs/heads/main'");
    for (const { run } of workflow.jobs.series.steps) expect(run ?? "").not.toContain("${{");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { nativeApiSeries, nativeService, seriesQuery } from "./native-api-series.mjs";

const token = "a-token-nobody-may-see";
const requests = "chase_sets_http_server_requests_total";
const freshness = "chase_sets_projection_freshness_evaluations_total";

/** Prometheus as a function from the metric asked for to the number of series of each service. */
function asked(answer, environment = "staging") {
  const seen = [];
  let pauses = 0;
  const lines = nativeApiSeries({
    environment,
    token,
    pause: async () => {
      pauses += 1;
    },
    fetchImpl: async (url, init) => {
      const query = url.searchParams.get("query");
      seen.push({ url: String(url), query, init });
      const counts = answer(query.includes(requests) ? requests : freshness, pauses);
      if (counts instanceof Response) return counts;
      const result = Object.entries(counts).map(([service_name, count]) => ({
        metric: { service_name },
        value: [0, String(count)],
      }));
      return Response.json({ status: "success", data: { resultType: "vector", result } });
    },
  });
  return lines.then((told) => ({ told, seen, pauses }));
}

describe("the native API's series after a release", () => {
  it("tells the counts of both hosts, and nothing else when they are there", async () => {
    const { told, seen, pauses } = await asked(() => ({ "platform-api": 12, [nativeService]: 3 }));
    expect(told).toEqual([
      `Series of requests in the last hour (${requests}): platform-api 12, platform-api-native 3.`,
      `Series of freshness of reads in the last hour (${freshness}): platform-api 12, platform-api-native 3.`,
    ]);
    expect(pauses).toBe(0);
    expect(seen.map(({ query }) => query)).toEqual([
      seriesQuery(requests, "staging"),
      seriesQuery(freshness, "staging"),
    ]);
    for (const { url, init } of seen) {
      expect(url).toMatch(/^https:\/\/prometheus\.staging\.chasesets\.com\/api\/v1\/query\?/u);
      expect(url).not.toContain(token);
      expect(init.redirect).toBe("error");
      expect(init.method ?? "GET").toBe("GET");
    }
  });

  it("asks again only for what is missing", async () => {
    const { told, seen, pauses } = await asked((metric, waits) =>
      metric === requests || waits > 0 ? { [nativeService]: 1 } : {},
    );
    expect(told.join(" ")).not.toContain("::");
    expect(pauses).toBe(1);
    expect(seen.map(({ query }) => query.includes(requests))).toEqual([true, false, false]);
  });

  it("warns when the native host has none, and only mentions a quiet hour in production", async () => {
    const none = () => ({ "platform-api": 7 });
    const staging = await asked(none);
    expect(staging.pauses).toBe(3);
    expect(staging.told.filter((line) => line.startsWith("::warning::"))).toHaveLength(2);
    const production = await asked(none, "production");
    expect(production.seen[0].url).toMatch(/^https:\/\/prometheus\.chasesets\.com\//u);
    expect(production.told.map((line) => line.match(/^::(\w+)::/u)?.[1])).toEqual([
      undefined,
      "warning",
      undefined,
      "notice",
    ]);
  });

  it.each([
    ["a refusal", () => new Response(token, { status: 401 }), "HTTP 401"],
    ["an answer that is no result", () => Response.json({ status: "error", error: token }), "no usable answer"],
    [
      "no connection",
      () => {
        throw new Error(`could not send ${token}`);
      },
      "no connection",
    ],
  ])("says that it could not ask after %s, without the token", async (_, answer, reason) => {
    const { told } = await asked(answer);
    expect(told).toHaveLength(2);
    for (const line of told) {
      expect(line).toMatch(/^::warning::/u);
      expect(line).toContain(`: ${reason}.`);
      expect(line).not.toContain(token);
    }
  });

  it("asks nobody without a token", async () => {
    const fetchImpl = () => {
      throw new Error("asked");
    };
    const told = await nativeApiSeries({ environment: "staging", token: "", fetchImpl });
    expect(told).toEqual([expect.stringMatching(/^::warning::.*no query token/u)]);
  });

  it("is the name the native host reports by", () => {
    const main = readFileSync(resolve("deployables/platform-api/native/src/main.rs"), "utf8");
    expect(main).toContain(`chase_sets_observability::init("${nativeService}"`);
  });

  it.each(["staging", "production"])("never fails a release to %s", (environment) => {
    const { jobs } = parse(readFileSync(resolve(".github/workflows/platform-production.yml"), "utf8"));
    const steps = jobs[`deploy-${environment}`].steps.filter(({ run }) => run?.includes("native-api-series.mjs"));
    expect(steps).toHaveLength(1);
    expect(steps[0]["continue-on-error"]).toBe(true);
    expect(steps[0]["timeout-minutes"]).toBeLessThanOrEqual(5);
    expect(steps[0].run.trimEnd()).toMatch(new RegExp(`native-api-series\\.mjs" ${environment}$`, "u"));
  });
});

import { describe, expect, it, vi } from "vitest";
import { smokeDiscoverySuggestionCutover } from "./discovery-suggestion-cutover-smoke.mjs";

const options = {
  incumbent: "http://127.0.0.1:18080",
  candidate: "http://127.0.0.1:18081",
  query: "ember & ash",
  expectedSlug: "ember",
  setCodeQuery: "ember 4/102",
  setCodeExpectedSlug: "ember",
};
const path = "/api/marketplace/items/suggest";
const neighbor = "/api/marketplace/items/bulk-cart-preview";
const rows = [
  { catalogItemId: "item-1", category: null, slug: "ember", subtitle: null, title: "Ember" },
  { catalogItemId: "item-2", category: "Cards", slug: "ash", subtitle: "First edition", title: "Ash" },
];

function fixture(override = () => undefined) {
  return vi.fn(async (url, init) => {
    const side = url.origin === options.incumbent ? "incumbent" : "candidate";
    const result = override(side, url, init);
    if (result !== undefined) return result;
    if (side === "incumbent" && url.pathname === "/api/health/live") return new Response("ok");
    if (side === "candidate" && url.pathname === "/health/ready") return new Response("ready");
    if (url.pathname === neighbor) {
      expect(url.searchParams.get("search")).toBe(options.query);
      return side === "incumbent"
        ? Response.json({ lines: [], skippedItems: [] })
        : new Response("not found", { status: 404 });
    }
    expect(url.pathname).toBe(path);
    if (init.method === "HEAD") return new Response(null, { headers: { "content-type": "application/json" } });
    expect(init.method).toBe("GET");
    const query = /(?:^|&)q=([^&]*)/.exec(url.search.slice(1))?.[1];
    const q = query === undefined ? null : new URLSearchParams(`q=${query}`).get("q");
    const items =
      q === " " ? [] : q === options.setCodeQuery || url.searchParams.has("limit") ? rows.slice(0, 1) : rows;
    return Response.json({ items, count: items.length });
  });
}

describe("pre-switch Discovery suggestion smoke", () => {
  it("uses both ports, never follows redirects, and exercises the header query, blank, HEAD and boundaries", async () => {
    const fetcher = fixture();
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).resolves.toBe(2);
    expect(
      fetcher.mock.calls.map(([url, init]) => [
        url.port,
        url.pathname,
        url.searchParams.get("q"),
        url.searchParams.get("limit"),
        init.method,
      ]),
    ).toEqual([
      ["18080", "/api/health/live", null, null, "GET"],
      ["18081", "/health/ready", null, null, "GET"],
      ["18080", path, options.query, null, "GET"],
      ["18081", path, options.query, null, "GET"],
      ["18080", path, options.query, "1", "GET"],
      ["18080", path, " ", null, "GET"],
      ["18080", path, " ", null, "GET"],
      ["18080", path, options.query, null, "HEAD"],
      ["18081", path, options.query, "1", "GET"],
      ["18081", path, " ", null, "GET"],
      ["18081", path, " ", null, "GET"],
      ["18081", path, options.query, null, "HEAD"],
      ["18080", neighbor, null, null, "GET"],
      ["18081", neighbor, null, null, "GET"],
      ["18080", path, options.setCodeQuery, null, "GET"],
      ["18081", path, options.setCodeQuery, null, "GET"],
    ]);
    expect(
      fetcher.mock.calls.every(([, init]) => init.redirect === "error" && init.signal instanceof AbortSignal),
    ).toBe(true);
    expect(fetcher.mock.calls.every(([, init]) => init.headers === undefined)).toBe(true);
    const rawQueries = fetcher.mock.calls.map(([url]) => url.search).filter((query) => query.startsWith("?%71=%20&"));
    expect(rawQueries).toEqual(["?%71=%20&q=ember+%26+ash&q=+", "?%71=%20&q=ember+%26+ash&q=+"]);
  });

  it("can disclose only fresh trace identities and fixed request labels for collector readback", async () => {
    const fetcher = fixture();
    const recordTrace = vi.fn();
    await expect(smokeDiscoverySuggestionCutover({ ...options, recordTrace }, fetcher)).resolves.toBe(2);
    const readCalls = fetcher.mock.calls.filter(([url]) => url.pathname === path);
    expect(readCalls).toHaveLength(12);
    expect(recordTrace).toHaveBeenCalledTimes(readCalls.length);
    const traceIds = new Set();
    for (const [index, [url, init]] of readCalls.entries()) {
      expect(Object.keys(init.headers)).toEqual(["traceparent"]);
      const traceId = /^00-([0-9a-f]{32})-[0-9a-f]{16}-01$/.exec(init.headers.traceparent)?.[1];
      expect(traceId).toBeDefined();
      traceIds.add(traceId);
      const [receipt] = recordTrace.mock.calls[index];
      expect(receipt).toEqual({
        label: expect.stringMatching(url.origin === options.candidate ? /^Candidate / : /^Incumbent /),
        method: init.method,
        traceId,
      });
      expect(JSON.stringify(receipt)).not.toContain(options.query);
    }
    expect(traceIds.size).toBe(readCalls.length);
    expect(fetcher.mock.calls.filter(([url]) => url.pathname !== path).every(([, init]) => !init.headers)).toBe(true);
  });

  it.each(["https://example.com:8080", "http://127.0.0.2:18081", "http://127.0.0.1:18081/path", options.incumbent])(
    "refuses an invalid or duplicate origin before contacting either port: %s",
    async (candidate) => {
      const fetcher = fixture();
      await expect(smokeDiscoverySuggestionCutover({ ...options, candidate }, fetcher)).rejects.toThrow(/loopback/);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );

  it("refuses an empty or miswired baseline even if the suggested result would match", async () => {
    await expect(smokeDiscoverySuggestionCutover({ ...options, expectedSlug: "missing" }, fixture())).rejects.toThrow(
      /known result was absent/,
    );
    const miswired = fixture((side, url) =>
      side === "incumbent" && url.pathname === "/api/health/live" ? new Response(null, { status: 404 }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, miswired)).rejects.toThrow(/Incumbent platform API liveness/);
  });

  it("detects rank drift without printing the response or query", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("q") === options.query
        ? Response.json({ items: rows.toReversed(), count: rows.length })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /^Suggestion fields or rank differ\.$/,
    );
  });

  it("refuses a nonempty HEAD body and failure details are sanitized", async () => {
    const fetcher = fixture((side, _url, init) =>
      side === "candidate" && init.method === "HEAD" ? Response.json({ unsafeOutputMarker: true }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(/^Candidate HEAD failed\.$/);
  });

  it("refuses a candidate that ignores limit, even if default ranks match", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("limit") === "1"
        ? Response.json({ items: rows, count: 2 })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(/^Candidate limit/);
  });

  it.each(["incumbent", "candidate"])("refuses changed query precedence on the %s", async (badSide) => {
    const fetcher = fixture((side, url) =>
      side === badSide && url.search.startsWith("?%71=%20&") ? Response.json({ items: [], count: 0 }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /query precedence did not preserve the first literal search/,
    );
  });

  it.each([
    { setCodeQuery: undefined },
    { setCodeQuery: "ember K" },
    { setCodeQuery: "B2 4/102" },
    { setCodeExpectedSlug: " " },
  ])("requires a structured set-code input and expected result before contacting either side: %j", async (override) => {
    const fetcher = fixture();
    await expect(smokeDiscoverySuggestionCutover({ ...options, ...override }, fetcher)).rejects.toThrow(
      /alphabetic set code with collector number/,
    );
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("detects set-code result drift even when the plain text search agrees", async () => {
    const fetcher = fixture((side, url) =>
      side === "candidate" && url.searchParams.get("q") === options.setCodeQuery
        ? Response.json({ items: [], count: 0 })
        : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /^Set-code suggestion fields or rank differ\.$/,
    );
    await expect(
      smokeDiscoverySuggestionCutover({ ...options, setCodeExpectedSlug: "missing" }, fixture()),
    ).rejects.toThrow(/known set-code result was absent/);
  });

  it("requires a query that distinguishes honoring the limit from ignoring it", async () => {
    const fetcher = fixture((_side, url) =>
      url.pathname === path ? Response.json({ items: rows.slice(0, 1), count: 1 }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(
      /at least two incumbent suggestions/,
    );
  });

  it.each(["incumbent", "candidate"])("refuses a bad neighboring-route response from the %s", async (badSide) => {
    const fetcher = fixture((side, url) =>
      side === badSide && url.pathname === neighbor ? Response.json({ unexpected: true }) : undefined,
    );
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).rejects.toThrow(/neighboring route failed/);
  });
});

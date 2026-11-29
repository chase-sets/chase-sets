import { describe, expect, it, vi } from "vitest";
import { smokeDiscoverySuggestionCutover } from "./discovery-suggestion-cutover-smoke.mjs";

const options = {
  incumbent: "http://127.0.0.1:18080",
  candidate: "http://127.0.0.1:18081",
  query: "ember & ash",
  expectedSlug: "ember",
};
const path = "/api/marketplace/items/suggest";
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
    if (side === "candidate" && url.pathname === "/api/marketplace/items/bulk-cart-preview") {
      return new Response("not found", { status: 404 });
    }
    expect(url.pathname).toBe(path);
    if (init.method === "HEAD") return new Response(null, { headers: { "content-type": "application/json" } });
    expect(init.method).toBe("GET");
    const items = url.searchParams.get("q") === " " ? [] : rows;
    return Response.json({ items, count: items.length });
  });
}

describe("pre-switch Discovery suggestion smoke", () => {
  it("uses both ports, never follows redirects, and exercises the header query, blank, HEAD and boundaries", async () => {
    const fetcher = fixture();
    await expect(smokeDiscoverySuggestionCutover(options, fetcher)).resolves.toBe(2);
    expect(
      fetcher.mock.calls.map(([url, init]) => [url.port, url.pathname, url.searchParams.get("q"), init.method]),
    ).toEqual([
      ["18080", "/api/health/live", null, "GET"],
      ["18081", "/health/ready", null, "GET"],
      ["18080", path, options.query, "GET"],
      ["18081", path, options.query, "GET"],
      ["18080", path, " ", "GET"],
      ["18080", path, options.query, "HEAD"],
      ["18081", path, " ", "GET"],
      ["18081", path, options.query, "HEAD"],
      ["18081", "/api/marketplace/items/bulk-cart-preview", null, "GET"],
    ]);
    expect(
      fetcher.mock.calls.every(([, init]) => init.redirect === "error" && init.signal instanceof AbortSignal),
    ).toBe(true);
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
});

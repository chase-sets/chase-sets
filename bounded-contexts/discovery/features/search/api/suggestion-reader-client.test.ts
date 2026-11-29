import { describe, expect, it, vi } from "vitest";
import { createDiscoverySuggestionReader } from "./suggestion-reader-client";

const origin = "http://discovery-reader.invalid:8080";
const first = { catalogItemId: "cat_first", title: "First", subtitle: null, slug: "first", category: "Cards" };
const second = { catalogItemId: "cat_second", title: "Second", subtitle: "2/20", slug: "second", category: null };

describe("Discovery suggestion reader transport", () => {
  it("sends only canonical query fields and preserves the ordered public result shape", async () => {
    const send = vi.fn(async (_request: Request) =>
      Response.json({ items: [{ ...second, internalDetail: "private" }, first], count: 2 }),
    );
    const read = createDiscoverySuggestionReader(origin, send);
    const query = "mew 2/20&limit=1+猫#";
    await expect(read(query, Number.parseInt("1000000000000000000000", 10))).resolves.toEqual([second, first]);
    expect(send).toHaveBeenCalledTimes(1);
    const request = send.mock.calls[0]![0];
    const url = new URL(request.url);
    expect([url.origin, url.pathname, url.hash]).toEqual([origin, "/api/marketplace/items/suggest", ""]);
    expect([...url.searchParams]).toEqual([
      ["q", query],
      ["limit", "8"],
    ]);
    expect([request.method, request.credentials, request.redirect]).toEqual(["GET", "omit", "error"]);
    expect([...request.headers]).toEqual([["accept", "application/json"]]);
  });

  it.each([
    [undefined, "8"],
    [Number.POSITIVE_INFINITY, "8"],
    [0, "1"],
    [-4, "1"],
    [Number.parseInt("2junk", 10), "2"],
  ])("serializes the incumbent's effective limit for %s", async (limit, expected) => {
    const send = vi.fn(async (_request: Request) => Response.json({ items: [], count: 0 }));
    await expect(createDiscoverySuggestionReader(origin, send)("none found", limit)).resolves.toEqual([]);
    expect(new URL(send.mock.calls[0]![0].url).searchParams.get("limit")).toBe(expected);
  });

  it.each([
    "not a URL",
    "file:///path",
    "http://user:password@discovery-reader.invalid",
    `${origin}/other-path`,
    `${origin}/?query=1`,
    `${origin}/#fragment`,
  ])("refuses a non-origin destination: %s", (destination) => {
    const send = vi.fn();
    expect(() => createDiscoverySuggestionReader(destination, send)).toThrow(
      "Invalid Discovery suggestion reader origin",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    () => Response.json({ items: [first], count: 2 }),
    () => Response.json({ items: [first, second], count: 2 }),
    () => Response.json({ items: [{ ...first, title: 42 }], count: 1 }),
    () => Response.json({ items: [first], count: 1 }, { status: 503 }),
    () => new Response(JSON.stringify({ items: [], count: 0 }), { headers: { "content-type": "text/plain" } }),
    () => new Response("private upstream diagnostic", { headers: { "content-type": "application/json" } }),
    () => {
      throw new Error("private transport diagnostic");
    },
  ])("does not turn an unusable candidate reply into a success or expose its details", async (reply) => {
    const send = vi.fn(async () => reply());
    await expect(createDiscoverySuggestionReader(origin, send)("mew", 1)).rejects.toThrow(
      /^Discovery suggestion reader returned no usable response$/,
    );
    expect(send).toHaveBeenCalledTimes(1);
  });
});

import { once } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createDiscoverySuggestionReader } from "./suggestion-reader-client";

const origin = "http://discovery-reader.invalid:8080";
const timeoutMs = 5_000;
const unusableResponse = /^Discovery suggestion reader returned no usable response$/;
const first = {
  catalogItemId: "cat_first",
  title: "First",
  subtitle: null,
  slug: "first",
  category: "Cards",
  cardVariant: "Foil",
};
const second = {
  catalogItemId: "cat_second",
  title: "Second",
  subtitle: "2/20",
  slug: "second",
  category: null,
  cardVariant: null,
};

describe("Discovery suggestion reader transport", () => {
  it("sends only canonical query fields and preserves the ordered public result shape", async () => {
    const send = vi.fn(async (_request: Request) =>
      Response.json({ items: [{ ...second, internalDetail: "private" }, first], count: 2 }),
    );
    const read = createDiscoverySuggestionReader(origin, send, timeoutMs);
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
    await expect(createDiscoverySuggestionReader(origin, send, timeoutMs)("none found", limit)).resolves.toEqual([]);
    expect(new URL(send.mock.calls[0]![0].url).searchParams.get("limit")).toBe(expected);
  });

  it("reads a reply from before the printing existed as an item without one", async () => {
    const { cardVariant: _printing, ...earlier } = first;
    const read = createDiscoverySuggestionReader(
      origin,
      async () => Response.json({ items: [earlier], count: 1 }),
      timeoutMs,
    );
    await expect(read("first", 1)).resolves.toEqual([{ ...first, cardVariant: null }]);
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
    expect(() => createDiscoverySuggestionReader(destination, send, timeoutMs)).toThrow(
      "Invalid Discovery suggestion reader origin",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([0, -1, 0.5, Infinity, NaN, 10_000, 15_000])("refuses timeout %s before contacting the reader", (value) => {
    const send = vi.fn();
    expect(() => createDiscoverySuggestionReader(origin, send, value)).toThrow(
      "Invalid Discovery suggestion reader timeout",
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("does not start the upstream request if the caller already cancelled", async () => {
    const send = vi.fn();
    const signal = AbortSignal.abort(new Error("private caller diagnostic"));
    await expect(createDiscoverySuggestionReader(origin, send, timeoutMs)("mew", 1, { signal })).rejects.toThrow(
      unusableResponse,
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each([false, true])("bounds a loopback response with headers sent: %s", async (streamBody) => {
    let requests = 0;
    const server = createServer((_request, response) => {
      requests++;
      if (streamBody) {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"items":');
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an IPv4 loopback test server");
      let receivedHeaders = false;
      const send = vi.fn(async (request: Request) => {
        const response = await fetch(request);
        receivedHeaders = true;
        return response;
      });
      const read = createDiscoverySuggestionReader(`http://127.0.0.1:${address.port}`, send, 1_500);
      await expect(read("mew", 1)).rejects.toThrow(unusableResponse);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0]?.[0].signal.reason).toMatchObject({ name: "TimeoutError" });
      expect(requests).toBe(1);
      expect(receivedHeaders).toBe(streamBody);
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });

  it.each([
    () => Response.json({ items: [first], count: 2 }),
    () => Response.json({ items: [first, second], count: 2 }),
    () => Response.json({ items: [{ ...first, title: 42 }], count: 1 }),
    () => Response.json({ items: [{ ...first, cardVariant: 42 }], count: 1 }),
    () => Response.json({ items: [first], count: 1 }, { status: 503 }),
    () => new Response(JSON.stringify({ items: [], count: 0 }), { headers: { "content-type": "text/plain" } }),
    () => new Response("private upstream diagnostic", { headers: { "content-type": "application/json" } }),
    () => {
      throw new Error("private transport diagnostic");
    },
  ])("does not turn an unusable candidate reply into a success or expose its details", async (reply) => {
    const send = vi.fn(async () => reply());
    await expect(createDiscoverySuggestionReader(origin, send, timeoutMs)("mew", 1)).rejects.toThrow(unusableResponse);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

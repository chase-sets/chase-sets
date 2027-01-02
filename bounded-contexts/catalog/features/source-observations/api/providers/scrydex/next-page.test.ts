import { describe, expect, it, vi } from "vitest";
import type { ProviderUsageEstimate } from "../../provider-adapters/provider-adapter";
import { ProviderAdapterRegistry } from "../../provider-adapters/registry";
import { createScrydexOnePieceProviderAdapter } from "./adapter";

function continuation(nextPage: string) {
  const fetch = vi.fn<typeof globalThis.fetch>(
    async (): Promise<Response> =>
      Response.json(fetch.mock.calls.length === 1 ? { data: [], next_page: nextPage } : { data: [] }),
  );
  const registry = new ProviderAdapterRegistry([
    createScrydexOnePieceProviderAdapter({
      credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
      baseUrl: "https://synthetic-onepiece.invalid/onepiece/v1",
      lorcanaBaseUrl: "https://synthetic-lorcana.invalid/lorcana/v1",
      fetch,
    }),
  ]);
  const work = () =>
    registry.require("scrydex").listOptions({
      unitKey: "scrydex:lorcana:single-card:source-observation-import",
      optionKind: "cards",
      parentValues: { expansionId: "synthetic-one", language: "en" },
    });
  return { fetch, work };
}

describe("the next page of a Scrydex list", () => {
  it.each([
    "https://synthetic-untrusted.invalid/lorcana/v1/cards?page=2&token=synthetic-token",
    "//synthetic-untrusted.invalid/lorcana/v1/cards?page=2",
    "https://synthetic-onepiece.invalid/lorcana/v1/cards?page=2",
    "http://synthetic-lorcana.invalid/lorcana/v1/cards?page=2",
    "https://synthetic-lorcana.invalid:8443/lorcana/v1/cards?page=2",
    "https://synthetic-user:synthetic-password@synthetic-lorcana.invalid/lorcana/v1/cards?page=2",
    "blob:https://synthetic-lorcana.invalid/lorcana/v1/cards?page=2",
    "https://",
  ])("is not asked for at %s", async (nextPage) => {
    const { fetch, work } = continuation(nextPage);
    await expect(work()).rejects.toThrow(/^Scrydex gave an address for the next page that is not its own\.$/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetch.mock.calls[0]?.[0])).origin).toBe("https://synthetic-lorcana.invalid");
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("X-Api-Key")).toBe("synthetic-key");
  });

  it.each(["cards?page=2", "/lorcana/v1/cards?page=2", "https://synthetic-lorcana.invalid/lorcana/v1/cards?page=2"])(
    "is asked for at %s",
    async (nextPage) => {
      const { fetch, work } = continuation(nextPage);
      await work();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[1]?.[0]).toBe("https://synthetic-lorcana.invalid/lorcana/v1/cards?page=2");
    },
  );

  it("is not looked for where a redirect points", async () => {
    const { fetch, work } = continuation("cards?page=2");
    fetch.mockImplementation(
      async () => new Response(null, { status: 302, headers: { location: "https://synthetic-untrusted.invalid/" } }),
    );
    await expect(work()).rejects.toThrow("Scrydex request failed with HTTP 302; provider response body is redacted.");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });
});

describe("the requests of one Scrydex import", () => {
  const sets = "https://synthetic-onepiece.invalid/onepiece/v1/expansions";
  const unitKeys = {
    cards: "scrydex:one-piece:single-card:source-observation-import",
    sealed: "scrydex:one-piece:sealed-product:source-observation-import",
    set: "scrydex:one-piece:set:reference-data",
  };
  const scopeKeys = { cards: "expansion", sealed: "expansion", set: "set" };

  /** An import that was planned with so many requests, and what Scrydex answers to each of them. */
  function importing(
    kind: keyof typeof unitKeys,
    planned: number | null,
    answer: (url: URL, asked: number) => Response,
  ) {
    const fetch = vi.fn<typeof globalThis.fetch>(
      async (url): Promise<Response> => answer(new URL(String(url)), fetch.mock.calls.length),
    );
    const beforeRequest = vi.fn(async () => undefined);
    const adapter = createScrydexOnePieceProviderAdapter({
      credentials: { apiKey: "synthetic-key", teamId: "synthetic-team" },
      baseUrl: "https://synthetic-onepiece.invalid/onepiece/v1",
      fetch,
    });
    const work = async () => {
      const scope = { unitKey: unitKeys[kind], scopeKey: scopeKeys[kind], values: { expansionId: "OP-01" } };
      const plan = {
        ...(await adapter.planImport(scope)),
        usageEstimate: { estimatedRequestCount: planned } as ProviderUsageEstimate,
      };
      fetch.mockClear();
      const payloads = [];
      for await (const payload of adapter.fetchPayloads(plan, { beforeRequest })) {
        payloads.push(payload);
      }
      return payloads;
    };
    return { fetch, beforeRequest, work };
  }

  // None of these answers says how much there is.
  const endless = (kind: "cards" | "sealed") => (_url: URL, asked: number) =>
    Response.json({
      data: [{ id: `${kind}-${asked}`, name: "Synthetic" }],
      next_page: `${kind}?page=${asked + 1}`,
    });

  it.each([
    ["cards", 1, 6],
    ["cards", 3, 8],
    ["sealed", 2, 7],
    ["cards", null, 20],
  ] as const)("end for %s planned with %s after %s", async (kind, planned, most) => {
    const { fetch, beforeRequest, work } = importing(kind, planned, endless(kind));
    await expect(work()).rejects.toThrow(
      `Scrydex has more pages than were planned. It was asked ${most} times and is not asked again.`,
    );
    expect(fetch).toHaveBeenCalledTimes(most);
    expect(beforeRequest).toHaveBeenCalledTimes(most);
  });

  it.each([
    ["the same page", (_first: string) => "cards?page=2", 2],
    ["the first page", (first: string) => first, 2],
    [
      "the first page, its words in another order",
      (first: string) => {
        const url = new URL(first);
        return `${url.origin}${url.pathname}?${[...url.searchParams]
          .reverse()
          .map((pair) => new URLSearchParams([pair]))
          .join("&")}#top`;
      },
      2,
    ],
  ])("do not go back to %s", async (_name, back, times) => {
    const { fetch, work } = importing("cards", 9, (_url, asked) =>
      Response.json({
        data: [{ id: `card-${asked}` }],
        next_page: asked === 1 ? "cards?page=2" : back(String(fetch.mock.calls[0]?.[0])),
      }),
    );
    await expect(work()).rejects.toThrow("Scrydex gave an address for the next page that was already asked for.");
    expect(fetch).toHaveBeenCalledTimes(times);
  });

  it("do not go back to a page before the last one", async () => {
    const { fetch, work } = importing("cards", 9, (_url, asked) =>
      Response.json({ data: [{ id: `card-${asked}` }], next_page: `cards?page=${asked < 4 ? asked + 1 : 2}` }),
    );
    await expect(work()).rejects.toThrow("Scrydex gave an address for the next page that was already asked for.");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("reach the last page of a set that is a little longer than its plan", async () => {
    const { fetch, work } = importing("sealed", 1, (_url, asked) =>
      Response.json({
        data: [{ id: `sealed-${asked}`, name: "Synthetic Booster Box" }],
        ...(asked < 6 ? { next_page: `sealed?page=${asked + 1}` } : {}),
      }),
    );
    expect(await work()).toHaveLength(6);
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("count the list of sets where a set's own page is missing", async () => {
    const { fetch, work } = importing("set", 1, (url, asked) =>
      asked === 1
        ? Response.json({ error: "missing" }, { status: 404 })
        : Response.json({
            data: [{ id: `other-${asked}`, name: "Other" }],
            next_page: `${url.origin}${url.pathname}?page=${asked}`,
          }),
    );
    await expect(work()).rejects.toThrow("It was asked 6 times and is not asked again.");
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(String(fetch.mock.calls[1]?.[0]).startsWith(`${sets}?`)).toBe(true);
  });
});

it("ends a list that says nothing of its length after 20 pages", async () => {
  const { fetch, work } = continuation("");
  fetch.mockImplementation(async () =>
    Response.json({ data: [], next_page: `cards?page=${fetch.mock.calls.length + 1}` }),
  );
  await expect(work()).rejects.toThrow("It was asked 20 times and is not asked again.");
  expect(fetch).toHaveBeenCalledTimes(20);
});

import { describe, expect, it, vi } from "vitest";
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

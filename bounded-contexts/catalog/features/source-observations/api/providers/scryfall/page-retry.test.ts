import { expect, it, vi } from "vitest";
import { ProviderAdapterRegistry } from "../../provider-adapters/registry";
import { createScryfallProviderAdapter } from "./adapter";

it("asks for a page again whose connection was lost, and for no page twice otherwise", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const secondPage = String(input).includes("page=2");
    if (secondPage && fetch.mock.calls.length === 2) {
      throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    }
    return Response.json({
      data: [{ id: secondPage ? "synthetic-two" : "synthetic-one", name: "Synthetic card" }],
      has_more: !secondPage,
      next_page: "https://api.scryfall.com/cards/search?page=2",
    });
  });
  const adapter = new ProviderAdapterRegistry([createScryfallProviderAdapter({ fetch })]).require("scryfall");
  const [unit] = await adapter.listIntegrationUnits();
  if (!unit) throw new Error("Missing Scryfall unit");
  const plan = await adapter.planImport({ unitKey: unit.unitKey, scopeKey: "set", values: { setCode: "tsp" } });
  const payloads = [];
  for await (const payload of adapter.fetchPayloads(plan)) payloads.push(payload);
  expect(payloads).toHaveLength(2);
  expect(fetch).toHaveBeenCalledTimes(3);
});

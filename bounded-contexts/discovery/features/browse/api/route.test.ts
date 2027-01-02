import { describe, expect, it, vi } from "vitest";
import { discoveryBrowseRoutes } from "./route";
import type { DiscoveryBrowseServices } from "./runtime";
import type { DiscoveryBrowseSetPageRow } from "../read-model/queries";
import type { DiscoverySetSummary } from "../read-model/set-directory";

function services(result: DiscoveryBrowseSetPageRow | null) {
  return {
    getSetBySlug: vi.fn(async () => result),
    listSets: vi.fn(async () => [SET_SUMMARY]),
  } satisfies DiscoveryBrowseServices;
}

const SET_SUMMARY: DiscoverySetSummary = {
  reference_record_id: "ref_1",
  type_key: "expansion",
  slug: "surging-sparks",
  name: "Surging Sparks",
  code: "sv08",
  game: { id: "ref_game", key: "pokemon-tcg", name: "Pokémon TCG", logo: null },
  series: "Scarlet & Violet",
  release_date: "2024-11-08",
  item_count: 3,
  for_sale_count: 1,
  release_id: null,
  logo: { url: "https://assets.test/logo.webp", width: 640, height: 231 },
  symbol: null,
};

const SET_PAGE: DiscoveryBrowseSetPageRow = {
  reference_record_id: "ref_1",
  type_key: "expansion",
  key: "surging-sparks",
  slug: "surging-sparks",
  name: "Surging Sparks",
  code: "sv08",
  game: "Pokémon TCG",
  logo: { url: "https://assets.test/logo.webp", width: 640, height: 231 },
  symbol: null,
  release_date: "2024-11-08",
  status: "active",
  item_count: 1,
  reference_card_count: 102,
  editions: [],
  release: null,
  sections: [],
  edition: null,
  items: [],
  updated_at: "2026-07-01T00:00:00.000Z",
};

describe("discovery browse set route", () => {
  it("lists every set for anybody to keep for a minute", async () => {
    const response = await discoveryBrowseRoutes(services(null)).request("/");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sets: [SET_SUMMARY] });
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60, stale-while-revalidate=300");
  });

  it("returns the set page for a known slug", async () => {
    const runtime = services(SET_PAGE);
    const response = await discoveryBrowseRoutes(runtime).request("/surging-sparks");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(SET_PAGE);
    expect(runtime.getSetBySlug).toHaveBeenCalledWith("surging-sparks", null);
  });

  it.each([
    ["?edition=1st-edition", "1st-edition"],
    ["?edition=", null],
  ])("asks for the edition of %s", async (query, edition) => {
    const runtime = services(SET_PAGE);
    await discoveryBrowseRoutes(runtime).request(`/base-set${query}`);

    expect(runtime.getSetBySlug).toHaveBeenCalledWith("base-set", edition);
  });

  it("serializes a null reference total distinctly from the cataloged count", async () => {
    const result = { ...SET_PAGE, item_count: 3, reference_card_count: null };
    const response = await discoveryBrowseRoutes(services(result)).request("/surging-sparks");

    expect(await response.json()).toMatchObject({ item_count: 3, reference_card_count: null });
  });

  it("returns not found for an unresolved slug", async () => {
    const response = await discoveryBrowseRoutes(services(null)).request("/missing-set");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found", message: "Set not found." } });
  });
});

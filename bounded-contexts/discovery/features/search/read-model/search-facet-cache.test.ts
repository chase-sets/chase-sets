import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";
import { createSearchFacetCache, type SearchFacets } from "./search-facet-cache";

const counts = (count: number): SearchFacets => ({ facets: [], category_counts: [{ slug: "singles", count }] });

describe("search facet cache", () => {
  it("counts once for requests that arrive together, and again only after the counts age", async () => {
    let time = 0;
    const cache = createSearchFacetCache({ freshMs: 60, staleMs: 600, now: () => time });
    let answer = (_value: SearchFacets) => {};
    const load = vi.fn(() => new Promise<SearchFacets>((resolve) => (answer = resolve)));

    const together = [cache.read("all", load), cache.read("all", load)];
    answer(counts(1));
    expect(await Promise.all(together)).toEqual([counts(1), counts(1)]);
    time = 59;
    expect(await cache.read("all", load)).toEqual(counts(1));
    expect(load).toHaveBeenCalledTimes(1);

    // Aged counts are answered at once while a single replacement is counted.
    time = 60;
    expect(await cache.read("all", load)).toEqual(counts(1));
    expect(await cache.read("all", load)).toEqual(counts(1));
    expect(load).toHaveBeenCalledTimes(2);
    answer(counts(2));
    await vi.waitFor(async () => expect(await cache.read("all", load)).toEqual(counts(2)));
    expect(load).toHaveBeenCalledTimes(2);

    // Counts nobody asked for in a long time are not answered.
    time = 660;
    const waited = cache.read("all", load);
    answer(counts(3));
    expect(await waited).toEqual(counts(3));
  });

  it("does not keep a failure, and keeps the last counts when a replacement fails", async () => {
    let time = 0;
    const cache = createSearchFacetCache({ freshMs: 60, staleMs: 600, now: () => time });
    const fail = async () => {
      throw new Error("database gone");
    };
    await expect(cache.read("all", fail)).rejects.toThrow("database gone");
    expect(await cache.read("all", async () => counts(1))).toEqual(counts(1));
    time = 60;
    expect(await cache.read("all", fail)).toEqual(counts(1));
    expect(await cache.read("all", fail)).toEqual(counts(1));
    time = 600;
    await expect(cache.read("all", fail)).rejects.toThrow("database gone");
  });

  it("keeps the keys read most recently", async () => {
    const cache = createSearchFacetCache({ maxEntries: 2 });
    const load = vi.fn(async () => counts(1));
    for (const key of ["a", "b", "a", "c", "a"]) await cache.read(key, load);
    expect(load).toHaveBeenCalledTimes(3);
    await cache.read("b", load);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it("shares counts between pages of one result set and never between different filters", async () => {
    const facetCache = createSearchFacetCache();
    let summaries = 0;
    const db: PgQueryable = {
      async query<Row>(sql: string): Promise<{ rows: Row[] }> {
        if (sql.includes("'field'::text AS kind")) summaries += 1;
        return { rows: [] };
      },
    };
    const search = (params: DiscoverySearchParams) =>
      searchDiscoveryItems(db, params, { queryVocabulary: { expansions: {} }, loadMarketSummaries: false, facetCache });

    await search({ limit: 24, includeTotal: true });
    await search({ limit: 3, sort: "newest", tag: undefined });
    expect(summaries).toBe(1);
    const different: DiscoverySearchParams[] = [
      { search: "pikachu" },
      { search: "charizard" },
      { category: "singles" },
      { categories: ["singles"] },
      { tag: "featured" },
      { language: "ja" },
      { status: "draft" },
      { marketActivity: "listings" },
      { priceMin: "5" },
      { priceMax: "5" },
      { inStock: true },
      { fieldFilters: [{ fieldId: "rarity", value: "rare" }] },
      { referenceFilters: [{ typeKey: "set", referenceId: "one" }] },
      { dimensionFilters: [{ dimensionId: "form", optionId: "raw" }] },
    ];
    for (const params of different) await search(params);
    expect(summaries).toBe(1 + different.length);
  });
});

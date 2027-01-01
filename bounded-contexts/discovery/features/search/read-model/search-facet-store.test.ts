import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";
import { createSearchFacetCache, type SearchFacetCache, type SearchFacets } from "./search-facet-cache";
import {
  answerUnfilteredCountsFromStore,
  countsEverySearchableItem,
  UNFILTERED_COUNTING_RULE,
} from "./search-facet-store";

const counts = (count: number): SearchFacets => ({
  facets: [
    { id: "rarity", kind: "field", label: "Rarity", values: [{ id: "rare", label: "Rare", count, selected: false }] },
  ],
  category_counts: [{ slug: "singles", count }],
});

const ALL = JSON.stringify([[["status", "active"]], false, null]);
const FILTERED = JSON.stringify([[["category", "singles"]], false, null]);
const STORE = "discovery_search_unfiltered_counts";

/** The one row of the table, with every statement sent. `row` is what a read finds. */
function storeDb(row?: unknown) {
  const sent: { sql: string; values: readonly unknown[] }[] = [];
  const store = { row, failReads: false, failWrites: false, sent };
  const db: PgQueryable = {
    async query<Row>(sql: string, values: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      sent.push({ sql, values });
      if (sql.startsWith("SELECT")) {
        if (store.failReads) throw new Error("cannot read the stored counts");
        return { rows: (store.row === undefined ? [] : [{ counts: store.row }]) as Row[] };
      }
      if (store.failWrites) throw new Error("cannot write the stored counts");
      store.row = JSON.parse(String(values[1]));
      return { rows: [] };
    },
  } as PgQueryable;
  return {
    db,
    store,
    reads: () => sent.filter(({ sql }) => sql.startsWith("SELECT")).length,
    writes: () => sent.filter(({ sql }) => sql.startsWith("INSERT")),
  };
}

/** A count that ends when the test says so. */
function count() {
  let answer = (_value: SearchFacets) => {};
  let fail = (_error: unknown) => {};
  const load = vi.fn(
    () =>
      new Promise<SearchFacets>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  return { load, answer: (value: SearchFacets) => answer(value), fail: (error: unknown) => fail(error) };
}

describe("stored counts of an unfiltered search", () => {
  it("answers a new process from the stored counts and counts once behind the answers", async () => {
    const { db, store, reads, writes } = storeDb(counts(1));
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db);
    const { load, answer } = count();

    expect(await Promise.all([cache.read(ALL, load), cache.read(ALL, load)])).toEqual([counts(1), counts(1)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(2);
    expect(writes()).toEqual([]);

    answer(counts(2));
    await vi.waitFor(() => expect(store.row).toEqual(counts(2)));
    expect(await cache.read(ALL, load)).toEqual(counts(2));
    expect(load).toHaveBeenCalledTimes(1);
    // The process has its own count now: the row is not read again.
    expect(reads()).toBe(2);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]!.values.slice(0, 2)).toEqual([UNFILTERED_COUNTING_RULE, JSON.stringify(counts(2))]);
    expect(writes()[0]!.values[3]).toBe(60);
    expect(store.sent.every(({ sql }) => sql.includes(STORE))).toBe(true);
  });

  it("reads only counts of this counting rule that are under a day old", async () => {
    const { db, store } = storeDb(counts(1));
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db);
    const { load } = count();
    await cache.read(ALL, load);
    expect(store.sent[0]!.sql).toMatch(
      /WHERE counting_rule = \$1 AND counted_at > now\(\) - make_interval\(secs => \$2\)/,
    );
    expect(store.sent[0]!.values).toEqual([UNFILTERED_COUNTING_RULE, 86_400]);
  });

  it("counts as before without a stored row, and stores what it counted", async () => {
    const { db, store, reads } = storeDb();
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db);
    const { load, answer } = count();

    const waited = cache.read(ALL, load);
    await vi.waitFor(() => expect(reads()).toBe(1));
    let settled = false;
    void waited.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    answer(counts(3));
    expect(await waited).toEqual(counts(3));
    await vi.waitFor(() => expect(store.row).toEqual(counts(3)));
  });

  it.each([
    ["no facets", { category_counts: [] }],
    ["a facet without values", { facets: [{ id: "a", kind: "field", label: "A" }], category_counts: [] }],
    ["an unknown kind", { facets: [{ id: "a", kind: "tag", label: "A", values: [] }], category_counts: [] }],
    ["a count that is no number", { facets: [], category_counts: [{ slug: "singles", count: "1" }] }],
    ["a negative count", { facets: [], category_counts: [{ slug: "singles", count: -1 }] }],
    ["text", "counts"],
    ["nothing", null],
  ])("counts as before when the stored row holds %s", async (_name, row) => {
    const { db } = storeDb(row);
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db);
    expect(await cache.read(ALL, async () => counts(4))).toEqual(counts(4));
  });

  it("never fails a search because the row cannot be read or written", async () => {
    const { db, store } = storeDb(counts(1));
    store.failReads = true;
    store.failWrites = true;
    const onFailure = vi.fn();
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { onFailure });

    const { load, answer } = count();
    const waited = cache.read(ALL, load);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    answer(counts(5));
    expect(await waited).toEqual(counts(5));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(2));
    expect(onFailure.mock.calls.map(([error]) => (error as Error).message)).toEqual([
      "cannot read the stored counts",
      "cannot write the stored counts",
    ]);
    expect(store.row).toEqual(counts(1));
  });

  it("answers a search although a failure cannot even be told", async () => {
    const { db, store, writes } = storeDb(counts(1));
    store.failReads = true;
    store.failWrites = true;
    const onFailure = vi.fn(() => {
      throw new Error("no log");
    });
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { onFailure });
    const { load, answer } = count();
    const waited = cache.read(ALL, load);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    answer(counts(5));
    expect(await waited).toEqual(counts(5));
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(2));
    store.failReads = false;

    // A count that fails behind a stored answer is told too, and that cannot fail either.
    const fresh = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { onFailure });
    const failing = count();
    expect(await fresh.read(ALL, failing.load)).toEqual(counts(1));
    failing.fail(new Error("database gone"));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(3));
  });

  it("answers from this process's own count while it is replaced, without reading the row", async () => {
    let time = 0;
    const { db, store, reads } = storeDb(counts(1));
    const inner = createSearchFacetCache({ freshMs: 60, staleMs: 600, now: () => time });
    const cache = answerUnfilteredCountsFromStore(inner, db);
    const first = count();
    expect(await cache.read(ALL, first.load)).toEqual(counts(1));
    first.answer(counts(2));
    await vi.waitFor(() => expect(store.row).toEqual(counts(2)));
    expect(await cache.read(ALL, async () => counts(3))).toEqual(counts(2));
    const readsAtStart = reads();

    time = 60;
    const { load, answer } = count();
    expect(await cache.read(ALL, load)).toEqual(counts(2));
    expect(await cache.read(ALL, load)).toEqual(counts(2));
    expect(load).toHaveBeenCalledTimes(1);
    expect(reads()).toBe(readsAtStart);
    answer(counts(4));
    await vi.waitFor(async () => expect(await cache.read(ALL, load)).toEqual(counts(4)));

    // A count of this process that is too old to answer with is no better than none.
    time = 60 + 600;
    const late = count();
    expect(await cache.read(ALL, late.load)).toEqual(counts(4));
    expect(reads()).toBe(readsAtStart + 1);
    expect(late.load).toHaveBeenCalledTimes(1);
  });

  it("leaves a filtered search to the cache and never touches the row for it", async () => {
    const { db, store } = storeDb(counts(1));
    const inner: SearchFacetCache = { read: vi.fn(async (_key, load) => load()) };
    const cache = answerUnfilteredCountsFromStore(inner, db);
    const load = async () => counts(6);
    expect(await cache.read(FILTERED, load)).toEqual(counts(6));
    expect(inner.read).toHaveBeenCalledWith(FILTERED, load);
    expect(store.sent).toEqual([]);
  });

  it("tells once of a count that failed behind stored answers, and counts again for the next request", async () => {
    const { db } = storeDb(counts(1));
    const onFailure = vi.fn();
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { onFailure });
    const first = count();

    expect(await Promise.all([cache.read(ALL, first.load), cache.read(ALL, first.load)])).toEqual([
      counts(1),
      counts(1),
    ]);
    const gone = new Error("database gone");
    first.fail(gone);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    expect(onFailure).toHaveBeenCalledWith(gone);

    const second = count();
    expect(await cache.read(ALL, second.load)).toEqual(counts(1));
    expect(second.load).toHaveBeenCalledTimes(1);
    second.answer(counts(2));
    await vi.waitFor(async () => expect(await cache.read(ALL, second.load)).toEqual(counts(2)));
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it("fails as before when the count fails and no stored row can answer", async () => {
    const { db } = storeDb();
    const onFailure = vi.fn();
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { onFailure });
    await expect(
      cache.read(ALL, async () => {
        throw new Error("database gone");
      }),
    ).rejects.toThrow("database gone");
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("writes how long ago the count began, so a slow count is not taken for a new one", async () => {
    let time = 1_000;
    const { db, writes } = storeDb();
    const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { now: () => time });
    const { load, answer } = count();
    const waited = cache.read(ALL, load);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    time = 8_500;
    answer(counts(7));
    await waited;
    await vi.waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.values[2]).toBe(7.5);
  });
});

describe("the searches whose counts are stored", () => {
  const keyOf = async (params: DiscoverySearchParams): Promise<string> => {
    let seen: string | undefined;
    const facetCache: SearchFacetCache = {
      read: async (key, load) => {
        seen = key;
        return load();
      },
    };
    const db = { query: async () => ({ rows: [] }) } as unknown as PgQueryable;
    await searchDiscoveryItems(db, params, {
      queryVocabulary: { expansions: {} },
      loadMarketSummaries: false,
      facetCache,
    });
    if (seen === undefined) throw new Error("the search did not ask for its counts");
    return seen;
  };

  it.each<[string, DiscoverySearchParams]>([
    ["nothing", {}],
    ["a page and an order", { limit: 3, sort: "newest", includeTotal: true }],
    [
      "what the route reads from an address without a query",
      {
        search: undefined,
        category: undefined,
        tag: undefined,
        blueprintId: undefined,
        language: undefined,
        marketActivity: undefined,
        priceMin: undefined,
        priceMax: undefined,
        inStock: false,
        sort: undefined,
        status: "active",
        limit: undefined,
        offset: undefined,
        cursor: undefined,
        includeTotal: false,
        interpreted: undefined,
        fieldFilters: [],
        referenceFilters: [],
        dimensionFilters: [],
      },
    ],
    ["an interpretation marker", { status: "active", interpreted: true }],
    ["an empty category set", { categories: [] }],
  ])("takes a search with %s as unfiltered", async (_name, params) => {
    expect(countsEverySearchableItem(await keyOf(params))).toBe(true);
  });

  it.each<[string, DiscoverySearchParams]>([
    ["words", { search: "pikachu" }],
    ["a category", { category: "singles" }],
    ["a category set", { categories: ["singles"] }],
    ["a tag", { tag: "featured" }],
    ["a blueprint", { blueprintId: "bp_card" }],
    ["a language", { language: "ja" }],
    ["another status", { status: "draft" }],
    ["market activity", { marketActivity: "listings" }],
    ["a lowest price", { priceMin: "5" }],
    ["a highest price", { priceMax: "5" }],
    ["a price currency", { priceCurrency: "EUR" }],
    ["stock only", { inStock: true }],
    ["a field value", { fieldFilters: [{ fieldId: "rarity", value: "rare" }] }],
    ["a reference", { referenceFilters: [{ typeKey: "set", referenceId: "one" }] }],
    ["a dimension option", { dimensionFilters: [{ dimensionId: "form", optionId: "raw" }] }],
    ["a price order", { sort: "price_asc" }],
  ])("takes a search with %s as filtered", async (_name, params) => {
    expect(countsEverySearchableItem(await keyOf(params))).toBe(false);
  });

  it.each([
    "",
    "[]",
    "{}",
    "null",
    JSON.stringify([[["status", "active"]], false]),
    JSON.stringify([[["new", []]], false, null]),
  ])("takes the unknown key %j as filtered", (key) => {
    expect(countsEverySearchableItem(key)).toBe(false);
  });

  it("names the statements it counts with: a change to them takes a new counting rule", async () => {
    const sent: { sql: string; values: readonly unknown[] }[] = [];
    const db = {
      query: async (sql: string, values: readonly unknown[] = []) => {
        sent.push({ sql, values });
        return { rows: [] };
      },
    } as unknown as PgQueryable;
    await searchDiscoveryItems(db, {}, { queryVocabulary: { expansions: {} }, loadMarketSummaries: false });
    // The page is read anew for every answer. The last two statements are the counts.
    const counts = sent.slice(-2);
    expect(counts[0]!.sql).toContain("'field'::text AS kind");
    expect(counts[1]!.sql).toContain("COUNT(DISTINCT item.catalog_item_id)");
    const counting = createHash("sha256").update(JSON.stringify(counts)).digest("hex");
    expect(
      { rule: UNFILTERED_COUNTING_RULE, counting },
      "The statements that count an unfiltered search changed, so stored counts no longer mean what a new count " +
        "means. Give UNFILTERED_COUNTING_RULE a new name in the same change, then take the digest shown here.",
    ).toEqual({
      rule: "2027-01-01",
      counting: "8e629e4f314662379001dae9f8754a9dafd8a8b373f6a1a4da776fbca574d4d2",
    });
  });
});

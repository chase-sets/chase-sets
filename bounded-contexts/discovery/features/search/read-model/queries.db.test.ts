import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import { module as discoveryModule } from "../../../index";
import { discoveryItemSearchRoutes } from "../api/route";
import { buildSimpleSearchQuery, foldSearchDiacritics } from "../domain/normalization";
import { decodeQueryVocabulary, queryVocabularyPolicy } from "../domain/query-vocabulary-policy";
import { refreshAllSearchIndexMarketSignals } from "./market-signals";
import { proveNativeSuggestions, type SuggestionViewPublication } from "./native-suggestion-parity.test-support";
import { rebuildDiscoverySearchIndex } from "./projection";
import { discoverySearchCursorState, searchDiscoveryItems, type DiscoverySearchParams } from "./queries";
import { installSimilarItemsReaderView } from "./similar-items-reader-views";
import suggestionParity from "./suggestion-parity.fixture.json";
import { readRustSuggestions } from "./suggestion-parity.test-support";
import { installDiscoverySuggestionReaderView } from "./suggestion-reader-view";
import { suggestDiscoveryItems } from "./suggestions";

const queryVocabulary = queryVocabularyPolicy.defaultValue;

// Rank ties are the failure mode from issue #3397: identical weight-class matches
// produce identical `ts_rank`, so the relevance sort's `title ASC, id ASC`
// tiebreakers become load-bearing. This dataset forces ties in EVERY sort mode:
//  - relevance: identical `search_text`, so every row shares one rank + baseMatch.
//  - title:     `Alpha Charizard` repeats (cat_b, cat_d) -> id tiebreaker.
//  - newest:    `2026-01-03` and `2026-01-01` each repeat -> id tiebreaker.
//  - price:     `10.00` repeats (cat_a, cat_b) and NULLs repeat (cat_c, cat_e).
const SEED_ITEMS = [
  { id: "cat_a", title: "Zeta Charizard", updatedAt: "2026-01-05T00:00:00.000Z", price: "10.00" },
  { id: "cat_b", title: "Alpha Charizard", updatedAt: "2026-01-01T00:00:00.000Z", price: "10.00" },
  { id: "cat_c", title: "Mu Charizard", updatedAt: "2026-01-03T00:00:00.000Z", price: null },
  { id: "cat_d", title: "Alpha Charizard", updatedAt: "2026-01-01T00:00:00.000Z", price: "20.00" },
  { id: "cat_e", title: "Beta Charizard", updatedAt: "2026-01-03T00:00:00.000Z", price: null },
] as const;

// Expected exhaustive order per sort, computed directly from each ORDER BY.
const EXPECTED_ORDER: Record<string, readonly string[]> = {
  // baseMatch DESC (tie), rank DESC (tie), title ASC, id ASC
  relevance: ["cat_b", "cat_d", "cat_e", "cat_c", "cat_a"],
  title_asc: ["cat_b", "cat_d", "cat_e", "cat_c", "cat_a"],
  title_desc: ["cat_a", "cat_c", "cat_e", "cat_d", "cat_b"],
  newest: ["cat_a", "cat_e", "cat_c", "cat_d", "cat_b"],
  price_asc: ["cat_a", "cat_b", "cat_d", "cat_c", "cat_e"],
  price_desc: ["cat_d", "cat_b", "cat_a", "cat_e", "cat_c"],
};

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const rustParityExecutable = process.env.DISCOVERY_SUGGESTION_PARITY_BIN;
const imageId = process.env.DISCOVERY_SUGGESTION_PARITY_IMAGE_ID;
if (imageId !== undefined && !rustParityExecutable) {
  throw new Error("Packaged Discovery parity requires DISCOVERY_SUGGESTION_PARITY_BIN.");
}
// One opt-in runs all three comparisons. Missing native binaries must fail.
const nativeParityExecutable = rustParityExecutable
  ? join(
      dirname(rustParityExecutable),
      process.platform === "win32" ? "native_suggestion_parity.exe" : "native_suggestion_parity",
    )
  : undefined;
let pool: PgTransactionalPool;
let paritySetupPool: PgTransactionalPool | undefined;
let nativeTarget: { database: string; backend: { host: string; port: number } } | undefined;

// Only the opt-in, loopback parity run needs a role. Roll back its creation
// along with its grants so no cluster-wide role survives this comparison.
async function withSuggestionParityReader(compare: (reader: PgQueryable) => Promise<void>) {
  if (!rustParityExecutable) return compare(pool);
  if (!paritySetupPool) throw new Error("The disposable suggestion parity database has not been provisioned.");
  const role = `suggest_reader_${randomUUID().replaceAll("-", "")}`;
  const reader = await paritySetupPool.connect();
  let rollbackError: unknown;
  try {
    await reader.query("BEGIN");
    await reader.query(`CREATE ROLE ${role} NOLOGIN`);
    await reader.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await reader.query(`GRANT SELECT
      (catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple)
      ON public.discovery_search_items TO ${role}`);
    await reader.query(`SET LOCAL ROLE ${role}`);
    expect((await reader.query("SELECT current_user")).rows).toEqual([{ current_user: role }]);
    for (const denied of [
      "SELECT lowest_price_amount FROM public.discovery_search_items LIMIT 0",
      "UPDATE public.discovery_search_items SET title = 'not written' WHERE false",
    ]) {
      await reader.query("SAVEPOINT permission_probe");
      await expect(reader.query(denied)).rejects.toMatchObject({ code: "42501" });
      await reader.query("ROLLBACK TO SAVEPOINT permission_probe");
      await reader.query("RELEASE SAVEPOINT permission_probe");
    }
    await compare(reader);
  } finally {
    try {
      await reader.query("ROLLBACK");
    } catch (error) {
      rollbackError = error;
      throw error;
    } finally {
      reader.release(rollbackError);
    }
  }
}

async function seedItems(): Promise<void> {
  await pool.query("DELETE FROM discovery_search_items", []);
  for (const item of SEED_ITEMS) {
    await pool.query(
      `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, status, updated_at, lowest_price_amount, search_text, search_text_simple)
       VALUES ($1, $1, $2, 'active', $3::timestamptz, $4::numeric,
               to_tsvector('english', 'charizard'), to_tsvector('simple', 'charizard'))`,
      [item.id, item.title, item.updatedAt, item.price],
    );
  }
}

async function walkAllPages(
  params: DiscoverySearchParams,
  pageSize: number,
  db: PgTransactionalPool = pool,
  cursors: string[] = [],
): Promise<string[]> {
  const collected: string[] = [];
  let cursor: string | undefined;
  // Bound the loop well above every dataset size so a duplicate/drop regression
  // (infinite loop or premature stop) fails loudly instead of hanging.
  for (let page = 0; page < 20; page += 1) {
    const result = await searchDiscoveryItems(
      db,
      { ...params, limit: pageSize, cursor },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    collected.push(...result.items.map((item) => item.catalog_item_id));
    if (!result.nextCursor) {
      return collected;
    }
    cursors.push(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw new Error("Cursor walk did not terminate — pagination is dropping or duplicating rows.");
}

describe("searchDiscoveryItems keyset pagination continuity across rank/tiebreaker ties", () => {
  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the Discovery cursor-pagination DB lane.");
    const backend = new URL(databaseBaseUrl);
    if (
      rustParityExecutable &&
      (!["localhost", "127.0.0.1"].includes(backend.hostname) || backend.search || backend.hash)
    ) {
      throw new Error("Rust suggestion parity requires the disposable loopback Postgres service.");
    }
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "cursor_pagination");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    pool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, pool);
    await seedItems();
    if (rustParityExecutable) {
      // The generated database owner cannot create roles. Use the loopback
      // fixture's provisioner, targeting only this suite's generated database.
      const adminUrl = new URL(databaseBaseUrl);
      adminUrl.pathname = new URL(databaseUrls.discovery).pathname;
      paritySetupPool = createMultiContextTestPools({ discovery: adminUrl.toString() }).discovery;
      nativeTarget = {
        database: adminUrl.pathname.slice(1),
        backend: { host: backend.hostname, port: Number(backend.port || 5432) },
      };
    }
  }, 120_000);

  afterAll(async () => {
    await closeMultiContextTestPools({ discovery: pool, paritySetup: paritySetupPool });
  });

  it(
    "matches the seeded suggestion HTTP contract across rank, vocabulary, and Unicode cases",
    async () => {
      const fixtureVocabulary = decodeQueryVocabulary({ expansions: suggestionParity.expansions });
      const unused = async (): Promise<never> => {
        throw new Error("The suggestion route must not use another search operation.");
      };
      const fixtureIds = suggestionParity.rows.map(({ catalogItemId }) => catalogItemId);
      const expectedItems = new Map(
        suggestionParity.rows.map(({ catalogItemId, title, subtitle, slug, category }) => [
          catalogItemId,
          { catalogItemId, title, subtitle, slug, category },
        ]),
      );
      try {
        for (const row of suggestionParity.rows) {
          await pool.query(
            `INSERT INTO discovery_search_items
             (catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, setweight(to_tsvector('english', $8), $10::"char"),
                   setweight(to_tsvector('simple', $9), $10::"char"))`,
            [
              row.catalogItemId,
              row.title,
              row.subtitle,
              row.slug,
              JSON.stringify(row.category === null ? [] : [row.category]),
              row.setCode,
              row.status,
              row.english,
              row.simple,
              row.weight,
            ],
          );
        }
        const samples: { path: string; response: unknown }[] = [];
        await withSuggestionParityReader(async (reader) => {
          const app = discoveryItemSearchRoutes({
            suggestItems: (query, limit) => suggestDiscoveryItems(reader, query, fixtureVocabulary, limit),
            searchItems: unused,
            previewBulkAdd: unused,
            rebuildSearchIndex: unused,
            projectors: [],
          });
          for (const request of suggestionParity.requests) {
            const { name, ids } = request;
            const params =
              typeof request.rawQuery === "string"
                ? request.rawQuery
                : new URLSearchParams({
                    q: request.query,
                    ...(request.limit !== null ? { limit: request.limit } : {}),
                  }).toString();
            const path = `/suggest?${params}`;
            const response = await app.request(path);
            expect(response.status, name).toBe(200);
            const current: unknown = await response.json();
            samples.push({ path, response: current });
            expect(current, name).toEqual({
              items: ids.map((id) => expectedItems.get(id)!),
              count: ids.length,
            });
            if (rustParityExecutable) {
              expect(
                await readRustSuggestions(rustParityExecutable, reader, path, suggestionParity.expansions),
                name,
              ).toEqual(current);
            }
          }
        });
        if (rustParityExecutable)
          console.info(`Rust and Hono matched on ${suggestionParity.requests.length} Postgres cases.`);
        if (nativeParityExecutable) {
          if (!paritySetupPool || !nativeTarget) throw new Error("Missing native suggestion fixture.");
          const policy = createPolicyResolver({ db: pool });
          await proveNativeSuggestions({
            ...nativeTarget,
            executable: nativeParityExecutable,
            httpExecutable: join(
              dirname(nativeParityExecutable),
              process.platform === "win32" ? "corten_suggestion_parity.exe" : "corten_suggestion_parity",
            ),
            serviceExecutable: join(
              dirname(dirname(nativeParityExecutable)),
              process.platform === "win32" ? "corten-discovery-api.exe" : "corten-discovery-api",
            ),
            imageId,
            setup: paritySetupPool,
            owner: pool,
            samples,
            vocabulary: suggestionParity.expansions,
            exerciseRebuild,
            async readHonoAt(path, atMs) {
              const app = discoveryItemSearchRoutes({
                suggestItems: async (query, limit) => {
                  const { value } = await policy.resolvePolicy(queryVocabularyPolicy, {
                    at: new Date(atMs).toISOString(),
                  });
                  return suggestDiscoveryItems(pool, query, value, limit);
                },
                searchItems: unused,
                previewBulkAdd: unused,
                rebuildSearchIndex: unused,
                projectors: [],
              });
              const response = await app.request(path);
              expect(response.status).toBe(200);
              return response.json();
            },
          });
          console.info(
            `Native view reader and Corten HTTP matched Hono on ${samples.length} cases and at vocabulary policy boundaries.`,
          );
          console.info(
            imageId
              ? "Packaged Corten image retained one login across rebuild rollback, commit and repeat commit, then exited on disposable Postgres disconnect."
              : "Corten loopback listener retained one login across rebuild rollback, commit and repeat commit, then exited on disposable Postgres disconnect.",
          );
        }
      } finally {
        await pool.query("DELETE FROM discovery_search_items WHERE catalog_item_id = ANY($1::text[])", [fixtureIds]);
      }
    },
    nativeParityExecutable ? 120_000 : undefined,
  );

  it("keeps both reader views on the live search generation across two consecutive rebuilds", async () => {
    const { id, title } = SEED_ITEMS[0];
    await withPgTransaction(pool, async (db) => {
      await installDiscoverySuggestionReaderView(db);
      await installSimilarItemsReaderView(db);
      await db.query(
        `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
         VALUES ($1, $2, 'active', '2026-07-23T01:00:00.000Z')`,
        [id, title],
      );
    });
    try {
      for (const [previous, current] of [
        [title, "First Card"],
        ["First Card", "Second Card"],
      ] as const) {
        await pool.query("UPDATE discovery_search_catalog_items SET title = $1 WHERE catalog_item_id = $2", [
          current,
          id,
        ]);
        await withPgTransaction(pool, (db) => rebuildDiscoverySearchIndex(db));
        const { rows } = await pool.query(
          `SELECT live.title, retired.title AS retired, related.title AS similar, suggestion.title AS suggestion
           FROM public.discovery_search_items AS live
           JOIN public.discovery_search_items_rebuild AS retired USING (catalog_item_id)
           JOIN public.discovery_similar_items_reader AS related USING (catalog_item_id)
           JOIN public.discovery_suggestion_items AS suggestion USING (catalog_item_id)
           WHERE catalog_item_id = $1`,
          [id],
        );
        expect(rows).toEqual([{ title: current, retired: previous, similar: current, suggestion: current }]);
      }
    } finally {
      await pool.query("DROP VIEW public.discovery_similar_items_reader, public.discovery_suggestion_items");
      await pool.query("DELETE FROM discovery_search_catalog_items WHERE catalog_item_id = $1", [id]);
      await pool.query("DELETE FROM discovery_search_item_identity_terms WHERE catalog_item_id = $1", [id]);
      await seedItems();
    }
  });

  async function exerciseRebuild(
    assertRead: (samples: readonly { path: string; response: unknown }[]) => Promise<void>,
    assertViewPublication: (expected: SuggestionViewPublication) => Promise<void>,
  ) {
    const id = "cat_suggestion_rebuild_probe";

    async function generations(db: PgQueryable) {
      const result = await db.query<{
        items: string;
        terms: string;
        view: string;
        retired_items: string;
        retired_terms: string;
      }>(`SELECT 'public.discovery_search_items'::regclass::oid::text AS items,
            'public.discovery_search_item_identity_terms'::regclass::oid::text AS terms,
            'public.discovery_suggestion_items'::regclass::oid::text AS view,
            'public.discovery_search_items_rebuild'::regclass::oid::text AS retired_items,
            'public.discovery_search_item_identity_terms_rebuild'::regclass::oid::text AS retired_terms`);
      expect(result.rows).toHaveLength(1);
      return result.rows[0]!;
    }

    const vocabulary = decodeQueryVocabulary({ expansions: suggestionParity.expansions });
    const unused = async (): Promise<never> => {
      throw new Error("The suggestion route must not use another search operation.");
    };
    const app = discoveryItemSearchRoutes({
      suggestItems: (query, limit) => suggestDiscoveryItems(pool, query, vocabulary, limit),
      searchItems: unused,
      previewBulkAdd: unused,
      rebuildSearchIndex: unused,
      projectors: [],
    });
    async function assertOnlyView(title: string) {
      const path = "/suggest?q=Card";
      const current = await app.request(path);
      expect(current.status).toBe(200);
      const response: unknown = await current.json();
      expect(response).toMatchObject({ items: [{ catalogItemId: id, title }], count: 1 });
      // Fresh logins check denial on both generations; the serving listener
      // must also match the Hono response without reconnecting.
      await assertRead([{ path, response }]);
    }

    try {
      // Start with a real owner projection; the rebuild also creates the
      // retired relation that the view-only login must not be able to read.
      await pool.query(
        `INSERT INTO discovery_search_catalog_items (catalog_item_id, title, status, updated_at)
           VALUES ($1, 'Previous Card', 'active', '2026-07-23T01:00:00.000Z')`,
        [id],
      );
      await withPgTransaction(pool, (db) => rebuildDiscoverySearchIndex(db));
      const before = await generations(pool);
      await assertOnlyView("Previous Card");

      // Keep the source change outside the transaction under test. The
      // interrupted rebuild must not publish its new projected title.
      await pool.query("UPDATE discovery_search_catalog_items SET title = 'New Card' WHERE catalog_item_id = $1", [id]);
      const interrupted = new Error("interrupt after both swaps and the view rebind");
      await expect(
        withPgTransaction(pool, async (db) => {
          await rebuildDiscoverySearchIndex(db, {
            onShadowReady: () => assertViewPublication({ kind: "readable", title: "Previous Card" }),
          });
          const proposed = await generations(db);
          expect(proposed.items).not.toBe(before.items);
          expect(proposed.terms).not.toBe(before.terms);
          expect(proposed.view).toBe(before.view);
          expect(proposed.retired_items).toBe(before.items);
          expect(proposed.retired_terms).toBe(before.terms);
          expect((await db.query("SELECT title FROM public.discovery_suggestion_items")).rows).toEqual([
            { title: "New Card" },
          ]);
          await assertViewPublication({ kind: "locked" });
          throw interrupted;
        }),
      ).rejects.toBe(interrupted);
      expect(await generations(pool)).toEqual(before);
      await assertOnlyView("Previous Card");

      await withPgTransaction(pool, (db) => rebuildDiscoverySearchIndex(db));
      const committed = await generations(pool);
      expect(committed.items).not.toBe(before.items);
      expect(committed.terms).not.toBe(before.terms);
      expect(committed.view).toBe(before.view);
      expect(committed.retired_items).toBe(before.items);
      expect(committed.retired_terms).toBe(before.terms);
      await assertOnlyView("New Card");

      // The next rebuild must be free to drop the retired generation;
      // an unchanged view OID alone does not prove its dependency moved.
      await withPgTransaction(pool, (db) => rebuildDiscoverySearchIndex(db));
      const next = await generations(pool);
      expect(next.items).not.toBe(committed.items);
      expect(next.view).toBe(before.view);
      expect(next.retired_items).toBe(committed.items);
      expect(next.retired_terms).toBe(committed.terms);
      await assertOnlyView("New Card");
    } finally {
      await pool.query("DELETE FROM discovery_search_catalog_items WHERE catalog_item_id = $1", [id]);
      await pool.query("DELETE FROM discovery_search_item_identity_terms WHERE catalog_item_id = $1", [id]);
      await seedItems();
    }
  }

  const cases: readonly { sort: string; search?: string }[] = [
    { sort: "relevance", search: "charizard" },
    { sort: "title_asc" },
    { sort: "title_desc" },
    { sort: "newest" },
    { sort: "price_asc" },
    { sort: "price_desc" },
  ];

  // Small page sizes force page boundaries to fall INSIDE tie groups — the exact
  // condition that duplicated/dropped rows before the keyset predicate was fixed.
  for (const pageSize of [1, 2, 3]) {
    for (const { sort, search } of cases) {
      it(`returns every item exactly once, in order, for ${sort} (pageSize ${pageSize})`, async () => {
        const walked = await walkAllPages({ sort, search }, pageSize);

        // No duplicates across page boundaries.
        expect(new Set(walked).size).toBe(walked.length);
        // No drops: the full seeded set is present.
        expect([...walked].sort()).toEqual(SEED_ITEMS.map((item) => item.id).sort());
        // Correct, stable order matching the ORDER BY (independent of page size).
        expect(walked).toEqual(EXPECTED_ORDER[sort]);
      });
    }
  }

  it("terminates with a null nextCursor on the final page", async () => {
    const result = await searchDiscoveryItems(
      pool,
      { sort: "relevance", search: "charizard", limit: 100 },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    expect(result.items.map((item) => item.catalog_item_id)).toEqual(EXPECTED_ORDER.relevance);
    expect(result.nextCursor).toBeNull();
  });

  it.each(["price_asc", "price_desc"])(
    "walks pv=2 selected prices through ties and null tail once: %s",
    async (sort) => {
      await seedItems();
      const dimensionFilters = [{ dimensionId: "finish", optionId: "foil" }];
      await pool.query(`DELETE FROM discovery_market_listings`);
      await pool.query(
        `INSERT INTO discovery_market_accounts (account_id) VALUES ('cursor-seller') ON CONFLICT DO NOTHING`,
      );
      await pool.query(
        `UPDATE discovery_search_items SET dimension_filter_values = '[{"dimensionId":"finish","optionId":"foil","label":"Finish","optionLabel":"Foil"}]', lowest_price_amount = 2`,
      );
      for (const item of SEED_ITEMS.filter((item) => item.price !== null)) {
        await pool.query(
          `INSERT INTO discovery_market_listings
         (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount, price_currency_code, listing_stream_version,
          quantity_cap, status, product_measure_snapshot, selected_options)
         VALUES ($1, 'cursor-seller', $1, $1, $1, $2, 'USD', 1, 1, 'active', '{}', $3::jsonb)`,
          [item.id, item.price, JSON.stringify(dimensionFilters)],
        );
      }
      const cursors: string[] = [];
      expect(await walkAllPages({ sort, dimensionFilters }, 1, pool, cursors)).toEqual(EXPECTED_ORDER[sort]);
      for (const cursor of cursors) {
        expect(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))).toMatchObject({ pv: 2 });
        expect(discoverySearchCursorState({ sort, dimensionFilters, cursor })).toBe("cursor");
      }
      const legacy = Buffer.from(JSON.stringify({ id: "cat_d", lowestPriceAmount: "2" })).toString("base64url");
      const restarted = await searchDiscoveryItems(
        pool,
        {
          sort,
          dimensionFilters,
          cursor: legacy,
          offset: 40,
          includeTotal: true,
          limit: 1,
        },
        { queryVocabulary },
      );
      expect(restarted.total).toBe(5);
      expect(restarted.category_counts).toEqual([]);
      expect(restarted.items[0]?.catalog_item_id).toBe(EXPECTED_ORDER[sort][0]);
      expect(discoverySearchCursorState({ sort, cursor: legacy })).toBe("cursor");
      expect(await walkAllPages({ sort }, 1)).toEqual(
        sort === "price_asc"
          ? ["cat_a", "cat_b", "cat_c", "cat_d", "cat_e"]
          : ["cat_e", "cat_d", "cat_c", "cat_b", "cat_a"],
      );
      await pool.query(`DELETE FROM discovery_market_listings`);
      await seedItems();
    },
  );

  it("keeps sibling category counts when the selected category is excluded from its own fan-out", async () => {
    await pool.query(
      `UPDATE discovery_search_items
       SET category_slugs = CASE
         WHEN catalog_item_id IN ('cat_a', 'cat_b') THEN '["singles"]'::jsonb
         ELSE '["sealed"]'::jsonb
       END`,
      [],
    );

    const result = await searchDiscoveryItems(pool, { search: "charizard", category: "singles" }, { queryVocabulary });

    expect(result.category_counts).toEqual([
      { slug: "sealed", count: 3 },
      { slug: "singles", count: 2 },
    ]);
  });

  it("returns no sibling category count when the search genuinely matches only one category", async () => {
    await pool.query(
      `UPDATE discovery_search_items
       SET search_text = to_tsvector('english', CASE WHEN category_slugs @> '["singles"]'::jsonb THEN 'mewtwo' ELSE 'lugia' END),
           search_text_simple = to_tsvector('simple', CASE WHEN category_slugs @> '["singles"]'::jsonb THEN 'mewtwo' ELSE 'lugia' END)`,
      [],
    );

    const result = await searchDiscoveryItems(pool, { search: "mewtwo" }, { queryVocabulary });

    expect(result.category_counts).toEqual([{ slug: "singles", count: 2 }]);
    expect(result.category_counts.find((category) => category.slug === "sealed")?.count ?? 0).toBe(0);
  });
});

describe("searchDiscoveryItems category sets and native-currency bounds", () => {
  let categoryPool: PgTransactionalPool;

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the Discovery category-set DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "category_price_bounds");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    categoryPool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, categoryPool);

    const rows = [
      ["set_a", "A-only", ["A"], "12.00", "USD"],
      ["set_b", "Z B-only", ["B"], "12.00", "EUR"],
      ["set_ab", "Combined A+B", ["A", "B"], null, null],
      ["set_neither", "Neither", ["C"], "12.00", "USD"],
      ["set_unknown", "Unknown", ["unknown"], "12.00", "USD"],
    ] as const;
    for (const [id, title, categories, price, currency] of rows) {
      await categoryPool.query(
        `INSERT INTO discovery_search_items
           (catalog_item_id, slug, title, status, category_names, category_slugs, dimension_filter_values,
            lowest_price_amount, lowest_price_currency_code, search_text, search_text_simple)
         VALUES ($1, $1, $2, 'active', $3::jsonb, $3::jsonb,
                 '[{"dimensionId":"finish","optionId":"foil","label":"Finish","optionLabel":"Foil"}]'::jsonb,
                 $4::numeric, $5, to_tsvector('english', 'category'), to_tsvector('simple', 'category'))`,
        [id, title, JSON.stringify(categories), price, currency],
      );
    }
    for (let index = 0; index < 21; index += 1) {
      const id = `page_a_${String(index).padStart(2, "0")}`;
      await categoryPool.query(
        `INSERT INTO discovery_search_items
           (catalog_item_id, slug, title, status, category_names, category_slugs, search_text, search_text_simple)
         VALUES ($1, $1, $2, 'active', '["A"]'::jsonb, '["A"]'::jsonb,
                 to_tsvector('english', 'category'), to_tsvector('simple', 'category'))`,
        [id, `Page A ${String(index).padStart(2, "0")}`],
      );
    }
    await categoryPool.query(`INSERT INTO discovery_market_accounts (account_id) VALUES ('category-seller')`);
    for (const [id, currencies] of [
      ["set_a", ["USD"]],
      ["set_b", ["EUR"]],
      ["set_ab", ["USD", "EUR"]],
      ["set_neither", ["USD"]],
      ["set_unknown", ["USD"]],
    ] as const) {
      for (const currency of currencies) {
        await categoryPool.query(
          `INSERT INTO discovery_market_listings
             (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
              price_amount, price_currency_code, listing_stream_version, quantity_cap, status,
              product_measure_snapshot, selected_options)
           VALUES ($1, 'category-seller', $1, $2, $1, 12.00, $3, 1, 1, 'active', '{}',
                   '[{"dimensionId":"finish","optionId":"foil"}]'::jsonb)`,
          [`${id}_${currency}`, id, currency],
        );
      }
    }
    await refreshAllSearchIndexMarketSignals(categoryPool);
  }, 120_000);

  afterAll(async () => {
    if (categoryPool) await closeMultiContextTestPools({ discovery: categoryPool });
  });

  it("matches A/B category sets once, leaves empty sets unconstrained, and walks a B-only row beyond page one", async () => {
    const result = await searchDiscoveryItems(
      categoryPool,
      { categories: ["A", "B"], limit: 100 },
      { queryVocabulary, loadMarketSummaries: false },
    );
    const ids = result.items.map((item) => item.catalog_item_id);
    expect(ids).toContain("set_a");
    expect(ids).toContain("set_b");
    expect(ids).toContain("set_ab");
    expect(ids).not.toContain("set_neither");
    expect(ids).not.toContain("set_unknown");
    expect(new Set(ids).size).toBe(ids.length);

    const unconstrained = await searchDiscoveryItems(
      categoryPool,
      { categories: [], limit: 100 },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    expect(unconstrained.items.map((item) => item.catalog_item_id)).toEqual(
      expect.arrayContaining(["set_neither", "set_unknown"]),
    );

    const pageIds = Array.from({ length: 21 }, (_, index) => `page_a_${String(index).padStart(2, "0")}`);
    const expected = ["set_a", "set_ab", ...pageIds, "set_b"];
    const firstPage = await searchDiscoveryItems(
      categoryPool,
      { categories: ["A", "B"], sort: "title_asc", limit: 20 },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    expect(firstPage.items.map((item) => item.catalog_item_id)).toEqual(expected.slice(0, 20));
    expect(firstPage.nextCursor).not.toBeNull();
    const cursors: string[] = [];
    const walked = await walkAllPages({ categories: ["A", "B"], sort: "title_asc" }, 20, categoryPool, cursors);
    expect(walked).toEqual(expected);
    expect(cursors).toHaveLength(1);
  });

  it("applies native-currency minimums without dropping foreign or mixed rows", async () => {
    const all = await searchDiscoveryItems(
      categoryPool,
      { categories: ["A", "B"], priceCurrency: "EUR", priceMin: "10.00", limit: 100 },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    const expected = [
      "set_a",
      "set_b",
      "set_ab",
      ...Array.from({ length: 21 }, (_, index) => `page_a_${String(index).padStart(2, "0")}`),
    ];
    expect(all.items.map((item) => item.catalog_item_id).sort()).toEqual(expected.sort());

    const bounded = await searchDiscoveryItems(
      categoryPool,
      { categories: ["A", "B"], priceCurrency: "EUR", priceMin: "13.00", limit: 100 },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    expect(bounded.items.map((item) => item.catalog_item_id).sort()).toEqual(expected.filter((id) => id !== "set_b"));
  });

  it("uses the same category predicate for dimension facet counts", async () => {
    const result = await searchDiscoveryItems(
      categoryPool,
      { categories: ["A", "B"], limit: 100 },
      { queryVocabulary, loadMarketSummaries: false },
    );
    const finish = result.facets.find((facet) => facet.kind === "dimension" && facet.id === "finish");
    expect(finish?.values).toEqual([{ id: "foil", label: "Foil", count: 3, selected: false }]);
    expect(result.category_counts).toEqual([
      { slug: "A", count: 23 },
      { slug: "B", count: 2 },
      { slug: "C", count: 1 },
      { slug: "unknown", count: 1 },
    ]);
  });

  it.each([
    { priceMin: "10.00", foilCount: 3, aCount: 23, bCount: 2 },
    { priceMin: "13.00", foilCount: 2, aCount: 23, bCount: 1 },
  ])("uses native-currency bounds for category and dimension facet counts at $priceMin", async (expected) => {
    const result = await searchDiscoveryItems(
      categoryPool,
      { categories: ["A", "B"], priceCurrency: "EUR", priceMin: expected.priceMin, limit: 100 },
      { queryVocabulary, loadMarketSummaries: false },
    );
    const finish = result.facets.find((facet) => facet.kind === "dimension" && facet.id === "finish");
    expect(finish?.values).toEqual([{ id: "foil", label: "Foil", count: expected.foilCount, selected: false }]);
    expect(result.category_counts).toEqual([
      { slug: "A", count: expected.aCount },
      { slug: "B", count: expected.bCount },
      { slug: "C", count: 1 },
      { slug: "unknown", count: 1 },
    ]);
  });
});

// Exact identity (#9102): every row carries the same lexemes and only the tsvector weight
// varies, so ranks order strictly A > B > C > D and equal weights tie exactly. Each exact
// row ranks BELOW a non-exact row, so only the tier can put it first.
const EXACT_QUERY = "Charizard ex";
const EXACT_TIER_ITEMS = [
  { id: "t0_alias", title: "Lizardon ex", subtitle: null, weight: "A" },
  { id: "t0_premium", title: "Charizard ex Premium Collection", subtitle: null, weight: "A" },
  { id: "t0_box", title: "Charizard ex Box", subtitle: null, weight: "B" },
  { id: "t1_case", title: "CHARIZARD-EX", subtitle: null, weight: "D" },
  { id: "t1_subtitle", title: "Charizard", subtitle: "ex", weight: "C" },
  { id: "t1_dup_b", title: "Charizard ex", subtitle: null, weight: "C" },
  { id: "t1_dup_a", title: "Charizard ex", subtitle: null, weight: "C" },
] as const;
// exactTier DESC, baseMatch DESC (tie), rank DESC, title ASC, id ASC
const EXACT_TIER_ORDER = ["t1_subtitle", "t1_dup_a", "t1_dup_b", "t1_case", "t0_premium", "t0_alias", "t0_box"];
const COMBINING_ACUTE = String.fromCodePoint(0x0301);
const COMBINING_DAKUTEN = String.fromCodePoint(0x3099);
const RIGHT_SINGLE_QUOTE = String.fromCodePoint(0x2019);

describe("searchDiscoveryItems exact identity tier", () => {
  let exactPool: PgTransactionalPool;

  async function insertSearchRow(
    row: Readonly<{ id: string; title: string; subtitle: string | null; weight: string }>,
    lexemes: Readonly<{ english: string; simple: string }>,
  ) {
    await exactPool.query(
      `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, subtitle, status, category_slugs, search_text, search_text_simple)
       VALUES ($1, $1, $2, $3, 'active', '["cards"]'::jsonb,
               setweight(to_tsvector('english', $4), $6::"char"), setweight(to_tsvector('simple', $5), $6::"char"))`,
      [row.id, row.title, row.subtitle, lexemes.english, lexemes.simple, row.weight],
    );
  }

  async function seedExactTierItems() {
    await exactPool.query("DELETE FROM discovery_search_items", []);
    for (const item of EXACT_TIER_ITEMS) {
      await insertSearchRow(item, { english: "charizard ex", simple: "charizard ex" });
    }
  }

  // A higher-ranked control row is never exact, so the candidate leads only on tier 1.
  async function exactTierOf(search: string, title: string, subtitle: string | null = null): Promise<number> {
    await exactPool.query("DELETE FROM discovery_search_items", []);
    const lexemes = { english: foldSearchDiacritics(search), simple: buildSimpleSearchQuery(search) };
    await insertSearchRow({ id: "control", title: "Zz control row", subtitle: null, weight: "A" }, lexemes);
    await insertSearchRow({ id: "candidate", title, subtitle, weight: "D" }, lexemes);

    const result = await searchDiscoveryItems(
      exactPool,
      { search },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );
    const order = result.items.map((item) => item.catalog_item_id);
    expect([...order].sort()).toEqual(["candidate", "control"]);
    return order[0] === "candidate" ? 1 : 0;
  }

  function decodedCursor(cursor: string | null) {
    return cursor ? (JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>) : null;
  }

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the Discovery exact-identity DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "exact_identity");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    exactPool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, exactPool);
  }, 120_000);

  afterAll(async () => {
    if (exactPool) await closeMultiContextTestPools({ discovery: exactPool });
  });

  it("exact identity outranks higher lexical rank", async () => {
    await seedExactTierItems();

    const result = await searchDiscoveryItems(
      exactPool,
      { search: EXACT_QUERY, includeTotal: true },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );

    expect(result.items.map((item) => item.catalog_item_id)).toEqual(EXACT_TIER_ORDER);
    // Every exact row ranks below the best non-exact rows on full-text rank alone.
    const rankOf = (id: string) => Number(result.items.find((item) => item.catalog_item_id === id)?.search_rank);
    expect(rankOf("t1_subtitle")).toBeLessThan(rankOf("t0_alias"));
    expect(rankOf("t1_case")).toBeLessThan(rankOf("t0_box"));
    expect(result.total).toBe(EXACT_TIER_ITEMS.length);
  });

  for (const pageSize of [1, 2, 3]) {
    it(`walks unequal exact tiers, both exact forms, and duplicate titles once each (pageSize ${pageSize})`, async () => {
      await seedExactTierItems();
      const cursors: string[] = [];

      const walked = await walkAllPages({ search: EXACT_QUERY }, pageSize, exactPool, cursors);

      expect(walked).toEqual(EXACT_TIER_ORDER);
      expect(cursors).toHaveLength(Math.ceil(EXACT_TIER_ITEMS.length / pageSize) - 1);
      for (const cursor of cursors) {
        expect(decodedCursor(cursor)).toMatchObject({ v: 2, tier: expect.any(Number) });
      }
    });
  }

  it("encodes the boundary row's tier into each v2 cursor and ends with a null cursor", async () => {
    await seedExactTierItems();
    const params = { search: EXACT_QUERY };
    const options = { queryVocabulary, loadFacets: false, loadMarketSummaries: false } as const;

    const lastExact = await searchDiscoveryItems(exactPool, { ...params, limit: 4 }, options);
    const firstNonExact = await searchDiscoveryItems(exactPool, { ...params, limit: 5 }, options);
    const everything = await searchDiscoveryItems(exactPool, { ...params, limit: 50 }, options);

    expect(decodedCursor(lastExact.nextCursor)).toMatchObject({ v: 2, id: "t1_case", tier: 1 });
    expect(decodedCursor(firstNonExact.nextCursor)).toMatchObject({ v: 2, id: "t0_premium", tier: 0 });
    expect(everything.items.map((item) => item.catalog_item_id)).toEqual(EXACT_TIER_ORDER);
    expect(everything.nextCursor).toBeNull();
  });

  it.each([
    ["identical title", "Charizard ex", "Charizard ex", null, 1],
    ["case on both sides", "CHARIZARD EX", "charizard ex", null, 1],
    ["title plus subtitle", "Charizard ex", "Charizard", "ex", 1],
    ["title alone despite a subtitle", "Charizard", "Charizard", "ex", 1],
    ["punctuation at the title/subtitle boundary", "Charizard ex", "Charizard -", "- ex", 1],
    ["punctuation-only title with a subtitle", "Charizard", "!!!", "Charizard", 1],
    ["title plus subtitle longer than the query", "Charizard ex", "Charizard", "ex Box", 0],
    ["null subtitle", "Charizard", "Charizard", null, 1],
    ["empty subtitle", "Charizard", "Charizard", "", 1],
    ["precomposed query accent", "Pokémon Center", "Pokemon Center", null, 1],
    ["decomposed title accent", "Pokemon Center", `Poke${COMBINING_ACUTE}mon Center`, null, 1],
    ["decomposed query accent", `POKE${COMBINING_ACUTE}MON`, "pokémon", null, 1],
    ["punctuation", "Mr. Mime", "Mr Mime", null, 1],
    ["whitespace", "  Mr   Mime ", "Mr. Mime", null, 1],
    ["typographic apostrophe", "Farfetch'd", `Farfetch${RIGHT_SINGLE_QUOTE}d`, null, 1],
    ["katakana middle dot", "ピカチュウ・ex", "ピカチュウ ex", null, 1],
    ["fullwidth punctuation", "Charizard！", "Charizard", null, 1],
    ["decomposed dakuten", `カ${COMBINING_DAKUTEN}ルーラ`, "ガルーラ", null, 1],
    ["dakuten ガ/カ", "ガルーラ", "カルーラ", null, 0],
    ["handakuten パ/ハ", "パチリス", "ハチリス", null, 0],
    ["subtitle alone", "ex", "Charizard", "ex", 0],
    ["substring", "Charizard", "Charizard ex", null, 0],
    ["token-set reordering", "ex Charizard", "Charizard ex", null, 0],
    ["alias or description only", "Lizardon", "Charizard", null, 0],
  ])("normalizes %s symmetrically", async (_label, search, title, subtitle, expectedTier) => {
    expect(await exactTierOf(search, title, subtitle)).toBe(expectedTier);
  });

  it("returns no identity and no SQL error for a punctuation-only query", async () => {
    await exactPool.query("DELETE FROM discovery_search_items", []);
    await insertSearchRow(
      { id: "punctuation", title: "!?", subtitle: null, weight: "A" },
      { english: "!?", simple: "!?" },
    );

    const result = await searchDiscoveryItems(exactPool, { search: "!?・。", includeTotal: true }, { queryVocabulary });

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
  });

  it("never broadens eligibility: an exact title without a lexical match is not returned", async () => {
    await seedExactTierItems();
    await insertSearchRow(
      { id: "exact_unmatched", title: EXACT_QUERY, subtitle: null, weight: "A" },
      {
        english: "lugia",
        simple: "lugia",
      },
    );

    const result = await searchDiscoveryItems(
      exactPool,
      { search: EXACT_QUERY, includeTotal: true },
      { queryVocabulary },
    );

    expect(result.items.map((item) => item.catalog_item_id)).toEqual(EXACT_TIER_ORDER);
    expect(result.total).toBe(EXACT_TIER_ITEMS.length);
  });

  it("legacy or invalid relevance cursor restarts with metadata", async () => {
    await seedExactTierItems();
    const legacyCursor = Buffer.from(
      JSON.stringify({
        id: "t0_premium",
        title: "Charizard ex Premium Collection",
        updatedAt: "2026-01-01T00:00:00.000Z",
        rank: 0.5,
        baseMatch: true,
        lowestPriceAmount: null,
      }),
      "utf8",
    ).toString("base64url");

    for (const cursor of [legacyCursor, "not-a-cursor"]) {
      const restarted = await searchDiscoveryItems(
        exactPool,
        {
          search: EXACT_QUERY,
          cursor,
          includeTotal: true,
          limit: 3,
        },
        { queryVocabulary },
      );

      expect(restarted.items.map((item) => item.catalog_item_id)).toEqual(EXACT_TIER_ORDER.slice(0, 3));
      expect(restarted.total).toBe(EXACT_TIER_ITEMS.length);
      expect(restarted.category_counts).toEqual([{ slug: "cards", count: EXACT_TIER_ITEMS.length }]);
      expect(decodedCursor(restarted.nextCursor)).toMatchObject({ v: 2, id: "t1_dup_b", tier: 1 });

      // A valid v2 continuation pages on from the restarted first page without first-page metadata.
      const next = await searchDiscoveryItems(
        exactPool,
        {
          search: EXACT_QUERY,
          cursor: restarted.nextCursor ?? undefined,
          includeTotal: true,
          limit: 3,
        },
        { queryVocabulary },
      );
      expect(next.items.map((item) => item.catalog_item_id)).toEqual(EXACT_TIER_ORDER.slice(3, 6));
      expect(next.total).toBeNull();
      expect(next.category_counts).toEqual([]);
      expect(next.facets).toEqual([]);
    }
  });

  it("counts relevance pages with only the base WHERE bindings", async () => {
    await seedExactTierItems();

    const offsetPage = await searchDiscoveryItems(
      exactPool,
      { search: EXACT_QUERY, category: "cards", offset: 2, limit: 2 },
      { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
    );

    expect(offsetPage.items.map((item) => item.catalog_item_id)).toEqual(EXACT_TIER_ORDER.slice(2, 4));
    expect(offsetPage.total).toBe(EXACT_TIER_ITEMS.length);
  });
});

// A statement that reads every match (the total, category counts, facets) asks a
// field or reference column to contain one small document per selected value,
// which its GIN index can answer (#13779), while a request selects few enough
// values. List reads, dimension filters and larger selections compare every stored
// element's text. Both forms must select the same items whenever ids and values
// are stored as JSON strings, as both projections do.
const FACET_KINDS = [
  { column: "field_filter_values", idKey: "fieldId", valueKey: "value", lowerCase: true },
  { column: "reference_filter_values", idKey: "typeKey", valueKey: "referenceId", lowerCase: true },
  { column: "dimension_filter_values", idKey: "dimensionId", valueKey: "optionId", lowerCase: false },
] as const;
const FACET_IDS = ["rarity", "card type", 'quo"te', "back\\slash", "n\u00famero", "Finish"] as const;
const FACET_TEXTS = [
  "rare",
  "Rare",
  "5",
  "true",
  "null",
  'say "hi"',
  "back\\slash",
  "na\u00efve caf\u00e9",
  "\u65e5\u672c\u8a9e",
  "a,b",
  "{curly}",
  "100%",
  "under_score",
  "it's",
  "tab\there",
  "\ud83d\ude00",
  " padded ",
  "bad\ufffdpair",
] as const;
// Text a visitor could send that is stored nowhere, differs only by case or
// padding, or carries an unpaired surrogate (sent to PostgreSQL as U+FFFD).
const FACET_SELECTION_EXTRAS = [
  "missing",
  " RARE ",
  "TRUE",
  "",
  "bad\ud800pair",
  "rare,5",
  '{"value":"rare"}',
] as const;

type FacetPair = readonly [id: string, value: string];
type FacetSelection = Readonly<{ fields: FacetPair[]; references: FacetPair[]; dimensions: FacetPair[] }>;

function facetRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function facetPick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)]!;
}

function facetGroups(pairs: readonly FacetPair[], lowerCase: boolean): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const [rawId, rawValue] of pairs) {
    const id = rawId.trim();
    const value = lowerCase ? rawValue.trim().toLowerCase() : rawValue.trim();
    if (id && value) grouped.set(id, [...new Set([...(grouped.get(id) ?? []), value])]);
  }
  return grouped;
}

describe("searchDiscoveryItems field, reference and dimension filters", () => {
  let filterPool: PgTransactionalPool;

  // The comparison this change replaced, kept here as the reference answer.
  async function itemsMatchingElementText(selection: FacetSelection): Promise<string[]> {
    const conditions = ["status = 'active'"];
    const values: unknown[] = [];
    const selected = [selection.fields, selection.references, selection.dimensions];
    FACET_KINDS.forEach((kind, index) => {
      for (const [id, texts] of facetGroups(selected[index]!, kind.lowerCase)) {
        values.push(id, texts);
        conditions.push(
          `EXISTS (
             SELECT 1
             FROM jsonb_array_elements(${kind.column}) AS facet(value)
             WHERE facet.value->>'${kind.idKey}' = $${values.length - 1}
               AND facet.value->>'${kind.valueKey}' = ANY($${values.length}::text[])
           )`,
        );
      }
    });
    const result = await filterPool.query<{ catalog_item_id: string }>(
      `SELECT catalog_item_id FROM discovery_search_items WHERE ${conditions.join(" AND ")} ORDER BY catalog_item_id`,
      values,
    );
    return result.rows.map((row) => row.catalog_item_id);
  }

  function searchParams(selection: FacetSelection): DiscoverySearchParams {
    return {
      fieldFilters: selection.fields.map(([fieldId, value]) => ({ fieldId, value })),
      referenceFilters: selection.references.map(([typeKey, referenceId]) => ({ typeKey, referenceId })),
      dimensionFilters: selection.dimensions.map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
    };
  }

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the Discovery facet filter DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "facet_filters");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    filterPool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, filterPool);

    const random = facetRandom(13_779);
    const elements = (idKey: string, valueKey: string) =>
      Array.from({ length: Math.floor(random() * 4) }, () => ({
        [idKey]: facetPick(random, FACET_IDS),
        [valueKey]: facetPick(random, FACET_TEXTS),
        label: "Label",
      }));
    const rows: Array<
      readonly [id: string, status: string, fields: unknown, references: unknown, dimensions: unknown]
    > = Array.from({ length: 160 }, (_, index) => [
      `facet_${String(index).padStart(3, "0")}`,
      index % 20 === 19 ? "archived" : "active",
      elements("fieldId", "value"),
      elements("typeKey", "referenceId"),
      elements("dimensionId", "optionId"),
    ]);
    rows.push(
      // The id and the value each appear, but never on one element.
      [
        "facet_split",
        "active",
        [
          { fieldId: "rarity", value: "true" },
          { fieldId: "card type", value: "rare" },
        ],
        [],
        [],
      ],
      ["facet_partial", "active", [{ fieldId: "rarity" }, { value: "rare" }, {}], [{ typeKey: "rarity" }], []],
      [
        "facet_all",
        "active",
        [{ fieldId: "rarity", value: "rare", valueLabel: "Rare", sortKind: "text", sortValue: "rare" }],
        [{ typeKey: "rarity", referenceId: "rare", referenceLabel: "Rare" }],
        [{ dimensionId: "Finish", optionId: "Rare", optionLabel: "Rare", displayOrder: "1" }],
      ],
    );
    for (const [id, status, fields, references, dimensions] of rows) {
      await filterPool.query(
        `INSERT INTO discovery_search_items
           (catalog_item_id, slug, title, status, field_filter_values, reference_filter_values,
            dimension_filter_values, category_slugs, search_text, search_text_simple)
         VALUES ($1, $1, $1, $2, $3::jsonb, $4::jsonb, $5::jsonb, jsonb_build_array($1::text),
                 to_tsvector('english', 'facet'), to_tsvector('simple', 'facet'))`,
        [id, status, JSON.stringify(fields), JSON.stringify(references), JSON.stringify(dimensions)],
      );
    }
  }, 120_000);

  afterAll(async () => {
    if (filterPool) await closeMultiContextTestPools({ discovery: filterPool });
  });

  it("selects the same items as comparing each stored element's text", async () => {
    const random = facetRandom(2_026);
    const ids = [...FACET_IDS, " rarity ", "unknown"];
    const texts = [...FACET_TEXTS, ...FACET_SELECTION_EXTRAS];
    const pairs = (most: number): FacetPair[] =>
      Array.from({ length: Math.floor(random() * (most + 1)) }, () => [
        facetPick(random, ids),
        facetPick(random, texts),
      ]);
    const selections: FacetSelection[] = [
      { fields: [["rarity", "rare"]], references: [["rarity", "rare"]], dimensions: [["Finish", "Rare"]] },
      { fields: [["rarity", "bad\ud800pair"]], references: [], dimensions: [] },
      ...FACET_IDS.flatMap((id) =>
        FACET_TEXTS.flatMap((text): FacetSelection[] => [
          { fields: [[id, text]], references: [], dimensions: [] },
          { fields: [], references: [[id, text]], dimensions: [] },
          { fields: [], references: [], dimensions: [[id, text]] },
        ]),
      ),
      // Two values: in one group, and in two groups of one kind or of both.
      ...Array.from({ length: 120 }, (_, index): FacetSelection => {
        const two = [
          [facetPick(random, ids), facetPick(random, texts)],
          [index % 3 === 0 ? facetPick(random, ids) : "rarity", facetPick(random, texts)],
        ] as const;
        return index % 2 === 0
          ? { fields: [two[0], two[1]], references: [], dimensions: pairs(1) }
          : { fields: [two[0]], references: [two[1]], dimensions: pairs(1) };
      }),
      ...Array.from({ length: 160 }, () => ({ fields: pairs(4), references: pairs(3), dimensions: pairs(3) })),
    ];

    // The list read, the total and the category counts each answer for themselves.
    // Every seeded item is its own category, so the counts name each match.
    let indexedTotals = 0;
    let comparedTotals = 0;
    const itemsFound = async (selection: FacetSelection) => {
      const totals: string[] = [];
      const recording: PgQueryable = {
        query: (sql: string, values?: readonly unknown[]) => {
          if (sql.startsWith("SELECT COUNT(*) AS count")) totals.push(sql);
          return filterPool.query(sql, values as unknown[]);
        },
      } as PgQueryable;
      const page = await searchDiscoveryItems(
        recording,
        { ...searchParams(selection), limit: 200, includeTotal: true },
        { queryVocabulary, loadMarketSummaries: false },
      );
      expect(page.nextCursor).toBeNull();
      expect(totals).toHaveLength(1);
      if (totals[0]!.includes("_filter_values @> ")) indexedTotals += 1;
      else if (/jsonb_array_elements\((field|reference)_filter_values\)/.test(totals[0]!)) comparedTotals += 1;
      return {
        listed: page.items.map((item) => item.catalog_item_id).sort(),
        total: page.total,
        categorized: page.category_counts.map(({ slug, count }) => (count === 1 ? slug : `${slug} x${count}`)).sort(),
      };
    };

    const matched = new Set<string>();
    let selectionsWithItems = 0;
    for (const selection of selections) {
      const expected = await itemsMatchingElementText(selection);
      const found = await itemsFound(selection);
      expect(found.listed, JSON.stringify(selection)).toEqual(expected);
      expect(found.total, JSON.stringify(selection)).toBe(expected.length);
      expect(found.categorized, JSON.stringify(selection)).toEqual(expected);
      if (expected.length > 0) selectionsWithItems += 1;
      for (const id of expected) matched.add(id);
    }

    // Guard against a comparison that passes because nothing ever matches, or
    // because only one of the two forms was ever asked.
    expect(selectionsWithItems).toBeGreaterThan(100);
    expect(matched.size).toBeGreaterThan(100);
    expect(indexedTotals).toBeGreaterThan(100);
    expect(comparedTotals).toBeGreaterThan(50);

    // An id and a value on different elements, or an element missing either, never match.
    const rare = await itemsFound({ fields: [["rarity", "rare"]], references: [], dimensions: [] });
    for (const found of [rare.listed, rare.categorized]) {
      expect(found).toContain("facet_all");
      expect(found).not.toContain("facet_split");
      expect(found).not.toContain("facet_partial");
    }
  }, 300_000);

  // The statements one search issues (all of them, facets included, unless some are
  // selected), each with the plan PostgreSQL chooses for it on a table large enough
  // to need an index. The extra rows live in a transaction that is rolled back.
  async function plannedStatements(
    params: DiscoverySearchParams,
    fillerSql: string,
    explain: "EXPLAIN (FORMAT JSON)" | "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)",
    select?: (sql: string) => boolean,
  ): Promise<Array<{ sql: string; values: readonly unknown[]; plan: string; buffers: number }>> {
    const planner = await filterPool.connect();
    try {
      await planner.query("BEGIN");
      await planner.query(fillerSql);
      await planner.query("ANALYZE discovery_search_items");
      const statements: Array<{ sql: string; values: readonly unknown[] | undefined }> = [];
      const recording: PgQueryable = {
        query: (sql: string, values?: readonly unknown[]) => {
          statements.push({ sql, values });
          return planner.query(sql, values as unknown[]);
        },
      } as PgQueryable;
      await searchDiscoveryItems(recording, params, {
        queryVocabulary,
        loadFacets: select === undefined,
        loadMarketSummaries: false,
      });
      const planned: Array<{ sql: string; values: readonly unknown[]; plan: string; buffers: number }> = [];
      for (const statement of statements.filter(({ sql }) => select?.(sql) ?? true)) {
        const explained = await planner.query<{ "QUERY PLAN": Array<{ Plan: Record<string, unknown> }> }>(
          `${explain} ${statement.sql}`,
          statement.values as unknown[],
        );
        const top = explained.rows[0]?.["QUERY PLAN"][0]?.Plan ?? {};
        planned.push({
          sql: statement.sql,
          values: statement.values ?? [],
          plan: JSON.stringify(top),
          buffers: Number(top["Shared Hit Blocks"] ?? 0) + Number(top["Shared Read Blocks"] ?? 0),
        });
      }
      return planned;
    } finally {
      await planner.query("ROLLBACK");
      planner.release();
    }
  }

  const SMALL_FILLER = `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, search_text, search_text_simple)
     SELECT 'filler_' || n, 'filler_' || n, 'Filler ' || n, 'active',
            to_tsvector('english', 'filler'), to_tsvector('simple', 'filler')
     FROM generate_series(1, 20000) AS n`;
  const isTotal = (sql: string) => sql.startsWith("SELECT COUNT(*) AS count");
  const isList = (sql: string) => sql.includes("SELECT catalog_item_id");
  const indexConditions = (sql: string) => sql.match(/_filter_values @> \$\d+::jsonb/g)?.length ?? 0;
  // The distinct values a statement asks the indexes for. A statement that scopes
  // several facets repeats its filter, and so the same values, once per scope.
  const indexedValues = (sql: string, values: readonly unknown[]) =>
    new Set(
      [...sql.matchAll(/_filter_values @> \$(\d+)::jsonb/g)].map((match) => String(values[Number(match[1]) - 1])),
    );

  it.each([
    { name: "field", params: { fieldFilters: [{ fieldId: "rarity", value: "rare" }] } },
    { name: "reference", params: { referenceFilters: [{ typeKey: "rarity", referenceId: "rare" }] } },
  ] as const)("lets a total use the $name filter's GIN index", async ({ name, params }) => {
    const planned = await plannedStatements(
      { ...params, includeTotal: true },
      SMALL_FILLER,
      "EXPLAIN (FORMAT JSON)",
      (sql) => isTotal(sql) || isList(sql),
    );
    const total = planned.find(({ sql }) => isTotal(sql));
    const list = planned.find(({ sql }) => isList(sql));
    if (!total || !list) throw new Error("The search issued no total or no list statement.");

    expect(total.plan).toContain(`discovery_search_items_${name}_filter_values_idx`);
    // The ordered, limited list read keeps comparing the stored elements.
    expect(indexConditions(list.sql)).toBe(0);
    expect(list.sql).toContain(`jsonb_array_elements(${name}_filter_values)`);
  });

  it("compares a dimension filter's stored elements in every statement", async () => {
    const planned = await plannedStatements(
      { dimensionFilters: [{ dimensionId: "Finish", optionId: "Rare" }], includeTotal: true },
      SMALL_FILLER,
      "EXPLAIN (FORMAT JSON)",
    );

    expect(planned.length).toBeGreaterThan(2);
    for (const { sql, plan } of planned) {
      expect(indexConditions(sql)).toBe(0);
      expect(plan).not.toContain("discovery_search_items_dimension_filter_values_idx");
    }
  });

  it("bounds the number of index conditions a request can add", async () => {
    const few = await plannedStatements(
      {
        fieldFilters: [{ fieldId: "rarity", value: "rare" }],
        referenceFilters: [{ typeKey: "rarity", referenceId: "rare" }],
        includeTotal: true,
      },
      SMALL_FILLER,
      "EXPLAIN (FORMAT JSON)",
    );
    expect(few.some(({ sql }) => indexConditions(sql) > 0)).toBe(true);
    for (const { sql, values } of few) expect(indexedValues(sql, values).size).toBeLessThanOrEqual(2);

    // A larger selection adds none, however many values it names.
    const larger: DiscoverySearchParams[] = [
      {
        fieldFilters: [
          { fieldId: "rarity", value: "rare" },
          { fieldId: "rarity", value: "5" },
        ],
        referenceFilters: [{ typeKey: "rarity", referenceId: "rare" }],
      },
      {
        fieldFilters: FACET_TEXTS.map((value) => ({ fieldId: "rarity", value })),
        referenceFilters: FACET_TEXTS.map((referenceId) => ({ typeKey: "rarity", referenceId })),
      },
    ];
    for (const params of larger) {
      const planned = await plannedStatements({ ...params, includeTotal: true }, SMALL_FILLER, "EXPLAIN (FORMAT JSON)");
      expect(planned.length).toBeGreaterThan(2);
      for (const { sql, plan } of planned) {
        expect(indexConditions(sql)).toBe(0);
        expect(plan).not.toMatch(/discovery_search_items_(field|reference)_filter_values_idx/);
      }
    }
  }, 60_000);

  it("keeps a list read on its ordering index when a selected value is common and the rows are wide", async () => {
    // Rows whose field values exceed 1 KB carry no column statistics, so the
    // planner cannot tell that nearly every row holds the selected value.
    const wideFiller = `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, status, field_filter_values, search_text, search_text_simple)
       SELECT 'wide_' || n, 'wide_' || n, 'Wide ' || lpad(n::text, 6, '0'), 'active',
              jsonb_build_array(jsonb_build_object('fieldId', 'language', 'value', 'english', 'label', 'Language'))
                || (SELECT jsonb_agg(jsonb_build_object(
                      'fieldId', 'detail ' || part, 'value', md5(n::text || part::text), 'label', repeat('Detail ', 6)))
                    FROM generate_series(1, 12) AS part),
              to_tsvector('english', 'wide'), to_tsvector('simple', 'wide')
       FROM generate_series(1, 20000) AS n`;
    const params: DiscoverySearchParams = { fieldFilters: [{ fieldId: "language", value: "english" }], limit: 24 };
    const firstPage = await plannedStatements(params, wideFiller, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)", isList);
    const cursor = Buffer.from(
      JSON.stringify({
        id: "wide_10000",
        title: "Wide 010000",
        updatedAt: "2026-01-01T00:00:00.000Z",
        rank: 0,
        baseMatch: false,
        lowestPriceAmount: null,
      }),
      "utf8",
    ).toString("base64url");
    const nextPage = await plannedStatements(
      { ...params, cursor },
      wideFiller,
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)",
      isList,
    );

    for (const [list] of [firstPage, nextPage]) {
      if (!list) throw new Error("The search issued no list statement.");
      expect(list.plan).toContain("discovery_search_items_status_title_catalog_item_idx");
      expect(list.plan).not.toContain('"Node Type":"Sort"');
      // Twenty-five rows from 20,000: a read of every match would touch thousands of pages.
      expect(list.buffers).toBeLessThan(1_000);
    }
  }, 120_000);
});

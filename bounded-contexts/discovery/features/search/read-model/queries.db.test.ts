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
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import { module as discoveryModule } from "../../../index";
import {
  getDiscoveryPublicAccountBySlug,
  getDiscoveryPublicListingBySlug,
} from "../../../support/market-support/queries";
import { discoveryItemSearchRoutes } from "../api/route";
import { buildSimpleSearchQuery, foldSearchDiacritics } from "../domain/normalization";
import { decodeQueryVocabulary, queryVocabularyPolicy } from "../domain/query-vocabulary-policy";
import { listCardVariants } from "./card-variant";
import { createDiscoverySearchEmbeddingEnrichment } from "./embedding-enrichment";
import { refreshAllSearchIndexMarketSignals } from "./market-signals";
import { proveNativeSuggestions, type SuggestionViewPublication } from "./native-suggestion-parity.test-support";
import { rebuildDiscoverySearchIndex } from "./projection";
import { discoverySearchSchemaMigrations } from "./schema";
import {
  discoverySearchCursorState,
  searchDiscoveryItems,
  searchDiscoveryItemsByNaturalKey,
  searchDiscoverySemanticItems,
  type DiscoverySearchParams,
} from "./queries";
import { findSimilarDiscoveryItems } from "./similar-items";
import { installSimilarItemsReaderView } from "./similar-items-reader-views";
import suggestionParity from "./suggestion-parity.fixture.json";
import { readRustSuggestions } from "./suggestion-parity.test-support";
import { installDiscoverySuggestionReaderView } from "./suggestion-reader-view";
import { suggestDiscoveryItems } from "./suggestions";
import { searchEmbeddingWaitingSql } from "./waiting-embeddings";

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
      (catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple,
       blueprint_id, field_filter_values)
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
      const printings = new Map(suggestionParity.printings.map((printing) => [printing.catalogItemId, printing]));
      const expectedItems = new Map(
        suggestionParity.rows.map(({ catalogItemId, title, subtitle, slug, category }) => [
          catalogItemId,
          {
            catalogItemId,
            title,
            subtitle,
            slug,
            category,
            cardVariant: printings.get(catalogItemId)?.cardVariant ?? null,
          },
        ]),
      );
      try {
        for (const row of suggestionParity.rows) {
          const printing = printings.get(row.catalogItemId);
          await pool.query(
            `INSERT INTO discovery_search_items
             (catalog_item_id, title, subtitle, slug, category_names, set_code, status, search_text, search_text_simple,
              blueprint_id, field_filter_values)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, setweight(to_tsvector('english', $8), $10::"char"),
                   setweight(to_tsvector('simple', $9), $10::"char"), $11, $12::jsonb)`,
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
              printing?.blueprintId ?? null,
              JSON.stringify(
                printing ? [{ fieldId: catalogSeedIds.fields.cardVariant, valueLabel: printing.valueLabel }] : [],
              ),
            ],
          );
        }
        const samples: { path: string; response: unknown }[] = [];
        await withSuggestionParityReader(async (reader) => {
          const app = discoveryItemSearchRoutes({
            suggestItems: (query, limit) => suggestDiscoveryItems(reader, query, fixtureVocabulary, limit),
            searchItems: unused,
            previewBulkAdd: unused,
            listCardVariants: unused,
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
                listCardVariants: unused,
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
      listCardVariants: unused,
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

// Every statement of a search asks each field or reference filter group one
// question: does one of the item's stored (id, value) texts equal one of the
// selected ones? The texts come from discovery_search_facet_tokens, and two GIN
// indexes hold them (#13779). A dimension group compares its stored elements.
// The answers must equal comparing each stored element's text, the form this
// replaced for fields and references, for whatever the columns hold, with or
// without the indexes.
const FACET_KINDS = [
  {
    name: "field",
    column: "field_filter_values",
    idKey: "fieldId",
    valueKey: "value",
    lowerCase: true,
    indexed: true,
  },
  {
    name: "reference",
    column: "reference_filter_values",
    idKey: "typeKey",
    valueKey: "referenceId",
    lowerCase: true,
    indexed: true,
  },
  {
    name: "dimension",
    column: "dimension_filter_values",
    idKey: "dimensionId",
    valueKey: "optionId",
    lowerCase: false,
    indexed: false,
  },
] as const;
type FacetKind = (typeof FACET_KINDS)[number];
const FACET_IDS = [
  "rarity",
  "card type",
  'quo"te',
  "back\\slash",
  "n\u00famero",
  "Finish",
  "1",
  "11",
  "a",
  "a:b",
] as const;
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
  // With the ids above, these put the same characters on either side of the
  // boundary between an id and a value.
  ":x",
  "1:x",
  "b:c",
  "c",
] as const;
// Text a visitor could send that is stored nowhere, differs only by case or
// padding, carries an unpaired surrogate (sent to PostgreSQL as U+FFFD), or is
// how PostgreSQL writes a stored value that is not a string.
const FACET_SELECTION_EXTRAS = [
  "missing",
  " RARE ",
  "TRUE",
  "",
  "bad\ud800pair",
  "rare,5",
  '{"value":"rare"}',
  '["rare"]',
  '{"k": "rare"}',
  "7.50",
  "false",
] as const;
// Values around the longest text the index keeps for the id "rarity" (512
// characters with the id's length and a colon), in one-byte and four-byte
// characters, and one far longer that does not compress.
const FACET_LONG_TEXTS = [
  "x".repeat(504),
  "x".repeat(505),
  "\ud83d\ude00".repeat(504),
  "\ud83d\ude00".repeat(505),
  (() => {
    const random = facetRandom(512);
    return Array.from({ length: 6_000 }, () => facetPick(random, [..."abcdefghijklmnopqrstuvwxyz0123456789"])).join("");
  })(),
] as const;
const INDEXED_FACET_KINDS = FACET_KINDS.filter(({ indexed }) => indexed);
const FACET_TOKEN_INDEXES = INDEXED_FACET_KINDS.map(({ name }) => `discovery_search_items_${name}_tokens_idx`);
const FACET_TOKEN_INDEX_MIGRATION = "20261226_discovery_search_facet_token_indexes";
const FACET_TOKEN_STATISTICS_MIGRATION = "20261226_discovery_search_facet_token_statistics";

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

function facetSelections(): FacetSelection[] {
  const random = facetRandom(2_026);
  const ids = [...FACET_IDS, " rarity ", "unknown", "5", "1:"];
  const texts = [...FACET_TEXTS, ...FACET_SELECTION_EXTRAS];
  const pairs = (most: number): FacetPair[] =>
    Array.from({ length: Math.floor(random() * (most + 1)) }, () => [facetPick(random, ids), facetPick(random, texts)]);
  return [
    { fields: [["rarity", "rare"]], references: [["rarity", "rare"]], dimensions: [["Finish", "Rare"]] },
    { fields: [["rarity", "bad\ud800pair"]], references: [], dimensions: [] },
    ...ids.flatMap((id) =>
      texts.flatMap((text): FacetSelection[] => [
        { fields: [[id, text]], references: [], dimensions: [] },
        { fields: [], references: [[id, text]], dimensions: [] },
        { fields: [], references: [], dimensions: [[id, text]] },
      ]),
    ),
    // Several values: in one group, and in two groups of one kind or of two.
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
    // Values longer than the index keeps, alone and beside one it holds.
    ...FACET_LONG_TEXTS.flatMap((text): FacetSelection[] => [
      { fields: [["rarity", text]], references: [], dimensions: [] },
      { fields: [], references: [["rarity", text]], dimensions: [] },
      { fields: [], references: [], dimensions: [["rarity", text]] },
      {
        fields: [
          ["rarity", "rare"],
          ["rarity", text],
        ],
        references: [["rarity", text]],
        dimensions: [["Finish", "Rare"]],
      },
    ]),
    // Every value of one id at once, in each kind.
    {
      fields: texts.map((text): FacetPair => ["rarity", text]),
      references: texts.map((text): FacetPair => ["1", text]),
      dimensions: texts.map((text): FacetPair => ["Finish", text]),
    },
  ];
}

describe("searchDiscoveryItems field, reference and dimension filters", () => {
  let filterPool: PgTransactionalPool;

  const selectedPairs = (selection: FacetSelection, kind: FacetKind) =>
    kind.name === "field" ? selection.fields : kind.name === "reference" ? selection.references : selection.dimensions;
  const facetGroupKey = (kind: string, id: string) => JSON.stringify([kind, id]);

  // The comparison this change replaced for fields and references, kept here as
  // the reference answer: the active items whose stored elements hold a selected
  // value of every selected group, with one group or whole kinds left out.
  function elementTextScope(
    selection: FacetSelection,
    leaveOut: { kinds?: readonly FacetKind["name"][]; group?: { kind: FacetKind["name"]; id: string } } = {},
  ) {
    const conditions = ["item.status = 'active'"];
    const values: unknown[] = [];
    for (const kind of FACET_KINDS) {
      if (leaveOut.kinds?.includes(kind.name)) continue;
      for (const [id, texts] of facetGroups(selectedPairs(selection, kind), kind.lowerCase)) {
        if (leaveOut.group?.kind === kind.name && leaveOut.group.id === id) continue;
        values.push(id, texts);
        conditions.push(
          `EXISTS (
             SELECT 1
             FROM jsonb_array_elements(item.${kind.column}) AS facet(value)
             WHERE facet.value->>'${kind.idKey}' = $${values.length - 1}
               AND facet.value->>'${kind.valueKey}' = ANY($${values.length}::text[])
           )`,
        );
      }
    }
    return { where: conditions.join(" AND "), values };
  }

  async function itemsMatchingElementText(selection: FacetSelection): Promise<string[]> {
    const scope = elementTextScope(selection);
    const result = await filterPool.query<{ catalog_item_id: string }>(
      `SELECT item.catalog_item_id FROM discovery_search_items AS item
       WHERE ${scope.where} ORDER BY item.catalog_item_id`,
      scope.values,
    );
    return result.rows.map((row) => row.catalog_item_id);
  }

  // The filter groups a search offers, and how many items hold each value of a
  // group, counted from the stored elements. References and dimensions count an
  // item once however often it repeats a group or a value. Fields count each
  // element: the search projection lists a field once in an item (proved on its
  // own rows in tests/projection-row-identity.db.test.ts), and search relies on
  // that. The rows seeded here are not the projection's and do repeat fields, so
  // this also shows what a repeat would do: the item counts once for each.
  async function facetsFromElementText(selection: FacetSelection) {
    const summaries: string[] = [];
    const valueCounts = new Map<string, string[]>();
    for (const kind of FACET_KINDS) {
      const items = kind.name === "field" ? "COUNT(*)" : "COUNT(DISTINCT item.catalog_item_id)";
      const selected = facetGroups(selectedPairs(selection, kind), kind.lowerCase);
      const countValues = async (scope: ReturnType<typeof elementTextScope>) =>
        (
          await filterPool.query<{ id: string | null; value: string | null; count: number }>(
            `SELECT facet.value->>'${kind.idKey}' AS id, facet.value->>'${kind.valueKey}' AS value,
                    ${items}::integer AS count
             FROM discovery_search_items AS item
             CROSS JOIN LATERAL jsonb_array_elements(item.${kind.column}) AS facet(value)
             WHERE ${scope.where}
             GROUP BY 1, 2`,
            scope.values,
          )
        ).rows;
      const record = (id: string, rows: Awaited<ReturnType<typeof countValues>>) =>
        valueCounts.set(
          facetGroupKey(kind.name, id),
          rows
            .filter((row) => row.id === id)
            .map(({ value, count }) =>
              JSON.stringify([value, Number(count), value !== null && (selected.get(id) ?? []).includes(value)]),
            )
            .sort(),
        );
      // A group's values are counted with the group's own selection left out.
      const withEverySelection = await countValues(elementTextScope(selection));
      for (const id of new Set(withEverySelection.map((row) => row.id))) {
        if (id !== null && !selected.has(id)) record(id, withEverySelection);
      }
      for (const id of selected.keys()) {
        record(id, await countValues(elementTextScope(selection, { group: { kind: kind.name, id } })));
      }

      // Dimension groups are offered for the items the other kinds select.
      const scope = elementTextScope(selection, kind.name === "dimension" ? { kinds: ["dimension"] } : {});
      const summarized = await filterPool.query<{
        id: string;
        label: string;
        coverage: number;
        distinct_count: number;
      }>(
        `SELECT id, label, coverage, distinct_count
         FROM (
           SELECT facet.value->>'${kind.idKey}' AS id, MAX(facet.value->>'label') AS label,
                  ${items}::integer AS coverage,
                  COUNT(DISTINCT facet.value->>'${kind.valueKey}')::integer AS distinct_count
           FROM discovery_search_items AS item
           CROSS JOIN LATERAL jsonb_array_elements(item.${kind.column}) AS facet(value)
           WHERE ${scope.where}${kind.name === "field" ? " AND COALESCE(facet.value->>'valueType', '') <> 'reference'" : ""}
           GROUP BY 1
         ) AS summaries
         WHERE id IS NOT NULL AND label IS NOT NULL AND distinct_count > 0`,
        scope.values,
      );
      for (const row of summarized.rows) {
        summaries.push(
          JSON.stringify([kind.name, row.id, row.label, Number(row.coverage), Number(row.distinct_count)]),
        );
      }
    }
    return { summaries: summaries.sort(), valueCounts };
  }

  function searchParams(selection: FacetSelection): DiscoverySearchParams {
    return {
      fieldFilters: selection.fields.map(([fieldId, value]) => ({ fieldId, value })),
      referenceFilters: selection.references.map(([typeKey, referenceId]) => ({ typeKey, referenceId })),
      dimensionFilters: selection.dimensions.map(([dimensionId, optionId]) => ({ dimensionId, optionId })),
    };
  }

  // The list read, the total, the category counts and the facets each answer for
  // themselves. Every seeded item is its own category, so the counts name each match.
  async function itemsFound(selection: FacetSelection, loadFacets = true) {
    const summaries: string[] = [];
    const recording = {
      query: async (sql: string, values?: readonly unknown[]) => {
        const result = await filterPool.query<Record<string, unknown>>(sql, values as unknown[]);
        if (sql.includes("'field'::text AS kind")) {
          for (const row of result.rows) {
            summaries.push(
              JSON.stringify([row.kind, row.id, row.label, Number(row.coverage), Number(row.distinct_count)]),
            );
          }
        }
        return result;
      },
    } as PgQueryable;
    const page = await searchDiscoveryItems(
      recording,
      { ...searchParams(selection), limit: 200, includeTotal: true },
      { queryVocabulary, loadFacets, loadMarketSummaries: false },
    );
    expect(page.nextCursor).toBeNull();
    return {
      listed: page.items.map((item) => item.catalog_item_id).sort(),
      total: page.total,
      categorized: page.category_counts.map(({ slug, count }) => (count === 1 ? slug : `${slug} x${count}`)).sort(),
      summaries: summaries.sort(),
      groups: page.facets.map((group) => ({
        key: facetGroupKey(group.kind, group.id),
        values: group.values.map(({ id, count, selected }) => JSON.stringify([id, count, selected])).sort(),
      })),
    };
  }

  // Compares the items and the total of every selection. Counting every facet again costs
  // several scans each, so of the selections of one value only every seventh is counted.
  // Returns how many selections matched an item, how many items were matched at
  // all, and how many facet groups and values were compared.
  async function expectTheElementTextAnswer(selections: readonly FacetSelection[]) {
    const matched = new Set<string>();
    let selectionsWithItems = 0;
    let groupsCompared = 0;
    let valuesCompared = 0;
    for (const [index, selection] of selections.entries()) {
      const label = JSON.stringify(selection);
      const selectedValues = selection.fields.length + selection.references.length + selection.dimensions.length;
      const compareFacets = selectedValues !== 1 || index % 7 === 0;
      const expected = await itemsMatchingElementText(selection);
      const found = await itemsFound(selection, compareFacets);
      expect(found.listed, label).toEqual(expected);
      expect(found.total, label).toBe(expected.length);
      if (expected.length > 0) selectionsWithItems += 1;
      for (const id of expected) matched.add(id);
      if (!compareFacets) continue;
      const facets = await facetsFromElementText(selection);
      expect(found.categorized, label).toEqual(expected);
      expect(found.summaries, label).toEqual(facets.summaries);
      for (const group of found.groups) {
        expect(group.values, `${group.key} of ${label}`).toEqual(facets.valueCounts.get(group.key));
        groupsCompared += 1;
        valuesCompared += group.values.length;
      }
    }
    return { selectionsWithItems, itemsMatched: matched.size, groupsCompared, valuesCompared };
  }

  const tokenIndexes = async () =>
    (
      await filterPool.query<{ name: string; oid: number; valid: boolean; definition: string }>(
        `SELECT c.relname AS name, i.indexrelid AS oid, i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname = ANY($1::text[]) ORDER BY c.relname`,
        [FACET_TOKEN_INDEXES],
      )
    ).rows;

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
    > = Array.from({ length: 180 }, (_, index) => [
      `facet_${String(index).padStart(3, "0")}`,
      index % 20 === 19 ? "archived" : "active",
      elements("fieldId", "value"),
      elements("typeKey", "referenceId"),
      elements("dimensionId", "optionId"),
    ]);
    // What ->> reads from a value that is not a string, an empty string, or a missing key.
    const odd = (idKey: string, valueKey: string) => [
      { [idKey]: "rarity", [valueKey]: 5 },
      { [idKey]: "rarity", [valueKey]: 7.5 },
      { [idKey]: "rarity", [valueKey]: true },
      { [idKey]: "rarity", [valueKey]: null },
      { [idKey]: "rarity", [valueKey]: ["rare"] },
      { [idKey]: "rarity", [valueKey]: { k: "rare" } },
      { [idKey]: "rarity", [valueKey]: "" },
      { [idKey]: "", [valueKey]: "rare" },
      { [idKey]: 5, [valueKey]: "rare" },
      { [idKey]: null, [valueKey]: "rare" },
      { [idKey.toUpperCase()]: "rarity", [valueKey.toUpperCase()]: "rare" },
      "rarity",
      ["rarity", "rare"],
      null,
    ];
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
      ["facet_odd", "active", odd("fieldId", "value"), odd("typeKey", "referenceId"), odd("dimensionId", "optionId")],
      [
        "facet_long",
        "active",
        FACET_LONG_TEXTS.map((value) => ({ fieldId: "rarity", value })),
        FACET_LONG_TEXTS.map((referenceId) => ({ typeKey: "rarity", referenceId })),
        FACET_LONG_TEXTS.map((optionId) => ({ dimensionId: "rarity", optionId })),
      ],
      // The same characters, split between id and value at different places.
      [
        "facet_boundary_a",
        "active",
        [{ fieldId: "1", value: "1:x" }],
        [{ typeKey: "a", referenceId: "b:c" }],
        [{ dimensionId: "1", optionId: "1:x" }],
      ],
      [
        "facet_boundary_b",
        "active",
        [{ fieldId: "11", value: ":x" }],
        [{ typeKey: "a:b", referenceId: "c" }],
        [{ dimensionId: "11", optionId: ":x" }],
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
    const { selectionsWithItems, itemsMatched, groupsCompared, valuesCompared } =
      await expectTheElementTextAnswer(facetSelections());
    // Guard against a comparison that passes because nothing ever matches.
    expect(selectionsWithItems).toBeGreaterThan(150);
    expect(itemsMatched).toBeGreaterThan(150);
    expect(groupsCompared).toBeGreaterThan(500);
    expect(valuesCompared).toBeGreaterThan(4_000);

    const found = async (selection: Partial<FacetSelection>) =>
      (await itemsFound({ fields: [], references: [], dimensions: [], ...selection })).listed;
    // An id and a value on different elements, or an element missing either, never match.
    const rare = await found({ fields: [["rarity", "rare"]] });
    expect(rare).toContain("facet_all");
    for (const id of ["facet_split", "facet_partial", "facet_odd"]) expect(rare).not.toContain(id);
    // A value that is not a string matches the text PostgreSQL writes for it.
    for (const value of ["5", "7.5", "true", '["rare"]', '{"k": "rare"}']) {
      expect(await found({ fields: [["rarity", value]] }), value).toContain("facet_odd");
      expect(await found({ dimensions: [["rarity", value]] }), value).toContain("facet_odd");
    }
    expect(await found({ fields: [["rarity", "null"]] })).not.toContain("facet_odd");
    expect(await found({ fields: [["5", "rare"]] })).toContain("facet_odd");
    // A value longer than the index keeps is stored beside the index and still found.
    for (const text of FACET_LONG_TEXTS) {
      expect(await found({ fields: [["rarity", text]] }), String(text.length)).toEqual(["facet_long"]);
      expect(await found({ references: [["rarity", text]] }), String(text.length)).toEqual(["facet_long"]);
      expect(await found({ dimensions: [["rarity", text]] }), String(text.length)).toEqual(["facet_long"]);
    }
    const kept = await filterPool.query<{ kept: number; stored: number; longest: number }>(
      `SELECT cardinality(texts) AS kept, jsonb_array_length(field_filter_values) AS stored,
              (SELECT max(length(text)) FROM unnest(texts) AS text) AS longest
       FROM discovery_search_items,
            LATERAL discovery_search_facet_tokens(field_filter_values, 'fieldId', 'value') AS texts
       WHERE catalog_item_id = 'facet_long'`,
    );
    expect(kept.rows[0]).toEqual({ kept: 2, stored: FACET_LONG_TEXTS.length, longest: 512 });
    // The same characters with the boundary elsewhere are a different id and value.
    const boundaries: ReadonlyArray<readonly [Partial<FacetSelection>, holder: string, other: string]> = [
      [{ fields: [["1", "1:x"]] }, "facet_boundary_a", "facet_boundary_b"],
      [{ fields: [["11", ":x"]] }, "facet_boundary_b", "facet_boundary_a"],
      [{ references: [["a", "b:c"]] }, "facet_boundary_a", "facet_boundary_b"],
      [{ references: [["a:b", "c"]] }, "facet_boundary_b", "facet_boundary_a"],
      [{ dimensions: [["1", "1:x"]] }, "facet_boundary_a", "facet_boundary_b"],
      [{ dimensions: [["11", ":x"]] }, "facet_boundary_b", "facet_boundary_a"],
    ];
    for (const [selection, holder, other] of boundaries) {
      const items = await found(selection);
      expect(items, JSON.stringify(selection)).toContain(holder);
      expect(items, JSON.stringify(selection)).not.toContain(other);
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
  ): Promise<Array<{ sql: string; values: readonly unknown[]; plan: string; buffers: number; rows: number }>> {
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
      const planned: Array<{ sql: string; values: readonly unknown[]; plan: string; buffers: number; rows: number }> =
        [];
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
          rows: Number(top["Actual Rows"] ?? 0),
        });
      }
      return planned;
    } finally {
      await planner.query("ROLLBACK");
      planner.release();
    }
  }

  it("lists the first page's filter values as a read of each group would, in one statement", async () => {
    const elements = (n: number) => {
      const year = String(1950 + (n % 60));
      const era = n % 2 === 0 ? { id: "early", date: "1999-01-09" } : { id: "late", date: "2024-11-08" };
      return {
        fields: [
          { fieldId: "release_year", value: year, valueLabel: year, label: "Release Year", sortKind: "number-desc" },
          // The label repeats, so the value decides between equal counts.
          { fieldId: "finish", value: `finish_${n % 7}`, valueLabel: `Finish ${n % 2}`, label: "Finish" },
          // One item can hold a value twice, a value without a label, and a reference as a field.
          { fieldId: "finish", value: `finish_${n % 7}`, valueLabel: `Finish ${n % 2}`, label: "Finish" },
          { fieldId: "finish", value: "plain", label: "Finish" },
          { fieldId: "expansion_field", value: era.id, valueType: "reference", label: "Expansion" },
        ].map((element) => (element.sortKind ? { ...element, sortValue: element.value } : element)),
        references: [
          {
            typeKey: "expansion",
            referenceId: era.id,
            referenceLabel: era.id,
            label: "Expansion",
            sortKind: "date-desc",
            sortValue: era.date,
          },
          // Reference types without an order of their own count most items first.
          ...["rare", "common"].slice(n % 3 === 0 ? 0 : 1).map((id) => ({
            typeKey: "rarity",
            referenceId: id,
            referenceLabel: id,
            label: "Rarity",
          })),
        ],
        dimensions: [
          ...[9, 10, 9.5].map((grade, displayOrder) => ({
            dimensionId: "grade",
            optionId: `grade_${grade}`,
            optionLabel: String(grade),
            label: "Grade",
            valueKind: "numeric",
            numericValue: grade,
            displayOrder,
          })),
          ...["near_mint", "damaged", "played"].map((condition, index) => ({
            dimensionId: "condition",
            optionId: condition,
            optionLabel: condition,
            label: "Condition",
            valueKind: "ordered",
            displayOrder: [0, 6, 3][index],
          })),
          ...(n % 4 === 0 ? ["foil", "normal"] : ["normal"]).map((variant) => ({
            dimensionId: "variant",
            optionId: variant,
            optionLabel: variant,
            label: "Variant",
            valueKind: "unordered",
          })),
        ],
      };
    };
    const reader = await filterPool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("DELETE FROM discovery_search_items");
      for (let n = 0; n < 120; n += 1) {
        const { fields, references, dimensions } = elements(n);
        await reader.query(
          `INSERT INTO discovery_search_items
             (catalog_item_id, slug, title, status, field_filter_values, reference_filter_values,
              dimension_filter_values, search_text, search_text_simple)
           VALUES ($1, $1, $1, 'active', $2::jsonb, $3::jsonb, $4::jsonb,
                   to_tsvector('english', 'facet'), to_tsvector('simple', 'facet'))`,
          [`listed_${n}`, JSON.stringify(fields), JSON.stringify(references), JSON.stringify(dimensions)],
        );
      }
      const statements: string[] = [];
      const recording = {
        query: (sql: string, values?: readonly unknown[]) => {
          statements.push(sql);
          return reader.query(sql, values as unknown[]);
        },
      } as PgQueryable;
      const options = { queryVocabulary, loadMarketSummaries: false };
      const { facets } = await searchDiscoveryItems(recording, {}, options);

      expect(statements.filter((sql) => sql.includes("facet_rank"))).toHaveLength(1);
      const listed = Object.fromEntries(
        facets.map(({ id, values }) => [id, values.map((value) => [value.id, value.count])]),
      );
      expect(Object.keys(listed).sort()).toEqual([
        "condition",
        "expansion",
        "finish",
        "grade",
        "rarity",
        "release_year",
        "variant",
      ]);
      expect(listed.release_year).toEqual(Array.from({ length: 50 }, (_, index) => [String(2009 - index), 2]));
      expect(listed.expansion).toEqual([
        ["late", 60],
        ["early", 60],
      ]);
      expect(listed.rarity).toEqual([
        ["common", 120],
        ["rare", 40],
      ]);
      expect(listed.grade).toEqual([
        ["grade_10", 120],
        ["grade_9.5", 120],
        ["grade_9", 120],
      ]);
      expect(listed.condition).toEqual([
        ["near_mint", 120],
        ["played", 120],
        ["damaged", 120],
      ]);
      expect(listed.variant).toEqual([
        ["normal", 120],
        ["foil", 30],
      ]);

      // A group with a selection is read on its own, with that selection left out of its
      // counts and the selected value first. Selecting the first value changes nothing else.
      for (const group of facets) {
        const first = group.values[0]!.id;
        const selection: DiscoverySearchParams =
          group.kind === "field"
            ? { fieldFilters: [{ fieldId: group.id, value: first }] }
            : group.kind === "reference"
              ? { referenceFilters: [{ typeKey: group.id, referenceId: first }] }
              : { dimensionFilters: [{ dimensionId: group.id, optionId: first }] };
        const selected = await searchDiscoveryItems(recording, selection, options);
        const read = selected.facets.find(({ kind, id }) => kind === group.kind && id === group.id);
        expect(read?.values, group.id).toEqual(
          group.values.map((value, index) => ({ ...value, selected: index === 0 })),
        );
      }
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  }, 60_000);

  const SMALL_FILLER = `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, search_text, search_text_simple)
     SELECT 'filler_' || n, 'filler_' || n, 'Filler ' || n, 'active',
            to_tsvector('english', 'filler'), to_tsvector('simple', 'filler')
     FROM generate_series(1, 20000) AS n`;
  // Rows whose field values, and the texts stored for them, are each wider than 1 KB.
  const wideFieldValues = (n: string) =>
    `jsonb_build_array(jsonb_build_object('fieldId', 'language', 'value', 'english', 'label', 'Language'))
       || (SELECT jsonb_agg(jsonb_build_object(
             'fieldId', 'detail ' || part, 'value', md5(${n}::text || part::text), 'label', repeat('Detail ', 6)))
           FROM generate_series(1, 28) AS part)`;
  const WIDE_FILLER = `INSERT INTO discovery_search_items
       (catalog_item_id, slug, title, status, field_filter_values, search_text, search_text_simple)
     SELECT 'wide_' || n, 'wide_' || n, 'Wide ' || lpad(n::text, 6, '0'), 'active', ${wideFieldValues("n")},
            to_tsvector('english', 'wide'), to_tsvector('simple', 'wide')
     FROM generate_series(1, 8000) AS n`;
  const isTotal = (sql: string) => sql.startsWith("SELECT COUNT(*) AS count");
  const isList = (sql: string) => sql.includes("SELECT catalog_item_id");
  // The bindings a statement compares stored texts with. A statement that scopes
  // several facets repeats its filter, and so the same binding, once per scope.
  const tokenBindings = (sql: string, values: readonly unknown[]) =>
    new Set(
      [...sql.matchAll(/discovery_search_facet_tokens\([\w.]+, '\w+', '\w+'\) && \$(\d+)::text\[\]/g)].map((match) =>
        JSON.stringify(values[Number(match[1]) - 1]),
      ),
    );

  it.each([
    { name: "field", params: { fieldFilters: [{ fieldId: "rarity", value: "rare" }] } },
    { name: "reference", params: { referenceFilters: [{ typeKey: "rarity", referenceId: "rare" }] } },
  ] as const)(
    "finds the items of a selected $name value from its index in every statement",
    async ({ name, params }) => {
      const planned = await plannedStatements({ ...params, includeTotal: true }, SMALL_FILLER, "EXPLAIN (FORMAT JSON)");

      expect(planned.length).toBeGreaterThan(2);
      expect(planned.some(({ sql }) => isTotal(sql))).toBe(true);
      expect(planned.some(({ sql }) => isList(sql))).toBe(true);
      for (const { sql, plan } of planned) {
        // The facet a statement counts leaves its own selection out.
        if (!sql.includes(`discovery_search_facet_tokens(${name}_filter_values`)) continue;
        expect(plan, sql).toContain(`discovery_search_items_${name}_tokens_idx`);
      }
    },
  );

  it("compares the stored elements of a selected dimension value in every statement", async () => {
    const planned = await plannedStatements(
      { dimensionFilters: [{ dimensionId: "Finish", optionId: "Rare" }], includeTotal: true },
      SMALL_FILLER,
      "EXPLAIN (FORMAT JSON)",
    );

    expect(planned.length).toBeGreaterThan(2);
    expect(planned.some(({ sql }) => isTotal(sql))).toBe(true);
    expect(planned.some(({ sql }) => isList(sql))).toBe(true);
    for (const { sql, plan } of planned) {
      expect(sql).not.toMatch(/discovery_search_facet_tokens\([\w.]*dimension_filter_values/);
      expect(plan, sql).not.toContain("_tokens_idx");
    }
  });

  it("asks one index condition per field or reference group", async () => {
    const selection: FacetSelection = {
      fields: [...FACET_TEXTS, ...FACET_SELECTION_EXTRAS].map((text): FacetPair => ["language", text]),
      references: FACET_TEXTS.map((text): FacetPair => ["rarity", text]),
      dimensions: [],
    };
    const planned = await plannedStatements(
      { ...searchParams(selection), includeTotal: true },
      WIDE_FILLER,
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)",
    );

    expect(planned.length).toBeGreaterThan(2);
    for (const { sql, values } of planned) expect(tokenBindings(sql, values).size).toBeLessThanOrEqual(2);
    const total = planned.find(({ sql }) => isTotal(sql));
    const list = planned.find(({ sql }) => isList(sql));
    if (!total || !list) throw new Error("The search issued no total or no list statement.");
    // No stored row holds a selected value. The indexes answer that without
    // visiting the rows.
    for (const { plan, buffers, rows } of [total, list]) {
      expect(plan).toMatch(/discovery_search_items_(field|reference)_tokens_idx/);
      expect(buffers).toBeLessThan(2_000);
      expect(rows).toBeLessThanOrEqual(1);
    }
  }, 120_000);

  it("reads a page through its ordering index when most items hold the selected value", async () => {
    const widths = await filterPool.query<{ stored: number; texts: number }>(
      `SELECT pg_column_size(wide.value) AS stored,
              pg_column_size(discovery_search_facet_tokens(wide.value, 'fieldId', 'value')) AS texts
       FROM (SELECT ${wideFieldValues("1")} AS value) AS wide`,
    );
    expect(widths.rows[0]!.stored).toBeGreaterThan(1_024);
    expect(widths.rows[0]!.texts).toBeGreaterThan(1_024);

    const params: DiscoverySearchParams = { fieldFilters: [{ fieldId: "language", value: "english" }], limit: 24 };
    const firstPage = await plannedStatements(params, WIDE_FILLER, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)", isList);
    const cursor = Buffer.from(
      JSON.stringify({
        id: "wide_4000",
        title: "Wide 004000",
        updatedAt: "2026-01-01T00:00:00.000Z",
        rank: 0,
        baseMatch: false,
        lowestPriceAmount: null,
      }),
      "utf8",
    ).toString("base64url");
    const nextPage = await plannedStatements(
      { ...params, cursor },
      WIDE_FILLER,
      "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)",
      isList,
    );

    for (const [list] of [firstPage, nextPage]) {
      if (!list) throw new Error("The search issued no list statement.");
      expect(list.plan).toContain("discovery_search_items_status_title_catalog_item_idx");
      expect(list.plan).not.toContain('"Node Type":"Sort"');
      // Twenty-five rows of the 8,000 that match.
      expect(list.buffers).toBeLessThan(1_000);
    }
  }, 120_000);

  // Runs after the tests that rely on the indexes, because it rebuilds them.
  it("answers the same without the indexes, during a build and after an interrupted one, and keeps them once built", async () => {
    // The selections of one value repeat field, reference, dimension: a step that shares no
    // factor with that pattern samples all three.
    const sample = facetSelections().filter((_, index) => index % 13 === 0);
    const built = await tokenIndexes();
    expect(built.map(({ name, valid }) => ({ name, valid }))).toEqual(
      [...FACET_TOKEN_INDEXES].sort().map((name) => ({ name, valid: true })),
    );
    for (const { definition } of built) expect(definition).toContain("USING gin (discovery_search_facet_tokens(");

    await filterPool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
      FACET_TOKEN_INDEX_MIGRATION,
    ]);
    for (const name of FACET_TOKEN_INDEXES) await filterPool.query(`DROP INDEX CONCURRENTLY ${name}`);
    expect((await expectTheElementTextAnswer(sample)).selectionsWithItems).toBeGreaterThan(40);

    // A build in progress: it has registered its index and waits for a writer that began before it.
    const writer = await filterPool.connect();
    const builder = await filterPool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE discovery_search_items IN ROW EXCLUSIVE MODE");
      const building = builder.query(
        `CREATE INDEX CONCURRENTLY ${FACET_TOKEN_INDEXES[0]} ON discovery_search_items
           USING gin (discovery_search_facet_tokens(field_filter_values, 'fieldId', 'value'))`,
      );
      building.catch(() => undefined);
      await expect
        .poll(async () => (await tokenIndexes()).map(({ valid }) => valid), { timeout: 30_000 })
        .toEqual([false]);
      expect((await expectTheElementTextAnswer(sample)).selectionsWithItems).toBeGreaterThan(40);
      await writer.query("COMMIT");
      await building;
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      writer.release();
      builder.release();
    }
    expect((await tokenIndexes()).map(({ valid }) => valid)).toEqual([true]);
    await filterPool.query(`DROP INDEX CONCURRENTLY ${FACET_TOKEN_INDEXES[0]}`);

    // A build that fails part-way leaves an invalid index behind, as an interrupted one does.
    await expect(
      filterPool.query(
        `CREATE INDEX CONCURRENTLY ${FACET_TOKEN_INDEXES[0]} ON discovery_search_items ((1 / (length(status) - length(status))))`,
      ),
    ).rejects.toThrow(/division by zero/);
    expect((await tokenIndexes()).map(({ name, valid }) => ({ name, valid }))).toEqual([
      { name: FACET_TOKEN_INDEXES[0], valid: false },
    ]);
    expect((await expectTheElementTextAnswer(sample)).selectionsWithItems).toBeGreaterThan(40);

    await bootstrapContextDatabase(discoveryModule, filterPool);
    const rebuilt = await tokenIndexes();
    expect(rebuilt.map(({ name, valid, definition }) => ({ name, valid, definition }))).toEqual(
      built.map(({ name, valid, definition }) => ({ name, valid, definition })),
    );
    expect((await expectTheElementTextAnswer(sample)).selectionsWithItems).toBeGreaterThan(40);

    await bootstrapContextDatabase(discoveryModule, filterPool);
    expect(await tokenIndexes()).toEqual(rebuilt);

    // A Search Index rebuild swaps in a new table, which carries the indexes over.
    const servingIndexes = async () =>
      (
        await filterPool.query<{ name: string; definition: string; valid: boolean }>(
          `SELECT indexrelid::regclass::text AS name, pg_get_indexdef(indexrelid) AS definition, indisvalid AS valid
           FROM pg_index
           WHERE indrelid = 'discovery_search_items'::regclass
             AND pg_get_indexdef(indexrelid) LIKE '%discovery_search_facet_tokens(%'`,
        )
      ).rows;
    const expectOneValidIndexPerKind = (indexes: Awaited<ReturnType<typeof servingIndexes>>) => {
      expect(indexes.map(({ valid }) => valid)).toEqual(INDEXED_FACET_KINDS.map(() => true));
      for (const { column } of INDEXED_FACET_KINDS) {
        expect(indexes.filter(({ definition }) => definition.includes(`facet_tokens(${column},`))).toHaveLength(1);
      }
    };
    await withPgTransaction(filterPool, (db) => rebuildDiscoverySearchIndex(db));
    const carried = await servingIndexes();
    expectOneValidIndexPerKind(carried);

    // A rebuild that began before the migration swaps in a table without them. Removing both
    // ledger rows lets the next bootstrap build them on the serving table and analyze it, which
    // is when the planner learns how common the stored texts are.
    const analyzedIndexes = async () =>
      (
        await filterPool.query<{ name: string }>(
          `SELECT DISTINCT tablename AS name FROM pg_stats WHERE tablename = ANY($1::text[]) ORDER BY 1`,
          [FACET_TOKEN_INDEXES],
        )
      ).rows.map(({ name }) => name);
    for (const { name } of carried) await filterPool.query(`DROP INDEX ${name}`);
    expect(await analyzedIndexes()).toEqual([]);
    // The rebuild had no source rows to copy, and an empty table has no statistics.
    await filterPool.query(
      `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, status, field_filter_values, reference_filter_values,
          search_text, search_text_simple)
       VALUES ('facet_restored', 'facet_restored', 'facet_restored', 'active',
               '[{"fieldId": "rarity", "value": "rare"}]', '[{"typeKey": "rarity", "referenceId": "rare"}]',
               to_tsvector('english', 'facet'), to_tsvector('simple', 'facet'))`,
    );
    await filterPool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = ANY($1::text[])", [
      [FACET_TOKEN_INDEX_MIGRATION, FACET_TOKEN_STATISTICS_MIGRATION],
    ]);
    await bootstrapContextDatabase(discoveryModule, filterPool);
    const restored = await servingIndexes();
    expectOneValidIndexPerKind(restored);
    expect(restored.map(({ name }) => name).sort()).toEqual([...FACET_TOKEN_INDEXES].sort());
    expect(await analyzedIndexes()).toEqual([...FACET_TOKEN_INDEXES].sort());
  }, 300_000);

  it("keeps one index of each kind through rebuilds and boots", async () => {
    const definitions = async () =>
      (
        await filterPool.query<{ definition: string }>(
          `SELECT substring(pg_get_indexdef(indexrelid) FROM ' USING (.*)$') AS definition
           FROM pg_index WHERE indrelid = 'discovery_search_items'::regclass ORDER BY 1`,
        )
      ).rows.map(({ definition }) => definition);
    const once = await definitions();
    expect(once).toEqual([...new Set(once)]);
    expect(once).toEqual(
      expect.arrayContaining([
        "btree (blueprint_id)",
        "btree (status)",
        "gin (category_names)",
        "gin (category_slugs)",
        "gin (search_text)",
        "gin (search_text_simple)",
        "gin (tags)",
      ]),
    );

    // The second rebuild drops the first table, and with it the names the migration used.
    for (let round = 0; round < 2; round++) {
      await withPgTransaction(filterPool, (db) => rebuildDiscoverySearchIndex(db));
      await bootstrapContextDatabase(discoveryModule, filterPool);
      expect(await definitions()).toEqual(once);
    }

    // A database from an earlier release has copies, and the indexes no query can use.
    for (const spare of ["(status)", "(status)", "USING gin (search_text)", "USING gin (field_filter_values)"]) {
      await filterPool.query(`CREATE INDEX ON discovery_search_items ${spare}`);
    }
    await filterPool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
      "20261229_discovery_search_index_copies",
    ]);
    await bootstrapContextDatabase(discoveryModule, filterPool);
    expect(await definitions()).toEqual(once);
  }, 120_000);

  it("adds the dimension list key to a table from an earlier release and keeps it through a rebuild", async () => {
    const option = (optionId: string) => ({ dimensionId: "Finish", optionId, label: "Finish", optionLabel: optionId });
    const lists = {
      foil: [option("foil")],
      also_foil: [option("foil")],
      foil_twice: [option("foil"), option("foil")],
      both: [option("foil"), option("plain")],
      plain: [option("plain")],
      none: [],
    };
    const insert = async () => {
      for (const [id, list] of Object.entries(lists)) {
        await filterPool.query(
          `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, dimension_filter_values)
           VALUES ($1, $1, $1, 'active', $2::jsonb)`,
          [id, JSON.stringify(list)],
        );
      }
    };
    const search = async () => {
      const page = await searchDiscoveryItems(
        filterPool,
        { dimensionFilters: [{ dimensionId: "Finish", optionId: "foil" }] },
        { queryVocabulary },
      );
      return {
        items: page.items.map(({ catalog_item_id }) => catalog_item_id).sort(),
        counts: page.facets?.flatMap(({ values }) => values.map(({ id, count }) => [id, count])),
      };
    };
    // The facet leaves its own selection out, and a list counts once for each item that has it.
    const expected = {
      items: ["also_foil", "both", "foil", "foil_twice"],
      counts: [
        ["foil", 4],
        ["plain", 2],
      ],
    };

    await filterPool.query("DELETE FROM discovery_search_items");
    await filterPool.query("ALTER TABLE discovery_search_items DROP COLUMN dimension_list_key");
    await insert();
    const migrationId = "20261229_discovery_search_dimension_list_key";
    const migrateAgain = async () => {
      await filterPool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [migrationId]);
      await bootstrapContextDatabase(discoveryModule, filterPool);
    };
    const keyIndexes = async () =>
      (
        await filterPool.query<{ name: string; definition: string }>(
          `SELECT indexrelid::regclass::text AS name, substring(pg_get_indexdef(indexrelid) FROM ' USING (.*)$') AS definition
           FROM pg_index
           WHERE indrelid = 'discovery_search_items'::regclass AND indisvalid
             AND pg_get_indexdef(indexrelid) LIKE '%dimension_list_key%'`,
        )
      ).rows;
    await migrateAgain();
    expect(await search()).toEqual(expected);

    await withPgTransaction(filterPool, (db) => rebuildDiscoverySearchIndex(db));
    await insert();
    expect(await search()).toEqual(expected);
    // Without this index Search reads every item once for each distinct list.
    const carried = await keyIndexes();
    expect(carried.map(({ definition }) => definition)).toEqual(["btree (dimension_list_key)"]);

    // A rebuild that copied the table before the index existed swaps in one without it, and the
    // retired table keeps the name. The migration refuses that, and its next attempt repairs it.
    for (const { name } of carried) await filterPool.query(`DROP INDEX ${name}`);
    const lookAtTheServingTable = discoverySearchSchemaMigrations
      .find((migration) => migration.migrationId === migrationId)
      ?.statements.at(-1);
    await expect(filterPool.query(lookAtTheServingTable ?? "")).rejects.toMatchObject({ code: "55P03" });
    await migrateAgain();
    expect(await keyIndexes()).toEqual([
      { name: "discovery_search_items_dimension_list_key_idx", definition: "btree (dimension_list_key)" },
    ]);
    expect(await search()).toEqual(expected);
  }, 120_000);

  it("finds the items that wait for an embedding by index, also after a rebuild", async () => {
    const MODEL = "voyage-4-lite";
    const AT = "2026-12-31T00:00:00.000Z";
    const put = async (id: string, status: string, model: string | null, at: string | null) => {
      await filterPool.query("DELETE FROM discovery_search_items WHERE catalog_item_id = $1", [id]);
      await filterPool.query(
        `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, embedding_model, embedding_updated_at)
         VALUES ($1, $1, $1, $2, $3, $4)`,
        [id, status, model, at],
      );
    };
    const isWaiting = async () => (await filterPool.query(searchEmbeddingWaitingSql, [MODEL])).rows.length > 0;
    const enrichment = createDiscoverySearchEmbeddingEnrichment({
      db: filterPool,
      provider: {
        model: MODEL,
        dimensions: 1_024,
        embed: () => Promise.reject(new Error("An estimate asks no provider.")),
      },
    });
    const isSelected = async () => (await enrichment.estimateBackfillPage()).itemCount > 0;
    const indexes = async () =>
      (
        await filterPool.query<{ name: string; definition: string }>(
          `SELECT indexrelid::regclass::text AS name, substring(pg_get_indexdef(indexrelid) FROM ' USING (.*) WHERE ') AS definition
           FROM pg_index
           WHERE indrelid = 'discovery_search_items'::regclass AND indisvalid
             AND pg_get_indexdef(indexrelid) ~ 'btree .embedding_'
           ORDER BY 2`,
        )
      ).rows;
    const both = ["btree (embedding_model)", "btree (embedding_updated_at)"];

    await filterPool.query("DELETE FROM discovery_search_items");
    expect([await isWaiting(), await isSelected()], "no items").toEqual([false, false]);
    for (const id of ["done-1", "done-2"]) await put(id, "active", MODEL, AT);
    for (const status of ["active", "draft"])
      for (const model of [MODEL, "voyage-3", "voyage-5", null])
        for (const at of [AT, null]) {
          await put("item", status, model, at);
          const expected = status === "active" && (model !== MODEL || at === null);
          expect([await isWaiting(), await isSelected()], [status, model, at].join()).toEqual([expected, expected]);
        }

    // Of a few rows either index tells as cheaply what waits.
    await filterPool.query(
      `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, embedding_model, embedding_updated_at)
       SELECT 'done-' || n, 'done-' || n, 'done-' || n, 'active', $1, $2 FROM generate_series(3, 2000) n`,
      [MODEL, AT],
    );
    await filterPool.query("ANALYZE discovery_search_items");
    const plan = async () =>
      withPgTransaction(filterPool, async (db) => {
        await db.query("SET LOCAL enable_seqscan = off");
        await db.query("SET LOCAL enable_bitmapscan = off");
        const { rows } = await db.query<{ "QUERY PLAN": string }>(`EXPLAIN ${searchEmbeddingWaitingSql}`, [MODEL]);
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      });
    const reads = (text: string, name: string) => text.split(`using ${name} on`).length - 1;
    const built = await indexes();
    expect(built.map(({ definition }) => definition)).toEqual(both);
    const [byModel, byTime] = built.map(({ name }) => name);
    expect([reads(await plan(), byModel!), reads(await plan(), byTime!)]).toEqual([3, 1]);

    await withPgTransaction(filterPool, (db) => rebuildDiscoverySearchIndex(db));
    const carried = await indexes();
    expect(carried.map(({ definition }) => definition)).toEqual(both);

    // As for the dimension list key: a table swapped in without one of them is refused, and repaired next time.
    const migration = discoverySearchSchemaMigrations.find(
      ({ migrationId }) => migrationId === "20261231_discovery_search_waiting_embedding_indexes",
    )!;
    for (const { name } of carried) {
      await filterPool.query(`DROP INDEX ${name}`);
      await expect(filterPool.query(migration.statements.at(-1)!)).rejects.toMatchObject({ code: "55P03" });
    }
    await filterPool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
      migration.migrationId,
    ]);
    await bootstrapContextDatabase(discoveryModule, filterPool);
    expect((await indexes()).map(({ definition }) => definition)).toEqual(both);
  }, 120_000);
});

describe("the printing of items that share a title and a subtitle", () => {
  const { blueprints, fields } = catalogSeedIds;
  const LONG_PRINTING = "Premium Parallel Set - Master Ball";
  const cardVariant = (valueLabel: string) => ({ fieldId: fields.cardVariant, label: "Card Variant", valueLabel });
  const rarity = { fieldId: fields.rarity, label: "Rarity", valueLabel: "Common" };
  const form = { fieldId: fields.sealedProductForm, label: "Sealed Product Form", valueLabel: "booster-pack" };
  const PRINTED = [
    ["printed_a", blueprints.pokemonCardSingle, [rarity, cardVariant("Standard Set")], "Standard Set"],
    ["printed_b", blueprints.pokemonCardSingle, [cardVariant(LONG_PRINTING), rarity], LONG_PRINTING],
    ["printed_c", blueprints.magicCardPrint, [cardVariant(" Nonfoil ")], "Nonfoil"],
    ["printed_d", blueprints.pokemonSealedProduct, [form], null],
    ["printed_e", "bpr_another_game_card", [cardVariant("Cold Foil")], "Cold Foil"],
    ["printed_f", blueprints.pokemonCardSingle, [rarity], null],
    ["printed_g", blueprints.lorcanaCardPrint, [cardVariant("  ")], null],
  ] as const;
  const expected = PRINTED.map(([id, , , printing]) => [id, printing]);
  const embedding = [1, ...Array<number>(1_023).fill(0)];
  let printedPool: PgTransactionalPool;

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the Discovery printing DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "card_variant");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    printedPool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, printedPool);
    for (const [id, blueprint, values] of PRINTED) {
      await printedPool.query(
        `INSERT INTO discovery_search_items
           (catalog_item_id, slug, title, subtitle, status, blueprint_id, field_filter_values, category_slugs,
            set_code, card_number, search_embedding, search_text, search_text_simple)
         VALUES ($1, $1, 'Acidic Slime', 'Magic 2011 #161', 'active', $2, $3::jsonb, '["cards"]',
                 'm11', '161', $4::halfvec, to_tsvector('english', 'slime'), to_tsvector('simple', 'slime'))`,
        [id, blueprint, JSON.stringify(values), JSON.stringify(embedding)],
      );
    }
    await printedPool.query(
      `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, category_slugs, search_embedding)
       VALUES ('origin', 'origin', 'Origin', 'active', '["cards"]', $1::halfvec)`,
      [JSON.stringify(embedding)],
    );
  }, 120_000);

  afterAll(async () => {
    if (printedPool) await closeMultiContextTestPools({ discovery: printedPool });
  });

  const printings = (items: readonly { catalog_item_id: string; card_variant: string | null }[]) =>
    items
      .filter((item) => item.catalog_item_id !== "origin")
      .map((item) => [item.catalog_item_id, item.card_variant])
      .sort(([left], [right]) => String(left).localeCompare(String(right)));

  it("comes with every search read, and never for a sealed product", async () => {
    for (const params of [
      { search: "slime" },
      {},
      { sort: "price_asc" },
      { sort: "price_desc", dimensionFilters: [] },
      { sort: "newest", category: "cards" },
    ] satisfies DiscoverySearchParams[]) {
      const { items } = await searchDiscoveryItems(printedPool, params, { queryVocabulary });
      expect(printings(items), JSON.stringify(params)).toEqual(expected);
    }
    const exact = await searchDiscoveryItemsByNaturalKey(printedPool, { setCode: "m11", cardNumber: "161" });
    expect(printings(exact.items)).toEqual(expected);
    const semantic = await searchDiscoverySemanticItems(printedPool, {}, embedding);
    expect(printings(semantic.map(({ item }) => item))).toEqual(expected);
  });

  it("comes with suggestions, similar items and both reader views", async () => {
    const suggestions = await suggestDiscoveryItems(printedPool, "slime", queryVocabulary);
    expect(suggestions.map((item) => [item.catalogItemId, item.cardVariant])).toEqual(expected);
    for (const semanticEnabled of [true, false]) {
      const similar = await findSimilarDiscoveryItems(printedPool, "origin", { semanticEnabled });
      expect(similar?.mode).toBe(semanticEnabled ? "semantic" : "category");
      expect(printings(similar?.items ?? [])).toEqual(expected);
    }
    await withPgTransaction(printedPool, async (db) => {
      await installDiscoverySuggestionReaderView(db);
      await installSimilarItemsReaderView(db);
    });
    for (const view of ["discovery_suggestion_items", "discovery_similar_items_reader"]) {
      const { rows } = await printedPool.query<{ catalog_item_id: string; card_variant: string | null }>(
        `SELECT catalog_item_id, card_variant FROM public.${view}`,
      );
      expect(printings(rows), view).toEqual(expected);
    }
  });

  it("is told for the items a page names, where there is one and the item is public", async () => {
    const reader = await printedPool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query(
        `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, blueprint_id, field_filter_values)
         VALUES ('printed_draft', 'printed_draft', 'Not public', 'draft', $1, $2::jsonb)`,
        [blueprints.magicCardPrint, JSON.stringify([cardVariant("Foil")])],
      );
      const asked = [...PRINTED.map(([id]) => id), "printed_draft", "unindexed", "origin"].reverse();
      expect(await listCardVariants(reader, asked)).toEqual(
        expected
          .filter(([, printing]) => printing !== null)
          .map(([catalog_item_id, card_variant]) => ({ catalog_item_id, card_variant })),
      );
      expect(await listCardVariants(reader, ["printed_b"])).toEqual([
        { catalog_item_id: "printed_b", card_variant: LONG_PRINTING },
      ]);
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  });

  it("comes with a listing's page and a seller's listings", async () => {
    await printedPool.query(
      `INSERT INTO discovery_market_accounts (account_id, seller_slug, status, seller_listing_availability_status)
       VALUES ('seller', 'seller', 'active', 'available')`,
    );
    await printedPool.query(
      `INSERT INTO discovery_market_listings
         (listing_id, listing_slug, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
          price_currency_code, listing_stream_version, product_measure_snapshot, status, quantity_cap, updated_at)
       SELECT 'lst_' || id, 'listing-' || id, 'seller', 'inv_' || id, id, 'prd', '1.00', 'USD', 1, '{}', 'active', 1, now()
       FROM unnest($1::text[]) AS id`,
      [[...PRINTED.map(([id]) => id), "unindexed"]],
    );
    const listed = new Map<string, string | null>([
      ...PRINTED.map(([id, , , printing]) => [id, printing] as const),
      ["unindexed", null],
    ]);
    for (const [id, printing] of listed) {
      const listing = await getDiscoveryPublicListingBySlug(printedPool, `listing-${id}`);
      expect(listing, id).toHaveProperty("card_variant", printing);
    }
    const account = await getDiscoveryPublicAccountBySlug(printedPool, "seller");
    expect(
      new Map(account?.listings.map((listing) => [listing.catalog_catalog_item_id, listing.card_variant])),
    ).toEqual(listed);
  });

  it("is looked up for the listed page only, not for every match", async () => {
    const reader = await printedPool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query(
        `INSERT INTO discovery_search_items
           (catalog_item_id, slug, title, status, blueprint_id, field_filter_values, search_text, search_text_simple)
         SELECT 'many_' || n, 'many_' || n, 'Many ' || n, 'active', $1, $2::jsonb,
                to_tsvector('english', 'many'), to_tsvector('simple', 'many')
         FROM generate_series(1, 3000) AS n`,
        [blueprints.magicCardPrint, JSON.stringify([cardVariant("Foil")])],
      );
      await reader.query("ANALYZE discovery_search_items");
      for (const params of [{ search: "many" }, { sort: "price_asc" }] satisfies DiscoverySearchParams[]) {
        const statements: { sql: string; values: readonly unknown[] }[] = [];
        const recording = {
          query: (sql: string, values: readonly unknown[] = []) => {
            statements.push({ sql, values });
            return reader.query(sql, values);
          },
        } as PgQueryable;
        await searchDiscoveryItems(
          recording,
          { ...params, limit: 5 },
          { queryVocabulary, loadFacets: false, loadMarketSummaries: false },
        );
        const list = statements.find(({ sql }) => sql.includes("AS card_variant"));
        if (!list) throw new Error("The search issued no list statement.");
        const { rows } = await reader.query<{ "QUERY PLAN": string }>(
          `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) ${list.sql}`,
          list.values,
        );
        const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
        const lookups = [...plan.matchAll(/on discovery_search_items printed .*loops=(\d+)/g)];
        expect(lookups, plan).toHaveLength(1);
        // Five items and the one that tells whether another page follows.
        expect(Number(lookups[0]![1]), plan).toBe(6);
      }
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  }, 120_000);
});

describe("vector reads of a large catalog", () => {
  let largePool: PgTransactionalPool;

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the Discovery similar items DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "similar_items");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    largePool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, largePool);
    // The seed holds for its connection, so it goes with the insert.
    await largePool.query(
      `SELECT setseed(0.5);
       INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, category_slugs, tags, search_embedding)
       SELECT 'item_' || n, 'item-' || n, 'Item ' || n % 40, CASE WHEN n % 3 = 0 THEN 'draft' ELSE 'active' END, '["cards"]',
              CASE WHEN n % 2 = 1 THEN '["rare"]' ELSE '[]' END::jsonb,
              (SELECT array_agg(random() - 0.5) FROM generate_series(1, 1024) WHERE n > 0)::real[]::halfvec
       FROM generate_series(1, 4000) AS n`,
    );
    // Every third item is a draft, and all of these are nearer to the first item than any that may be shown.
    await largePool.query(
      `UPDATE discovery_search_items SET search_embedding = first.search_embedding
       FROM discovery_search_items AS first
       WHERE first.catalog_item_id = 'item_1' AND discovery_search_items.status = 'draft'`,
    );
    await largePool.query("ANALYZE discovery_search_items");
  }, 120_000);

  afterAll(async () => {
    if (largePool) await closeMultiContextTestPools({ discovery: largePool });
  });

  // Sorting so few items costs PostgreSQL as little as the index does. Without a sort it takes the index, if the
  // statement lets it; an order that the index cannot give is sorted all the same.
  async function withoutSorting(
    read: (db: PgQueryable, planOf: (part: string) => Promise<string>) => Promise<void>,
  ): Promise<void> {
    const planner = await largePool.connect();
    const asked: { sql: string; values: readonly unknown[] }[] = [];
    const db = {
      query: (sql: string, values: readonly unknown[] = []) => {
        asked.push({ sql, values });
        return planner.query(sql, [...values]);
      },
    } as PgQueryable;
    try {
      await planner.query("BEGIN");
      await planner.query("SET LOCAL enable_sort = off");
      await read(db, async (part) => {
        const statement = [...asked].reverse().find(({ sql }) => sql.includes(part));
        const { rows } = await planner.query<{ "QUERY PLAN": string }>(`EXPLAIN ${statement?.sql}`, [
          ...(statement?.values ?? []),
        ]);
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      });
    } finally {
      await planner.query("ROLLBACK");
      planner.release();
    }
  }
  const byIndex = /Index Scan using \S*embedding\S* on discovery_search_items/;

  it(
    "finds similar items by the vector index, as many as the page shows",
    () =>
      withoutSorting(async (db, planOf) => {
        const full = async () => {
          for (const reference of ["item_1", "item_2", "item_3998"]) {
            const similar = await findSimilarDiscoveryItems(db, reference);
            expect(similar, reference).toMatchObject({ mode: "semantic", count: 8 });
            expect(similar?.items.map((item) => item.catalog_item_id)).not.toContain(reference);
          }
        };
        await full();
        const plan = await planOf("semantic_similarity");
        expect(plan).toMatch(byIndex);
        expect(plan).not.toMatch(/Seq Scan|\bSort\b/);

        // A few rewrites of the same embedding take no places away, although nothing was vacuumed in between.
        for (let rewrite = 0; rewrite < 3; rewrite += 1) {
          await db.query("UPDATE discovery_search_items SET subtitle = 'Rewritten', updated_at = now()");
        }
        await full();
      }),
    120_000,
  );

  it(
    "finds a search's nearest items by the vector index, and every match of a filtered one",
    () =>
      withoutSorting(async (db, planOf) => {
        const stored = await db.query<{ embedding: string }>(
          "SELECT search_embedding::text AS embedding FROM discovery_search_items WHERE catalog_item_id = 'item_1'",
        );
        const question = JSON.parse(stored.rows[0]?.embedding ?? "[]") as number[];
        const nearest = await searchDiscoverySemanticItems(db, {}, question);
        expect(nearest).toHaveLength(24);
        expect(nearest[0]?.item.catalog_item_id).toBe("item_1");
        const similarities = nearest.map(({ similarity }) => similarity);
        expect(similarities).toEqual([...similarities].sort((left, right) => right - left));
        const plan = await planOf("AS nearest");
        expect(plan).toMatch(byIndex);
        expect(plan).not.toMatch(/Seq Scan/);

        // Half of all items: of the candidates that the index gives, too few would be left.
        const rare = await db.query<{ catalog_item_id: string }>(
          `SELECT catalog_item_id FROM discovery_search_items
         WHERE status = 'active' AND tags @> '["rare"]'
         ORDER BY -(search_embedding <#> $1::halfvec(1024)) DESC, title, catalog_item_id LIMIT 24`,
          [stored.rows[0]?.embedding],
        );
        const filtered = await searchDiscoverySemanticItems(db, { tag: "rare" }, question);
        expect(filtered).toHaveLength(24);
        expect(filtered.map(({ item }) => item.catalog_item_id)).toEqual(rare.rows.map((row) => row.catalog_item_id));

        expect(await searchDiscoverySemanticItems(db, {}, question, { minimumSimilarity: 1_000 })).toEqual([]);
      }),
    120_000,
  );
});

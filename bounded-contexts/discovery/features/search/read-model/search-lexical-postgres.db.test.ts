import { isAbsolute } from "node:path";
import { closeMultiContextTestPools } from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import { discoveryMarketSchemaSql } from "../../../support/market-support/schema";
import { discoverySearchDimensionListKeySql, discoverySearchSchemaSql } from "./schema";
import { compareLexicalDatabase, sample, type LexicalProbe } from "./search-lexical-parity.test-support";
import { compareDatabaseSearchPages, compareDatabaseSearchResponse } from "./search-response-postgres.test-support";
import { compareNativeSearch } from "./tests/native-search-postgres.test-support";

const enabled = process.env.DISCOVERY_LEXICAL_POSTGRES_PARITY === "1";
const identity = "discovery_lexical_native_parity";

function fixtureUrl(value: string | undefined) {
  const url = URL.parse(value ?? "");
  if (
    !url ||
    url.protocol !== "postgresql:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.pathname !== `/${identity}` ||
    url.username !== identity ||
    !url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Expected the dedicated loopback Discovery lexical parity database and role.");
  }
  return url.href;
}

const raw = [{ dimensionId: "form", optionId: "raw" }] as const;
const selected = JSON.stringify(raw);
const dimensionValues = JSON.stringify([{ ...raw[0], label: "Form", optionLabel: "Raw" }]);

async function initialize(db: PgQueryable) {
  const result = await db.query(
    `SELECT current_database()::text AS database_name, current_user::text AS role_name, marker
       FROM public.discovery_lexical_parity_fixture_guard`,
  );
  expect(result.rows).toEqual([
    { database_name: identity, role_name: identity, marker: "disposable-discovery-lexical-parity-v1" },
  ]);
  expect(
    (
      await db.query(
        `SELECT extension.extname AS name
       FROM pg_catalog.pg_extension AS extension
       JOIN pg_catalog.pg_namespace AS namespace ON namespace.oid = extension.extnamespace
      WHERE namespace.nspname = 'public' AND extension.extname IN ('pg_trgm', 'vector')
      ORDER BY extension.extname`,
      )
    ).rows,
  ).toEqual([{ name: "pg_trgm" }, { name: "vector" }]);
  // A second execution on the same database must refuse, not overwrite a fixture.
  await seedLexicalFixture(db);
}

async function seedLexicalFixture(db: PgQueryable) {
  await db.query("CREATE SCHEMA discovery_lexical_parity");
  await db.query("SET LOCAL search_path TO discovery_lexical_parity, public, pg_catalog");
  await db.query(discoverySearchSchemaSql);
  await db.query(discoverySearchDimensionListKeySql);
  await db.query(discoveryMarketSchemaSql);
  const tied = "2026-01-03T00:00:00.234Z";
  for (const [id, title, category, status, updatedAt] of [
    ["cat_a", "Alpha Charizard", "singles", "active", tied],
    ["cat_b", "Charizard", "singles", "active", tied],
    ["cat_c", "Charizard", "sealed", "active", "2026-01-01T00:00:00.012Z"],
    ["cat_d", "Gamma Charizard", "sealed", "active", "2026-01-02T00:00:00.143Z"],
    ["cat_e", "Mu Charizard", "sealed", "active", "2026-01-04T00:00:00.103Z"],
    ["cat_hidden", "Charizard", "singles", "draft", "2026-01-05T00:00:00.123Z"],
  ]) {
    const structuredHit = id === "cat_d" || id === "cat_hidden";
    const fieldValues = [
      { fieldId: "style", value: "classic" },
      ...(id === "cat_e" ? [{ fieldId: "style", value: "modern" }] : []),
    ];
    await db.query(
      `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, status, category_slugs, dimension_filter_values,
          field_filter_values, reference_filter_values, lowest_price_amount, lowest_price_currency_code,
          visible_quantity, search_text, search_text_simple, set_code, card_number, updated_at)
       VALUES ($1, $1, $2, $3, jsonb_build_array($4::text), $5::jsonb,
         $6::jsonb,
         '[{"typeKey":"set","referenceId":"sv4"}]'::jsonb, 1, 'USD', 9,
         to_tsvector('english', 'charizard'), to_tsvector('simple', 'charizard'), $7, $8, $9::timestamptz)`,
      [
        id,
        title,
        status,
        category,
        dimensionValues,
        JSON.stringify(fieldValues),
        structuredHit ? "sv" : null,
        structuredHit ? "7" : null,
        updatedAt,
      ],
    );
  }
  await db.query(
    `INSERT INTO discovery_market_accounts (account_id, seller_listing_availability_status)
       VALUES ('seller', 'available'), ('seller_away', 'unavailable'),
              ('buyer', 'available'), ('buyer_away', 'available')`,
  );
  await db.query(
    "INSERT INTO discovery_search_item_identity_terms (catalog_item_id, term) VALUES ('cat_a', 'charizard')",
  );
  await db.query(
    `INSERT INTO discovery_buyer_offer_standing (account_id, offers_away, away_stream_version)
       VALUES ('buyer_away', true, 1)`,
  );
  for (const [id, seller, held] of [
    ["cat_a", "seller", 1],
    ["cat_b", "seller", 2],
    ["cat_c", "seller_away", 0],
    ["cat_d", "seller", 0],
  ]) {
    await db.query(
      `INSERT INTO discovery_market_listings
         (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
          price_amount, price_currency_code, listing_stream_version, quantity_cap,
          supply_total_quantity, active_held_quantity, status, product_measure_snapshot, selected_options)
       VALUES ($1, $2, $1, $1, $1, '10.00', 'USD', 1, 2, 2, $3, 'active', '{}', $4::jsonb)`,
      [id, seller, held, selected],
    );
  }
  for (const [id, buyer] of [
    ["cat_b", "buyer"],
    ["cat_c", "buyer_away"],
  ]) {
    await db.query(
      `INSERT INTO discovery_offer_demand_matches
         (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title,
          price_amount, price_currency_code, offer_stream_version, quantity_requested, selected_options)
       VALUES ($1, $2, $1, $1, 'Charizard', '8.00', 'USD', 1, 1, $3::jsonb)`,
      [id, buyer, selected],
    );
  }
}

const priceBoundary = Buffer.from(
  JSON.stringify({
    pv: 2,
    id: "cat_a",
    lowestPriceAmount: "10.00",
  }),
).toString("base64url");

const probes: readonly LexicalProbe[] = [
  {
    input: sample("exact-title peers before lexical-only rows", { search: "Charizard", includeTotal: true, limit: 2 }, [
      "Charizard",
      "Charizard",
      false,
    ]),
    itemIds: ["cat_b", "cat_c", "cat_a"],
    total: 5,
  },
  {
    input: {
      ...sample("field, reference and category set", {
        categories: ["singles"],
        sort: "title_asc",
        fieldFilters: [{ fieldId: "style", value: " Classic " }],
        referenceFilters: [{ typeKey: "set", referenceId: "SV4" }],
        includeTotal: true,
      }),
      allowFacets: true,
    },
    itemIds: ["cat_a", "cat_b"],
    total: 2,
    categoryCounts: [
      { slug: "sealed", count: 3 },
      { slug: "singles", count: 2 },
    ],
  },
  {
    input: sample("available listings exclude exhausted stock and away sellers", {
      marketActivity: "listings",
      dimensionFilters: raw,
      includeTotal: true,
    }),
    itemIds: ["cat_a", "cat_d"],
    total: 2,
  },
  {
    input: sample("submitted offers exclude away buyers", { marketActivity: "offers", dimensionFilters: raw }),
    itemIds: ["cat_b"],
    total: null,
  },
  {
    input: sample("active listings sort by selected price, offer-only keeps null price", {
      marketActivity: "any",
      dimensionFilters: raw,
      sort: "price_asc",
      includeTotal: true,
    }),
    itemIds: ["cat_a", "cat_d", "cat_b"],
    total: 3,
  },
  {
    input: {
      ...sample("selected-price continuation preserves tie and null tail", {
        marketActivity: "any",
        dimensionFilters: raw,
        sort: "price_asc",
        cursor: priceBoundary,
        includeTotal: true,
      }),
      allowFacets: true,
    },
    itemIds: ["cat_d", "cat_b"],
    total: null,
  },
  {
    input: sample("native-currency lower bound skips incomparable and absent prices", {
      marketActivity: "any",
      dimensionFilters: raw,
      sort: "price_asc",
      priceMin: "11",
      priceCurrency: "CAD",
      includeTotal: true,
    }),
    itemIds: ["cat_a", "cat_d", "cat_b"],
    total: 3,
  },
  {
    input: {
      ...sample("matching currency and stock enforce the selected-price bound", {
        marketActivity: "listings",
        dimensionFilters: raw,
        sort: "price_asc",
        priceMin: "11",
        priceCurrency: "USD",
        inStock: true,
        includeTotal: true,
      }),
      allowFacets: true,
    },
    itemIds: [],
    total: 0,
    categoryCounts: [],
  },
  {
    input: {
      ...sample("category counts keep selected options and both market paths", {
        category: "singles",
        marketActivity: "any",
        dimensionFilters: raw,
        sort: "price_asc",
        includeTotal: true,
      }),
      allowFacets: true,
    },
    itemIds: ["cat_a", "cat_b"],
    total: 2,
    categoryCounts: [
      { slug: "sealed", count: 1 },
      { slug: "singles", count: 2 },
    ],
  },
];

it.skipIf(process.env.DISCOVERY_SEARCH_NATIVE_PARITY_BINARY === undefined)(
  "matches mounted item search through the restricted native PostgreSQL reader",
  async () => {
    const url = fixtureUrl(process.env.DISCOVERY_LEXICAL_PARITY_TEST_URL);
    await compareNativeSearch(url, seedLexicalFixture);
  },
  90_000,
);

it.skipIf(!enabled)(
  "matches Rust lexical statements and item-search responses to real seeded Discovery rows in a read-only snapshot",
  async () => {
    const binary = process.env.DISCOVERY_SEARCH_LEXICAL_PARITY_BINARY;
    if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute locked lexical parity executable.");
    const responseBinary = process.env.DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY;
    if (!responseBinary || !isAbsolute(responseBinary)) {
      throw new Error("Expected the absolute locked search-execution parity executable from the request crate.");
    }
    const pool = createPgPool(fixtureUrl(process.env.DISCOVERY_LEXICAL_PARITY_TEST_URL));
    try {
      await withPgTransaction(pool, initialize);
      await withPgTransaction(
        pool,
        async (reader) => {
          await reader.query("SET TRANSACTION READ ONLY");
          await reader.query("SET LOCAL search_path TO discovery_lexical_parity, public, pg_catalog");
          await reader.query("SET LOCAL statement_timeout = '5s'");
          expect((await reader.query("SHOW transaction_read_only")).rows).toEqual([{ transaction_read_only: "on" }]);
          const driverRank = await reader.query("SELECT '0.1'::real AS search_rank");
          expect(driverRank.rows).toEqual([{ search_rank: 0.1 }]);
          expect(await compareLexicalDatabase(binary, reader, probes)).toBe(19);
          const query = "search=Charizard&limit=2";
          const fresh = await compareDatabaseSearchResponse(responseBinary, `${query}&includeTotal=true`, reader);
          expect(fresh.phases).toContain("market");
          expect(fresh.phases).toContain("categories");
          expect(fresh.response).toMatchObject({ count: 2, total: 5, retrievalMode: "lexical" });
          const filtered = await compareDatabaseSearchResponse(
            responseBinary,
            `${query}&dimension.form=raw&includeTotal=true`,
            reader,
          );
          expect(filtered.phases).toContain("facet-value");
          const corrected = await compareDatabaseSearchResponse(
            responseBinary,
            "search=charzard&limit=2&includeTotal=true",
            reader,
            "corrected",
          );
          expect(corrected.phases.filter((phase) => phase === "list" || phase === "term")).toEqual([
            "list",
            "term",
            "list",
          ]);
          expect(corrected.response).toMatchObject({
            count: 2,
            total: 2,
            facets: [],
            category_counts: [],
            nextCursor: null,
            retrievalMode: "corrected",
            lexicalCount: 0,
          });
          const native = await compareDatabaseSearchResponse(
            responseBinary,
            "search=Charizard&limit=3&includeTotal=true",
            reader,
            "lexical",
            {
              textRank: true,
              textMarketPrice: true,
            },
          );
          expect(native.response).toMatchObject({
            count: 3,
            total: 5,
            items: [
              { catalog_item_id: "cat_b", market_summary: null },
              { catalog_item_id: "cat_c", market_summary: null },
              { catalog_item_id: "cat_a", market_summary: { lowest_price_amount: "10.00" } },
            ],
          });
          const restarted = await compareDatabaseSearchResponse(
            responseBinary,
            `${query}&cursor=invalid%3F&offset=8&includeTotal=false`,
            reader,
          );
          expect(restarted.phases).toEqual(fresh.phases);
          expect(restarted.response).toMatchObject({ count: 2, total: 5, cursorRestarted: true });
          await compareDatabaseSearchPages(responseBinary, `${query}&includeTotal=true`, reader, [
            ["cat_b", "cat_c"],
            ["cat_a", "cat_d"],
            ["cat_e"],
          ]);
          const textRankCursors = await compareDatabaseSearchPages(
            responseBinary,
            `${query}&includeTotal=true`,
            reader,
            [["cat_b", "cat_c"], ["cat_a", "cat_d"], ["cat_e"]],
            { textRank: true },
          );
          expect(textRankCursors).toHaveLength(2);
          for (const cursor of textRankCursors) {
            const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
            if (!value || typeof value !== "object" || !("rank" in value) || typeof value.rank !== "number") {
              throw new Error("Expected a numeric relevance rank in the cursor.");
            }
            const { rank } = value;
            expect(Number.isFinite(rank)).toBe(true);
            expect(rank).not.toBe(Math.fround(rank));
          }
          await compareDatabaseSearchPages(responseBinary, "sort=newest&limit=2&includeTotal=true", reader, [
            ["cat_e", "cat_b"],
            ["cat_a", "cat_d"],
            ["cat_c"],
          ]);
          // First two items have the same selected price; the offer-only item has no price.
          await compareDatabaseSearchPages(
            responseBinary,
            "marketActivity=any&dimension.form=raw&sort=price_asc&limit=1&includeTotal=true",
            reader,
            [["cat_a"], ["cat_d"], ["cat_b"]],
          );
          const structured = await compareDatabaseSearchResponse(
            responseBinary,
            "search=SV+0007%2F198&limit=2",
            reader,
            "structured",
            { textMarketPrice: true },
          );
          expect(structured.phases).toEqual(["set-code", "point", "market"]);
          expect(structured.response).toMatchObject({
            items: [{ catalog_item_id: "cat_d", market_summary: { lowest_price_amount: "10.00" } }],
            category_counts: [{ slug: "sealed", count: 1 }],
            count: 1,
            total: 1,
            retrievalMode: "structured",
            lexicalCount: null,
            nextCursor: null,
          });
        },
        { isolationLevel: "repeatable read" },
      );
      // Keep the single-currency cursor oracle above unchanged. Add a second
      // visible listing to one item only for the mixed-currency snapshot.
      await withPgTransaction(pool, async (writer) => {
        await writer.query("SET LOCAL search_path TO discovery_lexical_parity, public, pg_catalog");
        await writer.query(
          `INSERT INTO discovery_market_listings
             (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
              price_amount, price_currency_code, listing_stream_version, quantity_cap,
              supply_total_quantity, active_held_quantity, status, product_measure_snapshot, selected_options)
           VALUES ('cat_a_eur', 'seller', 'cat_a_eur', 'cat_a', 'cat_a',
                   '8.00', 'EUR', 1, 2, 2, 0, 'active', '{}', $1::jsonb)`,
          [selected],
        );
      });
      await withPgTransaction(
        pool,
        async (reader) => {
          await reader.query("SET TRANSACTION READ ONLY");
          await reader.query("SET LOCAL search_path TO discovery_lexical_parity, public, pg_catalog");
          await reader.query("SET LOCAL statement_timeout = '5s'");
          const mixed = await compareDatabaseSearchResponse(
            responseBinary,
            "search=Charizard&limit=4&includeTotal=true",
            reader,
            "lexical",
            { textMarketPrice: true },
          );
          expect(mixed.response).toMatchObject({
            items: [
              { catalog_item_id: "cat_b", market_summary: null },
              { catalog_item_id: "cat_c", market_summary: null },
              {
                catalog_item_id: "cat_a",
                market_summary: {
                  lowest_price_amount: null,
                  lowest_price_currency_code: null,
                  active_listing_count: 2,
                  total_visible_quantity: 3,
                },
              },
              {
                catalog_item_id: "cat_d",
                market_summary: { lowest_price_amount: "10.00", lowest_price_currency_code: "USD" },
              },
            ],
          });
        },
        { isolationLevel: "repeatable read" },
      );
    } finally {
      await closeMultiContextTestPools({ discovery: pool });
    }
  },
  30_000,
);

import { Hono } from "hono";
import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { discoveryBrowseRoutes } from "../../features/browse/api/route";
import { getDiscoveryBrowseSetPageBySlug } from "../../features/browse/read-model/queries";
import { discoverySchemaSql } from "../../support/runtime-support/schema";
import {
  assertSetBrowseParityDatabase,
  readRustBrowseSet,
  setBrowseParityTarget,
} from "./set-browse-parity.test-support";

const target = setBrowseParityTarget(
  process.env.DISCOVERY_SET_BROWSE_PARITY_PG_URL,
  process.env.DISCOVERY_SET_BROWSE_PARITY_PG_TOKEN,
  process.env.DISCOVERY_SET_BROWSE_PARITY_BINARY,
);

it.skipIf(!target)(
  "matches mounted Hono and Corten Set Browse GET and HEAD through disposable projection rows",
  async () => {
    if (!target) throw new Error("Expected the complete Set Browse opt-in.");
    const pools = createMultiContextTestPools({ discovery: target.url });
    const db = await pools.discovery.connect().catch(async () => {
      await closeMultiContextTestPools(pools);
      throw new Error("Could not open the dedicated Set Browse fixture.");
    });
    try {
      await db.query("BEGIN");
      await assertSetBrowseParityDatabase(db, target.marker);
      await db.query(discoverySchemaSql);
      await db.query(
        `INSERT INTO discovery_search_catalog_reference_records
         (reference_record_id, type_key, key, slug, name, attributes, relationships, status, updated_at)
       VALUES
         ('ref_set', 'set', 'starter', 'starter-set', 'Starter Set',
          '{"code":" SR ","card-count":" 007 ","release-date":"2025-08-01"}',
          '[{"relationshipType":"parent","referenceId":"ref_game"}]', 'active', '2025-08-02T00:00:00Z'),
         ('ref_game', 'product-line', 'game', 'not-a-set', 'Fixture Game', '{}',
          '[{"relationshipType":"child","referenceId":"ref_set"}]', 'active', '2025-08-02T00:00:00Z'),
         ('ref_draft', 'set', 'draft', 'shadowed-set', 'Direct Draft', '{}', '[]', 'draft', '2025-08-02T00:00:00Z'),
         ('ref_empty', 'expansion', 'empty', 'empty-expansion', 'Empty Expansion',
          '{"abbreviation":" ","card-count":0}', '[]', 'active', '2025-08-02T00:00:00Z')`,
      );
      await db.query(
        `INSERT INTO discovery_reference_artwork (reference_record_id, logo, symbol)
       VALUES ('ref_set', '{"url":"https://assets.test/logo.webp","width":640,"height":231}', NULL)`,
      );
      await db.query(
        `INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug)
       VALUES ('reference-record', 'retired-set', 'ref_set', 'starter-set'),
              ('reference-record', 'shadowed-set', 'ref_set', 'starter-set')`,
      );
      await db.query(
        `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, reference_filter_values)
       VALUES ('card_match', 'matching-card', 'Matching Card', 'active', '[{"typeKey":"set","referenceId":"ref_set"}]'),
              ('card_draft', 'draft-card', 'Draft Card', 'draft', '[{"typeKey":"set","referenceId":"ref_set"}]'),
              ('card_decoy', 'other-card', 'Other Card', 'active', '[{"typeKey":"set","referenceId":"other_set"}]')`,
      );
      await db.query(
        `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, reference_filter_values)
       SELECT 'card_' || lpad(n::text, 2, '0'), 'fixture-card-' || n, 'Z Card ' || lpad(n::text, 2, '0'),
              'active', '[{"typeKey":"set","referenceId":"ref_set"}]'::jsonb
       FROM generate_series(1, 61) AS n`,
      );
      await db.query(
        `UPDATE discovery_search_items
            SET field_filter_values = '[{"fieldId":"fld_seed_card_variant","value":"error-no-symbol","valueLabel":"Error - No Symbol"}]'::jsonb
          WHERE catalog_item_id IN ('card_match', 'card_draft', 'card_decoy')`,
      );
      await db.query(
        `INSERT INTO discovery_market_accounts (account_id, seller_listing_availability_status)
       VALUES ('fixture-seller', 'available')`,
      );
      await db.query(
        `INSERT INTO discovery_market_listings
         (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
          price_amount, price_currency_code, listing_stream_version, quantity_cap,
          supply_total_quantity, active_held_quantity, status, product_measure_snapshot, selected_options)
       VALUES ('fixture-listing', 'fixture-seller', 'fixture-inventory', 'card_match', 'fixture-product',
               '10.00', 'USD', 1, 2, 2, 1, 'active', '{}', '[]')`,
      );

      const app = new Hono().route(
        "/api/marketplace/sets",
        discoveryBrowseRoutes({
          getSetBySlug: (slug) => getDiscoveryBrowseSetPageBySlug(db, slug),
          listSets: async () => [],
        }),
      );
      const visibleItemIds = [
        "card_match",
        ...Array.from({ length: 59 }, (_, i) => `card_${String(i + 1).padStart(2, "0")}`),
      ];
      const set = {
        referenceId: "ref_set",
        typeKey: "set",
        batches: [["ref_set"], ["ref_game"]],
        visibleItemIds,
      } as const;
      const expansion = {
        referenceId: "ref_empty",
        typeKey: "expansion",
        batches: [["ref_empty"]],
        visibleItemIds: [],
      } as const;
      const cases = [
        { method: "GET", path: "starter-set", slug: "starter-set", match: set },
        { method: "GET", path: "%72etired-set", slug: "retired-set", match: set },
        { method: "GET", path: "empty-expansion", slug: "empty-expansion", match: expansion },
        { method: "GET", path: "shadowed-set", slug: "shadowed-set", match: null },
        { method: "GET", path: "not-a-set", slug: "not-a-set", match: null },
        { method: "GET", path: "missing-set", slug: "missing-set", match: null },
        { method: "HEAD", path: "starter-set", slug: "starter-set", match: set },
        { method: "HEAD", path: "missing-set", slug: "missing-set", match: null },
      ] as const;
      for (const fixture of cases) {
        const path = `/api/marketplace/sets/${fixture.path}`;
        const response = await app.request(path, { method: fixture.method });
        const rust = await readRustBrowseSet(target.binary, db, fixture, { method: fixture.method, path });
        expect(rust.status, path).toBe(response.status);
        expect(rust.contentType?.split(";", 1)[0], path).toBe(response.headers.get("content-type")?.split(";", 1)[0]);
        expect(rust.location, path).toBe(response.headers.get("location"));
        expect(response.status, path).toBe(fixture.match === null ? 404 : 200);
        expect(response.headers.get("location"), path).toBeNull();
        if (fixture.method === "HEAD") {
          expect(rust.body, path).toBe("");
          expect(await response.text(), path).toBe("");
          continue;
        }
        const payload: unknown = await response.json();
        expect(JSON.parse(rust.body), path).toEqual(payload);
        if (fixture.match === null) {
          expect(payload, path).toEqual({ error: { code: "not_found", message: "Set not found." } });
        } else {
          expect(payload, fixture.slug).toMatchObject(
            fixture.match === set
              ? {
                  slug: "starter-set",
                  code: " SR ",
                  game: "Fixture Game",
                  logo: { url: "https://assets.test/logo.webp", width: 640, height: 231 },
                  symbol: null,
                  release_date: "2025-08-01",
                  reference_card_count: 7,
                  item_count: 62,
                  editions: [
                    { key: "error-cards", name: "Error Cards", item_count: 1, field_values: ["error-no-symbol"] },
                  ],
                }
              : {
                  slug: "empty-expansion",
                  code: null,
                  game: null,
                  logo: null,
                  symbol: null,
                  release_date: null,
                  reference_card_count: null,
                  item_count: 0,
                  items: [],
                },
          );
          if (fixture.match === set) {
            const { items } = payload as {
              items: { catalog_item_id: string; market_summary: unknown }[];
            };
            expect(items.map((item) => item.catalog_item_id)).toEqual(visibleItemIds);
            expect(items[0]?.market_summary).toEqual({
              lowest_price_amount: "10.00",
              lowest_price_currency_code: "USD",
              active_listing_count: 1,
              total_visible_quantity: 1,
            });
            expect(items[1]?.market_summary).toBeNull();
          }
        }
      }
    } finally {
      try {
        await db.query("ROLLBACK");
      } finally {
        db.release();
        await closeMultiContextTestPools(pools);
      }
    }
  },
  30_000,
);

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { discoverySchemaSql } from "../../../support/runtime-support/schema";
import { buildDiscoveryReferenceArtworkProjectionHandlers } from "../integrations/catalog/reference-artwork";
import { getDiscoveryBrowseSetPageBySlug } from "./queries";
import { readSetDirectory } from "./set-directory";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

describeDb("the sets with something to look at", () => {
  let pools: Readonly<Record<"discovery", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["discovery"], "discovery_set_directory");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    await resetMultiContextTestSchemas(pools);
    const db = pools.discovery;
    await db.query(discoverySchemaSql);
    await db.query(
      `INSERT INTO discovery_search_catalog_reference_records
         (reference_record_id, type_key, key, slug, name, attributes, relationships, status, updated_at)
       VALUES
         ('ref_Game', 'product-line', 'a-game', '', 'A Game', '{}', '[{"relationshipType":"part-of","referenceId":"ref_other"}]', 'active', now()),
         ('ref_other', 'product-line', 'other', '', 'Another Game', '{}', '[]', 'active', now()),
         ('ref_secret', 'product-line', 'secret', '', 'No Game Yet', '{}', '[]', 'draft', now()),
         ('ref_Series', 'series', 'series', '', 'First Series', '{}',
          '[null, 5, {"relationshipType":"part-of","referenceId":"ref_Game"}]', 'active', now()),
         ('ref_old', 'expansion', 'old', 'old-set', 'Old Set', '{"release-date":"1999-01-09"}',
          '[{"relationshipType":"part-of","referenceId":"ref_Series"}]', 'active', now()),
         ('ref_new', 'set', 'new', 'new-set', 'New Set', '{"code":"NEW","release-date":"2024-11-08"}',
          '[{"relationshipType":"section-of","referenceId":"ref_other"},{"relationshipType":"part-of","referenceId":"ref_other"}]', 'active', now()),
         ('ref_part', 'expansion', 'part', 'part', 'A Gallery', '{"release-date":"1999-01-09"}',
          '[{"relationshipType":"section-of","referenceId":"ref_old"}]', 'active', now()),
         ('ref_undated', 'expansion', 'undated', 'undated', 'Undated', '{}',
          '[{"relationshipType":"section-of","referenceId":"ref_draft"},{"relationshipType":"part-of","referenceId":"ref_secret"}]', 'active', now()),
         ('ref_empty', 'expansion', 'empty', 'empty', 'Nothing In It', '{"release-date":"2025-01-01"}', '[]', 'active', now()),
         ('ref_draft', 'expansion', 'draft', 'draft', 'Not Yet', '{}', '[]', 'draft', now())`,
    );
    const within = (...references: readonly (readonly [string, string])[]) =>
      JSON.stringify(references.map(([typeKey, referenceId]) => ({ typeKey, referenceId })));
    const old = within(["expansion", "ref_old"], ["expansion", "ref_old"]);
    const gallery = within(["expansion", "ref_part"], ["expansion", "ref_old"]);
    for (const [id, status, references] of [
      ["old-1", "active", old],
      ["old-2", "active", old],
      ["old-3", "draft", old],
      ["part-1", "active", gallery],
      ["new-1", "active", within(["set", "ref_new"])],
      // In two sets of two games, each of which keeps its own.
      ["both", "active", within(["expansion", "ref_old"], ["set", "ref_new"])],
      ["undated-1", "active", within(["expansion", "ref_undated"])],
      ["draft-1", "active", within(["expansion", "ref_draft"])],
      ["empty-1", "draft", within(["expansion", "ref_empty"])],
      ["loose", "active", "[]"],
      ["odd", "active", '{"typeKey":"set"}'],
      ["odder", "active", '[null, 5, {"typeKey":"set"}]'],
    ])
      await db.query(
        `INSERT INTO discovery_search_items (catalog_item_id, slug, title, status, reference_filter_values)
         VALUES ($1, $1, $1, $2, $3::jsonb)`,
        [id, status, references],
      );
    await db.query(
      `INSERT INTO discovery_market_accounts (account_id, seller_listing_availability_status)
       VALUES ('here', 'available'), ('away', 'unavailable')`,
    );
    for (const [id, account, item, status] of [
      ["1", "here", "old-1", "active"],
      ["2", "here", "old-1", "active"],
      ["3", "away", "old-2", "active"],
      ["4", "here", "part-1", "active"],
      ["5", "here", "new-1", "paused"],
    ])
      await db.query(
        `INSERT INTO discovery_market_listings
           (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
            price_currency_code, listing_stream_version, quantity_cap, supply_total_quantity, active_held_quantity,
            status, product_measure_snapshot, selected_options)
         VALUES ($1, $2, $1, $3, 'product', '10.00', 'USD', 1, 2, 2, 1, $4, '{}', '[]')`,
        [id, account, item, status],
      );
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("names each with its game, series and release, and counts what it holds and what is for sale", async () => {
    const sets = await readSetDirectory(pools.discovery);

    const game = { id: "ref_Game", key: "a-game", name: "A Game", logo: null };
    const other = { id: "ref_other", key: "other", name: "Another Game", logo: null };
    expect(sets).toEqual([
      set({
        id: "ref_new",
        type_key: "set",
        slug: "new-set",
        name: "New Set",
        code: "NEW",
        release_date: "2024-11-08",
        game: other,
        item_count: 2,
      }),
      set({
        id: "ref_part",
        slug: "part",
        name: "A Gallery",
        game,
        series: "First Series",
        for_sale_count: 1,
        release_id: "ref_old",
      }),
      set({
        id: "ref_old",
        slug: "old-set",
        name: "Old Set",
        game,
        series: "First Series",
        item_count: 4,
        for_sale_count: 2,
      }),
      set({ id: "ref_undated", slug: "undated", name: "Undated", release_date: null }),
    ]);
  });

  it("shows the logo and symbol of a set and the logo of its game, and follows what is changed and cleared", async () => {
    const db = pools.discovery;
    const apply = buildDiscoveryReferenceArtworkProjectionHandlers(db)["catalog.reference-artwork.set"]!;
    const picture = (name: string) => ({ url: `https://assets.test/${name}.webp`, width: 640, height: 231 });
    const set = async (referenceRecordId: string, logo: string | null, symbol: string | null) => {
      const named = (name: string | null) =>
        name && { ...picture(name), sourceUrl: "https://images.scrydex.com/pokemon/a-logo/logo", sourceHash: "0" };
      const data = { referenceRecordId, logo: named(logo), symbol: named(symbol) };
      await apply(buildTransportEvent("catalog.reference-artwork.set", data));
    };
    const shown = async () =>
      (await readSetDirectory(db)).map((of) => [of.slug, of.logo, of.symbol, of.game?.logo ?? null]);

    await set("ref_old", "old-logo", "old-symbol");
    await set("ref_new", "new-logo", "new-mark");
    await set("ref_Game", "game", null);
    await set("ref_nobody", "nobody", null);
    expect(await shown()).toEqual([
      ["new-set", picture("new-logo"), picture("new-mark"), null],
      ["part", null, null, picture("game")],
      ["old-set", picture("old-logo"), picture("old-symbol"), picture("game")],
      ["undated", null, null, null],
    ]);
    expect(await getDiscoveryBrowseSetPageBySlug(db, "new-set")).toMatchObject({
      logo: picture("new-logo"),
      symbol: picture("new-mark"),
    });
    expect(await getDiscoveryBrowseSetPageBySlug(db, "undated")).toMatchObject({ logo: null, symbol: null });

    await set("ref_old", null, "new-symbol");
    await set("ref_Game", null, null);
    expect((await shown())[2]).toEqual(["old-set", null, picture("new-symbol"), null]);
  });
});

function set({ id, ...rest }: Readonly<{ id: string; slug: string; name: string } & Record<string, unknown>>) {
  return {
    reference_record_id: id,
    type_key: "expansion",
    code: null,
    game: null,
    series: null,
    release_date: "1999-01-09",
    item_count: 1,
    for_sale_count: 0,
    release_id: null,
    logo: null,
    symbol: null,
    ...rest,
  };
}

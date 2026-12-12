import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { t } from "@chase-sets/localization";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { module as discoveryModule } from "../../../index";
import { discoveryItemDetailRoutes } from "../api/route";
import { getDiscoveryItemDetail, getDiscoveryItemDetailSellerOverlay } from "./queries";
import { compareRustSellerOverlayFixture, type SellerOverlayFixtureScope } from "./seller-overlay-parity.test-support";

const databaseUrl = process.env.TEST_DATABASE_URL;
const parityBinary = process.env.DISCOVERY_SELLER_OVERLAY_PARITY_BINARY;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the Discovery item-detail lookup DB tests in CI.");
if (parityBinary !== undefined && (!databaseUrl || !isAbsolute(parityBinary) || /^[/\\]{2}/u.test(parityBinary))) {
  throw new Error("Seller-overlay parity requires a disposable fixture and an absolute binary path.");
}
const describeDb = databaseUrl ? describe : describe.skip;

async function requireSellerOverlayParityDatabase(connection: string) {
  const nonce = process.env.DISCOVERY_SELLER_OVERLAY_PARITY_NONCE;
  const port = Number(
    connection.match(
      /^postgresql:\/\/seller_overlay_parity:[0-9a-f]{64}@127\.0\.0\.1:([1-9]\d{0,4})\/seller_overlay_parity$/u,
    )?.[1],
  );
  if (
    connection !== connection.trim() ||
    !Number.isInteger(port) ||
    port === 5432 ||
    port > 65535 ||
    !nonce ||
    !/^[0-9a-f]{64}$/u.test(nonce) ||
    nonce.length !== 64
  ) {
    throw new Error("Seller-overlay parity requires an explicit loopback Postgres fixture.");
  }
  const pools = createMultiContextTestPools({ discovery: connection });
  try {
    // The disposable setup stamps the target database with COMMENT ON DATABASE.
    // Unlike a session setting, this label cannot come from PGOPTIONS.
    const marker = await pools.discovery.query<{ admitted: boolean }>(
      `SELECT current_database() = 'seller_overlay_parity' AND current_user = 'seller_overlay_parity'
       AND db.datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
       AND current_setting('server_version_num')::int / 10000 = 18
       AND shobj_description(db.oid,'pg_database') = $1
       AND NOT EXISTS (SELECT FROM pg_depend WHERE refclassid = 'pg_namespace'::regclass
                       AND refobjid = 'public'::regnamespace) AS admitted
       FROM pg_catalog.pg_database AS db
       WHERE db.datname = pg_catalog.current_database()`,
      ["seller-overlay-parity:" + nonce],
    );
    if (marker.rows[0]?.admitted !== true) {
      throw new Error("Seller-overlay fixture identity did not match.");
    }
    return pools.discovery;
  } catch (error) {
    await closeMultiContextTestPools(pools);
    throw error;
  }
}

function sellerOverlaySelect(
  name: "item_reference" | "account_offer_matches" | "seller_inventory" | "listing_stock_exists" | "selected_listing",
) {
  return readFileSync(new URL(`../api/seller-overlay-backend/src/sql/${name}.sql`, import.meta.url), "utf8");
}

// The page lookup accepts a Catalog Item id, a current slug, or a retired slug
// that discovery_slug_redirects maps to the item by id or by target slug.
describeDb("getDiscoveryItemDetail page lookup on Postgres", () => {
  let pool: PgTransactionalPool;
  let verifiedEmpty = false;

  beforeAll(async () => {
    if (parityBinary !== undefined) {
      pool = await requireSellerOverlayParityDatabase(databaseUrl!);
      verifiedEmpty = true;
      return;
    }
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "item_detail_lookup");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).discovery;
  }, 120_000);

  beforeEach(async () => {
    if (!verifiedEmpty) await resetMultiContextTestSchemas({ discovery: pool });
    verifiedEmpty = false;
    await pool.query(realtimeOutboxSchemaSql);
    await bootstrapContextDatabase(discoveryModule, pool);
    await pool.query(`
      INSERT INTO discovery_item_detail_pages (catalog_item_id, slug, title, status, product_schema) VALUES
        ('cat_one', 'item-one', 'One', 'published', '{}'::jsonb),
        ('cat_two', 'item-two', 'Two', 'published', '{}'::jsonb),
        ('cat_slug_clash', 'cat_one', 'Slug clash', 'published', '{}'::jsonb),
        ('cat_no_slug', '', 'No slug', 'published', '{}'::jsonb);
      INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug) VALUES
        ('item', 'old-item-one', 'cat_one', 'item-one'),
        ('item', 'old-item-two', 'cat_retired', 'item-two'),
        ('category', 'old-category', 'cat_two', 'item-two');
    `);
  });

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  const lookup = async (input: string) => (await getDiscoveryItemDetail(pool, input))?.catalog_item_id ?? null;

  it("resolves an id, a current slug, and retired slugs by entity id or target slug", async () => {
    expect(await lookup("cat_two")).toBe("cat_two");
    expect(await lookup("item-two")).toBe("cat_two");
    expect(await lookup("old-item-one")).toBe("cat_one");
    expect(await lookup("old-item-two")).toBe("cat_two");
  });

  it("prefers a slug match over an id match and ignores other entity kinds, empty slugs, and unknown input", async () => {
    expect(await lookup("cat_one")).toBe("cat_slug_clash");
    expect(await lookup("old-category")).toBeNull();
    expect(await lookup("")).toBeNull();
    expect(await lookup("missing")).toBeNull();
  });

  async function seedSellerOverlay() {
    await pool.query(`
      INSERT INTO discovery_market_accounts (account_id, status)
      VALUES ('acct_owner', 'active'), ('acct_other', 'active'), ('acct_buyer', 'active');
      INSERT INTO discovery_market_supply_locations
        (storage_location_id, account_id, name, ship_from_code, is_archived, updated_at)
      VALUES ('loc_owner', 'acct_owner', 'Vault', 'US', false, now()),
             ('loc_archived', 'acct_owner', 'Listing stock', 'LISTING-STOCK', true, now()),
             ('loc_other', 'acct_other', 'Listing stock', 'LISTING-STOCK', false, now());
      INSERT INTO discovery_market_supply_items
        (item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id,
         total_quantity, last_stream_version, updated_at)
      VALUES ('inv_owner', 'acct_owner', 'cat_one', 'cat_one::', 'loc_owner', 4, 1, now()),
             ('inv_held', 'acct_owner', 'cat_one', 'cat_one::', 'loc_owner', 1, 1, now()),
             ('inv_archived', 'acct_owner', 'cat_one', 'cat_one::', 'loc_archived', 4, 1, now()),
             ('inv_wrong_item', 'acct_owner', 'cat_two', 'cat_two::', 'loc_owner', 4, 1, now()),
             ('inv_other', 'acct_other', 'cat_one', 'cat_one::', 'loc_other', 4, 1, now());
      INSERT INTO discovery_market_supply_holds
        (hold_id, item_id, quantity, status, last_stream_version, updated_at)
      VALUES ('hold_active', 'inv_owner', 2, 'active', 1, now()),
             ('hold_released', 'inv_owner', 2, 'released', 1, now()),
             ('hold_all', 'inv_held', 1, 'active', 1, now());
      INSERT INTO discovery_market_listings
        (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, price_amount,
         price_currency_code, listing_stream_version, quantity_cap, supply_total_quantity,
         active_held_quantity, product_measure_snapshot, status, product_summary)
      VALUES ('lst_owner', 'acct_owner', 'inv_owner', 'cat_one', 'cat_one::', '7.00', 'USD', 1, 4, 4, 2, '{}', 'active', 'Owned'),
             ('lst_wrong_item', 'acct_owner', 'inv_wrong_item', 'cat_two', 'cat_two::', '7.00', 'USD', 1, 4, 4, 0, '{}', 'active', 'Other item'),
             ('lst_other', 'acct_other', 'inv_other', 'cat_one', 'cat_one::', '1.00', 'USD', 1, 4, 4, 0, '{}', 'active', 'Other seller');
      INSERT INTO discovery_offer_demand_matches
        (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
         price_currency_code, offer_stream_version, quantity_requested, status, created_at)
      VALUES ('off_fixture', 'acct_buyer', 'cat_one', 'cat_one::', 'One', '6.00', 'USD', 1, 3, 'submitted',
              '1969-12-31 23:59:59.999900+00');
    `);
  }

  it("executes the Rust reader's fixed SELECTs against the incumbent seller overlay fixture", async () => {
    await seedSellerOverlay();
    const accountId = "acct_owner";
    const catalogItemId = "cat_one";
    const select = sellerOverlaySelect("item_reference");
    for (const [input, expected] of [
      ["cat_one", "cat_slug_clash"],
      ["old-item-one", "cat_one"],
      ["old-item-two", "cat_two"],
      ["old-category", null],
    ] as const) {
      expect(await lookup(input)).toBe(expected);
      const resolved = await pool.query<{ catalog_item_id: string }>(select, [input]);
      expect(resolved.rows[0]?.catalog_item_id ?? null).toBe(expected);
    }

    const incumbent = await getDiscoveryItemDetailSellerOverlay(pool, {
      accountId,
      catalogItemId,
      selectedListingId: "lst_owner",
    });
    expect(incumbent.accountOfferMatches).toEqual([
      expect.objectContaining({ offer_id: "off_fixture", listing_price_amount: "7.00", can_fulfill: false }),
    ]);
    expect(incumbent.sellerInventoryItems).toEqual([
      expect.objectContaining({ item_id: "inv_owner", available_quantity: 2 }),
    ]);
    expect(incumbent.hasListingStockLocation).toBe(false);
    expect(incumbent.selectedSellerListing?.listing_id).toBe("lst_owner");

    const offers = await pool.query<{ rank_created_at_ms: string; created_at: string }>(
      sellerOverlaySelect("account_offer_matches"),
      [accountId, catalogItemId],
    );
    expect(
      offers.rows.map(({ rank_created_at_ms, ...row }) => {
        expect(rank_created_at_ms).toBe("-1");
        expect(Number(rank_created_at_ms)).toBe(Date.parse(row.created_at));
        return { ...row, acceptance_terms: null };
      }),
    ).toEqual(incumbent.accountOfferMatches);
    const inventory = await pool.query(sellerOverlaySelect("seller_inventory"), [accountId, catalogItemId]);
    expect(inventory.rows).toEqual(incumbent.sellerInventoryItems);
    const stock = await pool.query(sellerOverlaySelect("listing_stock_exists"), [accountId]);
    expect(stock.rows).toEqual([{ exists: incumbent.hasListingStockLocation }]);

    for (const listing of ["lst_owner", "lst_other", "lst_wrong_item"]) {
      const expected = await getDiscoveryItemDetailSellerOverlay(pool, {
        accountId,
        catalogItemId,
        selectedListingId: listing,
      });
      const selected = await pool.query(sellerOverlaySelect("selected_listing"), [listing, accountId, catalogItemId]);
      expect(selected.rows[0] ?? null).toEqual(expected.selectedSellerListing);
      expect(expected.selectedSellerListing?.listing_id ?? null).toBe(listing === "lst_owner" ? "lst_owner" : null);
    }
  });

  it.skipIf(parityBinary === undefined)(
    "matches the mounted seller overlay with the full native reader",
    async () => {
      await seedSellerOverlay();
      // Give byte order and timestamp microseconds the opposite answer from
      // the incumbent's en-US collation and millisecond comparison.
      await pool.query(
        `INSERT INTO discovery_offer_demand_matches
         (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
          price_currency_code, offer_stream_version, quantity_requested, status, created_at)
       VALUES ($1, 'acct_buyer', 'cat_one', 'cat_one::', 'One', '6.00', 'USD', 1, 3, 'submitted',
               '1969-12-31 23:59:59.999800+00'),
              ('off_zebra', 'acct_buyer', 'cat_one', 'cat_one::', 'One', '6.00', 'USD', 1, 3, 'submitted',
               '1969-12-31 23:59:59.999100+00')`,
        ["off_\u00e9clair"],
      );
      await pool.query(`
        INSERT INTO discovery_market_supply_holds
          (hold_id,item_id,quantity,status,last_stream_version,updated_at)
        VALUES ('hold_other','inv_other',3,'active',1,now());
        INSERT INTO discovery_item_detail_sell_list_lines
          (seller_account_id,line_id,line_type,offer_id,updated_at)
        VALUES ('acct_other','line_other','selected-offer','off_fixture',now());
        INSERT INTO discovery_market_listings
          (listing_id,account_id,inventory_item_id,catalog_catalog_item_id,product_id,price_amount,
           price_currency_code,listing_stream_version,quantity_cap,supply_total_quantity,active_held_quantity,
           product_measure_snapshot,status,product_summary)
        VALUES ('lst_variant','acct_other','inv_other','cat_one','other-variant','3.00',
                'USD',1,4,4,0,'{}','active','Other variant');
        INSERT INTO discovery_offer_demand_matches
          (offer_id,buyer_account_id,catalog_catalog_item_id,product_id,item_title,price_amount,
           price_currency_code,offer_stream_version,quantity_requested,status,created_at)
        VALUES ('off_variant','acct_buyer','cat_one','other-variant','Variant','1.00','USD',1,1,'submitted',now());
      `);
      const accountId = "acct_owner";
      const catalogItemId = "cat_one";
      const itemReference = "old-item-one";
      const actorWith = (...permissions: string[]) => ({ accountId, permissions });
      async function readBoth(scope: SellerOverlayFixtureScope, expectedError?: { code: string; message: string }) {
        const app = new Hono<AuthenticatedApiEnv>();
        app.use("*", async (context, next) => {
          context.set(
            "actor",
            scope.actor && {
              sessionId: "ses_fixture",
              tenantId: "tenant_fixture",
              userId: "user_fixture",
              accountId: scope.actor.accountId,
              membershipId: "member_fixture",
              roleKey: "fixture",
              permissions: [...scope.actor.permissions],
            },
          );
          await next();
        });
        app.route(
          "/api/marketplace/items",
          discoveryItemDetailRoutes({
            getItemDetail: (reference) => getDiscoveryItemDetail(pool, reference),
            getSellerOverlay: (params) => getDiscoveryItemDetailSellerOverlay(pool, params),
            findSimilarItems: async () => null,
            projectors: [],
          }),
        );
        const query =
          scope.selectedListingId === null ? "" : `?selectedListingId=${encodeURIComponent(scope.selectedListingId)}`;
        const response = await app.request(
          `/api/marketplace/items/${encodeURIComponent(scope.itemReference)}/seller-overlay${query}`,
        );
        expect(response.status).toBe(scope.expectedStatus);
        const body: unknown = await response.json();
        await compareRustSellerOverlayFixture(
          parityBinary!,
          pool,
          scope,
          expectedError ? { error: expectedError } : body,
        );
        return body;
      }
      const fullActor = actorWith("listings.view", "listings.manage", "offers.view");
      for (const [selectedListingId, actor, offers, seller] of [
        ["lst_owner", fullActor, true, true],
        ["lst_other", fullActor, true, true],
        ["lst_wrong_item", fullActor, true, true],
        [null, fullActor, true, true],
        ["", fullActor, true, true],
        ["lst_owner", actorWith("listings.view", "offers.view"), true, false],
        ["lst_owner", actorWith("listings.view", "listings.manage"), false, true],
      ] as const) {
        const incumbent = await readBoth({
          expectedStatus: 200,
          actor,
          itemReference,
          catalogItemId,
          selectedListingId,
        });
        const body = incumbent as Awaited<ReturnType<typeof getDiscoveryItemDetailSellerOverlay>>;
        expect(body.accountOfferMatches.map((offer) => offer.offer_id)).toEqual(
          offers ? ["off_\u00e9clair", "off_fixture", "off_zebra"] : [],
        );
        expect(body.selectedSellerListing?.listing_id ?? null).toBe(
          seller && selectedListingId === "lst_owner" ? "lst_owner" : null,
        );
        expect(body.sellerInventoryItems).toEqual(
          seller ? [expect.objectContaining({ item_id: "inv_owner", available_quantity: 2 })] : [],
        );
        expect(body.hasListingStockLocation).toBe(false);
        for (const offer of body.accountOfferMatches) {
          expect(offer).toMatchObject({ listing_price_amount: "7.00", in_sell_list: false });
        }
      }
      const other = (await readBoth({
        expectedStatus: 200,
        actor: { ...fullActor, accountId: "acct_other" },
        itemReference,
        catalogItemId,
        selectedListingId: "lst_other",
      })) as Awaited<ReturnType<typeof getDiscoveryItemDetailSellerOverlay>>;
      expect(other.selectedSellerListing?.listing_id).toBe("lst_other");
      expect(other.hasListingStockLocation).toBe(true);
      expect(other.sellerInventoryItems).toEqual([
        expect.objectContaining({ item_id: "inv_other", available_quantity: 1 }),
      ]);
      expect(other.accountOfferMatches).toContainEqual(expect.objectContaining({ offer_id: "off_variant" }));
      expect(other.accountOfferMatches).toContainEqual(
        expect.objectContaining({ offer_id: "off_fixture", in_sell_list: true, listing_price_amount: "1.00" }),
      );
      for (const [scope, code, key] of [
        [
          { expectedStatus: 401, actor: null, itemReference },
          "unauthenticated",
          "discovery.features.itemDetail.api.route.auth.required",
        ],
        [
          { expectedStatus: 403, actor: actorWith(), itemReference },
          "forbidden",
          "discovery.features.itemDetail.api.route.forbidden",
        ],
        [
          { expectedStatus: 403, actor: actorWith("offers.view", "listings.manage"), itemReference },
          "forbidden",
          "discovery.features.itemDetail.api.route.forbidden",
        ],
        [
          {
            expectedStatus: 404,
            actor: actorWith(),
            itemReference: "missing-item",
          },
          "not_found",
          "discovery.features.itemDetail.api.route.item.not.found",
        ],
      ] as const) {
        const incumbent = await readBoth(
          {
            ...scope,
            selectedListingId: "lst_owner",
          },
          { code, message: key },
        );
        expect(incumbent).toEqual({ error: { code, message: t(key) } });
      }
    },
    45_000,
  );

  it("plans the page lookup without a sequential scan of discovery_item_detail_pages", async () => {
    const statements: string[] = [];
    const recording: PgQueryable = {
      query: (text: string, values?: readonly unknown[]) => {
        statements.push(text);
        return pool.query(text, values);
      },
    };
    await getDiscoveryItemDetail(recording, "old-item-two");
    const client = await pool.connect();
    try {
      await client.query("SET enable_seqscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${statements[0]}`, ["old-item-two"]);
      const lines = plan.rows.map((row) => row["QUERY PLAN"]);
      expect(lines.filter((line) => /Seq Scan on discovery_item_detail_pages/.test(line))).toEqual([]);
    } finally {
      await client.query("RESET enable_seqscan");
      client.release();
    }
  });
});

import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createCertificates,
  startSentinel,
  startTlsProxy,
} from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { t } from "@chase-sets/localization";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { module as discoveryModule } from "../../../index";
import { discoveryItemDetailRoutes } from "../api/route";
import {
  itemPageFixtureCaPath,
  itemPageBaseTables,
  itemPageReadViews,
  withNativeItemPageProbe,
} from "./item-page-native-parity.test-support";
import { readRustItemPageFixture } from "./item-page-parity.test-support";
import { installItemPageReaderViews } from "./item-page-reader-views";
import { getDiscoveryItemDetail } from "./queries";

const databaseUrl = process.env.TEST_DATABASE_URL;
const parityBinary = process.env.DISCOVERY_ITEM_PAGE_PARITY_BINARY;
const nativeBinary = process.env.DISCOVERY_ITEM_PAGE_NATIVE_PARITY_BINARY;
if (!databaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for item-detail market DB tests in CI.");
}
for (const binary of [parityBinary, nativeBinary]) {
  if (binary !== undefined && (!databaseUrl || !isAbsolute(binary))) {
    throw new Error("Item-page parity requires a disposable fixture and an absolute binary path.");
  }
}
const describeDb = databaseUrl ? describe : describe.skip;

async function requireItemPageParityDatabase(connection: string) {
  const target = URL.parse(connection);
  if (
    !target ||
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    target.hostname !== "127.0.0.1" ||
    !target.port ||
    target.search ||
    target.hash
  ) {
    throw new Error("Item-page parity requires an explicit loopback Postgres fixture.");
  }
  const probe = createMultiContextTestPools({ probe: connection });
  try {
    const marker = await probe.probe.query<{ marker: string | null }>(
      `SELECT pg_catalog.shobj_description(db.oid, 'pg_database') AS marker
       FROM pg_catalog.pg_database AS db
       WHERE db.datname = pg_catalog.current_database()`,
    );
    if (marker.rows[0]?.marker !== "chase-sets:discovery-item-page:disposable:v1") {
      throw new Error("Item-page fixture identity did not match.");
    }
  } finally {
    await closeMultiContextTestPools(probe);
  }
}

describeDb("Discovery item-detail market ordering and product facts on Postgres", () => {
  let pool: PgTransactionalPool;
  let discoveryUrl: string;

  beforeAll(async () => {
    if (parityBinary !== undefined || nativeBinary !== undefined) await requireItemPageParityDatabase(databaseUrl!);
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "item_detail_market");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    discoveryUrl = urls.discovery;
    pool = createMultiContextTestPools(urls).discovery;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ discovery: pool });
    await pool.query(realtimeOutboxSchemaSql);
    await bootstrapContextDatabase(discoveryModule, pool);
    await withPgTransaction(pool, installItemPageReaderViews);
    await pool.query(`
      INSERT INTO discovery_market_accounts
        (account_id, seller_slug, seller_display_name, status, seller_listing_availability_status)
      VALUES ('acc_seller', 'seller', 'Seller', 'active', 'available'),
             ('acc_buyer', 'buyer', 'Buyer', 'active', 'available');
      INSERT INTO discovery_item_detail_pages (catalog_item_id, slug, title, status, product_schema)
      VALUES ('cat_market', 'market-item', 'Market item', 'published', '{}'::jsonb);
    `);
  });

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  async function seedMarket() {
    const normalListings = Array.from({ length: 24 }, (_, index) => {
      const number = String(index + 1).padStart(2, "0");
      return `('listing_${number}', 'listing-${number}', 'market-item', 'acc_seller', 'inv_${number}', 'cat_market', 'product_${number}',
         'Market item', '10.00', 'USD', 1, 1, 1, 0, '{}'::jsonb, 'active',
         '2026-01-01T00:00:${number}.000Z', '2026-02-01T00:00:${number}.000Z')`;
    }).join(",\n");

    await pool.query(`
      INSERT INTO discovery_market_listings
        (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id,
         product_id, item_title, price_amount, price_currency_code, listing_stream_version, quantity_cap,
         supply_total_quantity, active_held_quantity, product_measure_snapshot, status, created_at, updated_at)
      VALUES
        ${normalListings},
        ('listing_tie_old', 'tie-old', 'market-item', 'acc_seller', 'inv_tie_old', 'cat_market', 'product_tie',
         'Market item', '10.00', 'USD', 1, 1, 1, 0, '{}'::jsonb, 'active',
         '2026-01-01T00:00:23.000Z', '2026-02-01T00:00:01.000Z'),
        ('listing_tie_new', 'tie-new', 'market-item', 'acc_seller', 'inv_tie_new', 'cat_market', 'product_tie',
         'Market item', '10.00', 'USD', 1, 1, 1, 0, '{}'::jsonb, 'active',
         '2026-01-01T00:00:24.000Z', '2026-02-01T00:00:02.000Z'),
        ('listing_outside', 'outside', 'market-item', 'acc_seller', 'inv_outside', 'cat_market', 'product_outside',
         'Market item', '99.00', 'USD', 1, 1, 1, 0, '{}'::jsonb, 'active',
         '2026-01-01T00:00:25.000Z', '2026-02-01T00:00:25.000Z'),
        ('listing_eur_valid', 'eur-valid', 'market-item', 'acc_seller', 'inv_eur_valid', 'cat_market', 'product_eur',
         'Market item', '1.00', 'ZZZ', 1, 1, 1, 0, '{}'::jsonb, 'active',
         '2026-01-01T00:00:26.000Z', '2026-02-01T00:00:26.000Z'),
        ('listing_eur_invalid', 'eur-invalid', 'market-item', 'acc_seller', 'inv_eur_invalid', 'cat_market', 'product_invalid',
         'Market item', 'abc', 'ZZZ', 1, 1, 1, 0, '{}'::jsonb, 'active',
         '2026-01-01T00:00:27.000Z', '2026-02-01T00:00:27.000Z');

      INSERT INTO discovery_offer_demand_matches
        (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
         price_currency_code, offer_stream_version, quantity_requested, status, created_at, updated_at)
      VALUES
        ('offer_low', 'acc_buyer', 'cat_market', 'product_outside', 'Market item', '5.00', 'USD', 1, 1, 'submitted',
         '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z'),
        ('offer_best', 'acc_buyer', 'cat_market', 'product_outside', 'Market item', '7.00', 'USD', 1, 2, 'submitted',
         '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z');
    `);
  }

  it("keeps the canonical boundary order, guards invalid prices, and returns out-of-window product facts", async () => {
    await seedMarket();
    const detail = await getDiscoveryItemDetail(pool, "market-item");
    expect(detail).not.toBeNull();
    expect(detail!.market_listings).toHaveLength(25);
    expect(detail!.market_listings.map((listing) => listing.listing_id)).toContain("listing_tie_old");
    expect(detail!.market_listings.map((listing) => listing.listing_id)).not.toContain("listing_tie_new");
    expect(detail!.market_products ?? []).toEqual(
      expect.arrayContaining([
        { product_id: "product_outside", lowest_listing_id: "listing_outside", best_offer_id: "offer_best" },
        { product_id: "product_invalid", lowest_listing_id: null, best_offer_id: null },
      ]),
    );
    expect((detail!.market_product_listings ?? []).map((listing) => listing.listing_id)).toContain("listing_outside");
    expect((detail!.market_product_listings ?? []).map((listing) => listing.listing_id)).toContain(
      "listing_eur_invalid",
    );
    expect((detail!.market_product_listings ?? []).map((listing) => listing.listing_id)).toContain("listing_eur_valid");
    expect(detail!.market_summary).not.toBeNull();
  });

  it("returns empty market arrays when the item has no visible rows", async () => {
    const detail = await getDiscoveryItemDetail(pool, "market-item");

    expect(detail?.market_listings).toEqual([]);
    expect(detail?.offer_demand_matches).toEqual([]);
    expect(detail?.market_products).toEqual([]);
    expect(detail?.market_product_listings).toEqual([]);
  });

  async function seedPublicItemPages() {
    await seedMarket();
    await pool.query(`
      INSERT INTO discovery_item_detail_pages (catalog_item_id, slug, title, status, product_schema)
      VALUES ('cat_empty', 'empty-item', 'Empty item', 'published', '{}'::jsonb),
             ('cat_precision', 'precision-item', 'Precision item', 'published', '{}'::jsonb);
      INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug)
      VALUES ('item', 'retired-item', 'cat_retired', 'market-item'),
             ('item', 'old-item-id', 'cat_market', ''),
             ('category', 'not-an-item-alias', 'cat_market', 'market-item');
      INSERT INTO discovery_market_accounts (account_id, status, seller_listing_availability_status)
      VALUES ('acc_unavailable', 'active', 'away');
      INSERT INTO discovery_buyer_offer_standing (account_id, offers_away, away_stream_version)
      VALUES ('acc_unavailable', true, 1);
      INSERT INTO discovery_market_listings
        (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id,
         product_id, item_title, price_amount, price_currency_code, listing_stream_version, quantity_cap,
         product_measure_snapshot, status)
      VALUES ('hidden_inactive', 'inactive', 'empty-item', 'acc_seller', 'inv_inactive', 'cat_empty',
              'product_inactive', 'Empty', '1', 'USD', 1, 1, '{}', 'inactive'),
             ('hidden_seller', 'away', 'empty-item', 'acc_unavailable', 'inv_unavailable', 'cat_empty',
              'product_unavailable', 'Empty', '1', 'USD', 1, 1, '{}', 'active');
      INSERT INTO discovery_offer_demand_matches
        (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
         price_currency_code, offer_stream_version, quantity_requested, status)
      VALUES ('hidden_accepted', 'acc_buyer', 'cat_empty', 'product_accepted', 'Empty', '9', 'USD', 1, 1, 'accepted'),
             ('hidden_away', 'acc_unavailable', 'cat_empty', 'product_away', 'Empty', '9', 'USD', 1, 1, 'submitted');
      INSERT INTO discovery_item_detail_product_contents
        (line_id, container_catalog_item_id, contained_catalog_item_id, quantity, content_type_id,
         content_type_display_name, inclusion_policy_id, inclusion_policy_display_name, resolved_fact_hash)
      VALUES ('line_contains', 'cat_market', 'cat_empty', 2, 'card',
              '{"defaultLocale":"en","values":{"en":"Card"}}'::jsonb, NULL, NULL, 'fixture-a'),
             ('line_included', 'cat_empty', 'cat_market', NULL, 'bonus',
              '{"values":{"ja":"Bonus"}}'::jsonb, 'included',
              '{"defaultLocale":"en","values":{"en":"Included"}}'::jsonb, 'fixture-b');
      INSERT INTO discovery_market_listings
        (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id,
         product_id, item_title, price_amount, price_currency_code, listing_stream_version, quantity_cap,
         supply_total_quantity, active_held_quantity, product_measure_snapshot, status, created_at)
      VALUES ('listing_z', 'precision-z', 'precision-item', 'acc_seller', 'inv_precision_z', 'cat_precision',
              'product_precision_z', 'Precision item', '2.00', 'USD', 1, 1, 1, 0, '{}'::jsonb, 'active',
              '1969-12-31T23:59:59.999100Z'),
             ('listing_a', 'precision-a', 'precision-item', 'acc_seller', 'inv_precision_a', 'cat_precision',
              'product_precision_a', 'Precision item', '2.00', 'USD', 1, 1, 1, 0, '{}'::jsonb, 'active',
              '1969-12-31T23:59:59.999900Z');
      INSERT INTO discovery_offer_demand_matches
        (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount,
         price_currency_code, offer_stream_version, quantity_requested, status, created_at)
      VALUES ('offer_z', 'acc_buyer', 'cat_precision', 'product_precision_z', 'Precision item', '2.00',
              'USD', 1, 1, 'submitted', '1969-12-31T23:59:59.999100Z'),
             ('offer_a', 'acc_buyer', 'cat_precision', 'product_precision_a', 'Precision item', '2.00',
              'USD', 1, 1, 'submitted', '1969-12-31T23:59:59.999900Z');
    `);
  }

  function publicItemApp() {
    return new Hono<AuthenticatedApiEnv>().route(
      "/api/marketplace/items",
      discoveryItemDetailRoutes({
        getItemDetail: (reference) => getDiscoveryItemDetail(pool, reference),
        getSellerOverlay: () => {
          throw new Error("Public item parity must not use the seller overlay.");
        },
        findSimilarItems: () => {
          throw new Error("Public item parity must not read suggestions.");
        },
        projectors: [],
      }),
    );
  }

  const publicFixtures = [
    { itemReference: "market-item", catalogItemId: "cat_market" },
    { itemReference: "cat_market", catalogItemId: "cat_market" },
    { itemReference: "retired-item", catalogItemId: "cat_market" },
    { itemReference: "old-item-id", catalogItemId: "cat_market" },
    { itemReference: "not-an-item-alias", catalogItemId: null },
    { itemReference: "empty-item", catalogItemId: "cat_empty" },
    { itemReference: "precision-item", catalogItemId: "cat_precision" },
    { itemReference: "missing'--", catalogItemId: null },
  ] as const;

  it.skipIf(parityBinary === undefined)(
    "matches the mounted public item page with the Rust projection on disposable Postgres",
    async () => {
      await seedPublicItemPages();
      const app = publicItemApp();
      const fixtures = publicFixtures;
      for (const fixture of fixtures) {
        const response = await app.request(`/api/marketplace/items/${encodeURIComponent(fixture.itemReference)}`);
        const incumbent: unknown = await response.json();
        const native = await readRustItemPageFixture(parityBinary!, pool, fixture);
        expect(native.status).toBe(response.status);
        if (fixture.catalogItemId === null) {
          expect(response.status).toBe(404);
          const messageKey = "discovery.features.itemDetail.api.route.item.not.found";
          expect(native.selects).toBe(1);
          // The native fixture sends the exact message key in place of a localization host.
          expect(native.body).toEqual({ error: { code: "not_found", message: messageKey } });
          expect(incumbent).toEqual({ error: { code: "not_found", message: t(messageKey) } });
          continue;
        }
        expect(response.status).toBe(200);
        expect(incumbent).toHaveProperty("catalog_item_id", fixture.catalogItemId);
        expect(native.selects).toBe(8);
        expect(native.body).toEqual(incumbent);
        if (fixture.itemReference === "market-item") {
          expect(native.body.market_listings).toHaveLength(25);
          expect(native.body.contents).toHaveLength(1);
          expect(native.body.included_in).toHaveLength(1);
        }
        if (fixture.itemReference === "empty-item") {
          expect(native.body.market_listings).toEqual([]);
          expect(native.body.offer_demand_matches).toEqual([]);
          expect(native.body.market_products).toEqual([]);
        }
        if (fixture.itemReference === "precision-item") {
          // PostgreSQL ordered z before a by microseconds. Both become the same
          // JavaScript millisecond, so the public windows break the tie by id.
          expect(native.body.market_listings).toMatchObject([{ listing_id: "listing_a" }, { listing_id: "listing_z" }]);
          expect(native.body.offer_demand_matches).toMatchObject([{ offer_id: "offer_a" }, { offer_id: "offer_z" }]);
        }
      }
    },
    60_000,
  );

  it.skipIf(nativeBinary === undefined)(
    "matches the mounted public item page through a restricted native reader login",
    async () => {
      await seedPublicItemPages();
      const app = publicItemApp();
      const target = new URL(discoveryUrl);
      const database = target.pathname.slice(1);
      expect(database).toMatch(/^item_detail_market_discovery_[0-9a-f]{8}$/);
      // The database owner cannot create logins; the fixture administrator does, on this database only.
      const adminUrl = new URL(databaseUrl!);
      adminUrl.pathname = `/${database}`;
      const { setup } = createMultiContextTestPools({ setup: adminUrl.href });
      const role = `item_page_reader_${randomUUID().replaceAll("-", "")}`;
      const password = randomUUID();
      const directory = await mkdtemp(join(tmpdir(), "discovery-item-page-native-"));
      try {
        const certs = await createCertificates(directory);
        await copyFile(certs.caA, itemPageFixtureCaPath(directory));
        await setup.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
        try {
          await setup.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
          for (const view of itemPageReadViews) await setup.query(`GRANT SELECT ON public.${view} TO ${role}`);
          for (const table of itemPageBaseTables) {
            await withPgTransaction(setup, async (db) => {
              await db.query(`SET LOCAL ROLE ${role}`);
              // The refused read fails its transaction, which then could not commit.
              await db.query("SAVEPOINT refused");
              await expect(db.query(`SELECT * FROM public.${table} LIMIT 0`)).rejects.toMatchObject({ code: "42501" });
              await db.query("ROLLBACK TO SAVEPOINT refused");
            });
          }
          const sentinel = await startSentinel();
          const proxy = await startTlsProxy(certs.serverA, { host: target.hostname, port: Number(target.port) });
          try {
            const references = publicFixtures.map((fixture) => fixture.itemReference);
            const login = { port: proxy.port, database, role, password };
            await withNativeItemPageProbe(nativeBinary!, directory, sentinel.port, async (probe) => {
              await expect(probe({ login: { ...login, password: "wrong-password" }, references })).rejects.toThrow(
                "verified login refused",
              );
              const native = await probe({ login, references });
              for (const [index, fixture] of publicFixtures.entries()) {
                const response = await app.request(
                  `/api/marketplace/items/${encodeURIComponent(fixture.itemReference)}`,
                );
                const incumbent: unknown = await response.json();
                const page = native[index]!;
                expect(page.status).toBe(response.status);
                if (fixture.catalogItemId === null) {
                  const messageKey = "discovery.features.itemDetail.api.route.item.not.found";
                  expect(response.status).toBe(404);
                  expect(page.body).toEqual({ error: { code: "not_found", message: messageKey } });
                  expect(incumbent).toEqual({ error: { code: "not_found", message: t(messageKey) } });
                  continue;
                }
                expect(response.status).toBe(200);
                expect(incumbent).toHaveProperty("catalog_item_id", fixture.catalogItemId);
                expect(page.body).toEqual(incumbent);
              }
            });
            expect(sentinel.connections()).toBe(0);
            expect(proxy.connections()).toBeGreaterThan(0);
          } finally {
            await Promise.all([sentinel.close(), proxy.close()]);
          }
        } finally {
          // Only grants to this newly created random role, and only in this database.
          for (const table of itemPageReadViews) {
            await setup.query(`REVOKE ALL PRIVILEGES ON public.${table} FROM ${role}`);
          }
          await setup.query(`REVOKE USAGE ON SCHEMA public FROM ${role}`);
          await setup.query(`DROP ROLE ${role}`);
        }
      } finally {
        await closeMultiContextTestPools({ setup });
        await rm(directory, { recursive: true, force: true });
      }
    },
    90_000,
  );
});

import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestPools,
  closeMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { buildDiscoveryApi } from "../../api";
import { module as discovery } from "../../index";
import { createDiscoveryServices } from "../runtime-support/services";

type Statement = { sql: string; params: readonly unknown[] };
const binary = process.env.DISCOVERY_ACCOUNT_DETAIL_PARITY_BINARY;

function probe(path: string, input: unknown): unknown {
  return JSON.parse(execFileSync(path, [], { env: {}, input: JSON.stringify(input), encoding: "utf8", timeout: 5000 }));
}

async function compare(
  db: PgTransactionalPool,
  path: string,
  endpoint: string,
  reference: string,
  expected: {
    account?: string;
    state?: string;
    listings?: string[];
    reviews?: string[];
    total?: number;
    count?: number | null;
    next?: string | null;
  },
) {
  const observed: Statement[] = [];
  const app = new Hono().route(
    "/api/marketplace",
    buildDiscoveryApi(
      createDiscoveryServices({
        connect: () => db.connect(),
        query: <Row>(sql: string, params: readonly unknown[] = []) => {
          observed.push({ sql, params });
          return db.query<Row>(sql, params);
        },
      }),
    ),
  );
  const route = "/api/marketplace/accounts/" + endpoint;
  const response = await app.request(route);
  const body = await response.json();
  expect(response.status, route).toBe(expected.account ? 200 : 404);
  if (expected.account) {
    expect(body).toMatchObject({
      account_id: expected.account,
      status: expected.state ?? "active",
      active_listing_count: expected.count === undefined ? (expected.listings?.length ?? 0) : expected.count,
      next_listing_cursor: expected.next ?? null,
      reviews: { total: expected.total ?? 0 },
    });
    expect(body.listings.map((l: { listing_id: string }) => l.listing_id)).toEqual(expected.listings ?? []);
    expect(body.reviews.items.map((r: { review_id: string }) => r.review_id)).toEqual(expected.reviews ?? []);
    expect(body).not.toHaveProperty("reputation_updated_at");
    for (const review of body.reviews.items) {
      expect(review).not.toHaveProperty("order_id");
      expect(review).not.toHaveProperty("scoring_source_fact_versions");
      if (review.review_id === "buyer")
        expect(review).toMatchObject({
          author_account_id: "author",
          author_display_name: "Public reviewer",
          reply_feedback: "Public reply",
        });
      if (review.review_id === "seller")
        expect(review).toMatchObject({
          author_account_id: "no-author",
          author_display_name: null,
          reply_feedback: null,
        });
    }
    for (const listing of body.listings) {
      expect(listing).toHaveProperty("card_variant", "Foil");
      expect(listing).not.toHaveProperty("storage_location_name");
      expect(listing).not.toHaveProperty("product_measure_snapshot");
    }
  } else expect(body).toStrictEqual({ error: { code: "not_found", message: "Account not found." } });

  const query = new URL(route, "http://localhost").searchParams;
  const request = {
    reference,
    role: query.get("role"),
    limit: query.get("limit"),
    offset: query.get("offset"),
    listings_after: query.get("listingsAfter"),
    listing_count: query.get("listingCount"),
  };
  const first = probe(path, { step: "lookup", request }) as Statement;
  expect(first).toStrictEqual(observed[0]);
  const account = (await db.query(first.sql, first.params)).rows[0] ?? null;
  const plan = probe(path, { step: "followups", request, account }) as Statement[];
  expect(plan).toHaveLength(expected.account && (!expected.state || expected.state === "active") ? 4 : 0);
  expect([first, ...plan], route).toStrictEqual(observed);
  const batches = [];
  for (const { sql, params } of plan) batches.push((await db.query(sql, params)).rows);
  const details = batches.length
    ? { listings: batches[0], count: batches[1], reviews: batches[2], listing_count: batches[3] }
    : null;
  expect(probe(path, { step: "response", account, details }), route).toStrictEqual({
    status: response.status,
    body,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
  });
}

it.skipIf(binary === undefined)(
  "matches the mounted seller storefront and its conditional statement sequence on marked PostgreSQL",
  async () => {
    const raw = process.env.TEST_DATABASE_URL;
    const nonce = process.env.DISCOVERY_ACCOUNT_DETAIL_PARITY_NONCE;
    const port = Number(
      raw?.match(
        /^postgresql:\/\/account_detail_parity:[0-9a-f]{64}@127\.0\.0\.1:([1-9]\d{0,4})\/account_detail_parity$/u,
      )?.[1],
    );
    if (
      !binary ||
      !isAbsolute(binary) ||
      /^[/\\]{2}/u.test(binary) ||
      !raw ||
      raw.trim() !== raw ||
      !Number.isInteger(port) ||
      port === 5432 ||
      port > 65535 ||
      !nonce ||
      !/^[0-9a-f]{64}$/u.test(nonce)
    ) {
      throw new Error("Expected the absolute probe and a marked literal-loopback account detail fixture.");
    }
    const pools = createMultiContextTestPools({ discovery: raw });
    const db = pools.discovery;
    try {
      const identity = await db.query(
        `SELECT current_database() = 'account_detail_parity' AND current_user = 'account_detail_parity'
        AND d.datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND current_setting('server_version_num')::int / 10000 = 18
        AND shobj_description(d.oid,'pg_database') = $1 AND NOT EXISTS
          (SELECT FROM pg_tables WHERE schemaname = 'public') AS admitted
       FROM pg_database d WHERE d.datname = current_database()`,
        ["account-detail-parity:" + nonce],
      );
      expect(identity.rows).toEqual([{ admitted: true }]);
      await db.query(realtimeOutboxSchemaSql);
      await bootstrapContextDatabase(discovery, db);
      await db.query(`
      INSERT INTO discovery_market_accounts (account_id,seller_slug,seller_display_name,status,seller_listing_availability_status) VALUES
        ('primary','shop',NULL,'active','available'), ('shop','another',NULL,'active','available'),
        ('closed','closed-shop',NULL,'closed','available'), ('sleep','sleep-shop',NULL,'suspended','available'),
        ('away','away-shop',NULL,'active','unavailable'),('encoded','a/b +',NULL,'active','available'),
        ('bulk','bulk-shop',NULL,'active','available'),
        ('author','author-shop','Public reviewer','active','available');
      UPDATE discovery_market_accounts SET badges='["founder",42]',average_rating_as_seller=4.5,founder_number=7,
        created_at='2026-01-02T00:00:00Z',review_count_as_seller=13 WHERE account_id IN ('primary','closed');
      INSERT INTO discovery_slug_redirects (entity_kind,slug,entity_id,target_slug) VALUES
        ('account','old-id','primary','no-slug'), ('account','old-slug','no-id','shop'),
        ('account','shop','closed','closed-shop'), ('account','primary','closed','closed-shop'), ('listing','wrong-kind','primary','shop');
      INSERT INTO discovery_item_detail_pages (catalog_item_id,slug,status) VALUES ('card','card-slug','active');
      INSERT INTO discovery_search_items (catalog_item_id,slug,title,status,blueprint_id,field_filter_values) VALUES
        ('card','card-slug','Card','active','bpr_seed_magic_card_print',
         '[{"fieldId":"fld_seed_card_variant","valueLabel":"Foil"}]');
      INSERT INTO discovery_market_listings (listing_id,account_id,listing_slug,inventory_item_id,catalog_catalog_item_id,product_id,
        price_amount,price_currency_code,listing_stream_version,quantity_cap,active_held_quantity,product_measure_snapshot,status,updated_at)
        SELECT id,actor,id,'stock','card',id,price,currency,version,cap,held,measure,state,'2026-05-01'::timestamptz
        FROM (VALUES ('cheap','primary','2.00','USD',1,3,1,'{}'::jsonb,'active'),('dear','primary','10.00','USD',1,1,0,'{}','active'),
          ('away-list','away','1','USD',1,1,0,'{}','active'),('closed-list','closed','1','USD',1,1,0,'{}','active'),
          ('held','primary','1','USD',1,1,1,'{}','active'),('sold','primary','1','USD',1,0,0,'{}','active'),
          ('paused','primary','1','USD',1,1,0,'{}','inactive'),('unpublished','primary','1','USD',0,1,0,'{}','active'),
          ('no-measure','primary','1','USD',1,1,0,NULL,'active'),('no-currency','primary','1',NULL,1,1,0,'{}','active'))
          AS l(id,actor,price,currency,version,cap,held,measure,state);
      INSERT INTO discovery_market_listings (listing_id,account_id,listing_slug,inventory_item_id,catalog_catalog_item_id,product_id,
        price_amount,price_currency_code,listing_stream_version,quantity_cap,product_measure_snapshot,status,updated_at)
        SELECT 'bulk-' || lpad(n::text, 4, '0'),'bulk','bulk-' || n,'stock','card','bulk','1.00','USD',1,1,'{}','active',
          '2026-05-01'::timestamptz FROM generate_series(1, 1001) AS n;
      INSERT INTO discovery_market_account_reviews (review_id,subject_account_id,author_account_id,author_role,rating,status,held,
        updated_at,revealed_at,reply_feedback,reply_status,order_id)
        SELECT id,actor,author,role,4,state,held,'2026-05-02'::timestamptz,CASE WHEN revealed THEN now() END,reply,reply_state,'private-order'
        FROM (VALUES ('buyer','primary','author','buyer','active',false,true,'Public reply','active'),
          ('seller','primary','no-author','seller','active',false,true,'Hidden reply','withdrawn'),
          ('unrevealed','primary','author','seller','active',false,false,NULL,NULL),('held','primary','author','seller','active',true,true,NULL,NULL),
          ('inactive','primary','author','seller','inactive',false,true,NULL,NULL),('away-review','away','author','buyer','active',false,true,NULL,NULL),
          ('closed-review','closed','author','buyer','active',false,true,NULL,NULL)) AS r(id,actor,author,role,state,held,revealed,reply,reply_state);
      `);
      const full = { account: "primary", listings: ["cheap", "dear"], reviews: ["seller", "buyer"], total: 2 };
      let comparisons = 0;
      const check = async (endpoint: string, reference: string, e: Parameters<typeof compare>[4]) => {
        await compare(db, binary!, endpoint, reference, e);
        comparisons++;
      };
      for (const ref of ["shop", "primary", "old-id", "old-slug"]) await check(ref, ref, full);
      await check("shop?role=seller&role=buyer", "shop", { ...full, reviews: ["buyer"], total: 1 });
      await check("shop?role=buyer", "shop", { ...full, reviews: ["seller"], total: 1 });
      await check("shop?role=other&limit=200&offset=-2", "shop", full);
      await check("shop?offset=1&limit=0", "shop", { ...full, reviews: ["buyer"] });
      await check("shop?offset=100", "shop", { ...full, reviews: [] });
      await check("away", "away", { account: "away", reviews: ["away-review"], total: 1 });
      await check("closed", "closed", { account: "closed", state: "closed" });
      await check("sleep-shop", "sleep-shop", { account: "sleep", state: "suspended" });
      await check("another", "another", { account: "shop" });
      await check("a%2Fb%20%2B", "a/b +", { account: "encoded" });
      const after = (id: string, price: string) => `1777593600000000~USD~${price}~${id}`;
      const link = (cursor: string) => "listingsAfter=" + encodeURIComponent(cursor);
      const dear = { ...full, listings: ["dear"], count: 2 };
      await check("shop?" + link(after("cheap", "2.00")), "shop", dear);
      await check("shop?listingCount=bounded&" + link(after("cheap", "2.00")), "shop", dear);
      await check("shop?" + link(after("dear", "10.00")), "shop", { ...full, listings: [], count: 2 });
      await check("shop?listingsAfter=nonsense&listingCount=other", "shop", full);
      const bulk = (from: number) =>
        Array.from({ length: 24 }, (_, index) => "bulk-" + String(from + index).padStart(4, "0"));
      const page = { account: "bulk", listings: bulk(1), next: after("bulk-0024", "1.00") };
      await check("bulk", "bulk", { ...page, count: 1001 });
      await check("bulk?listingCount=bounded", "bulk", { ...page, count: null });
      await check("bulk?" + link(page.next), "bulk", {
        account: "bulk",
        listings: bulk(25),
        count: 1001,
        next: after("bulk-0048", "1.00"),
      });
      await check("missing", "missing", {});
      await check("wrong-kind", "wrong-kind", {});
      expect(comparisons).toBe(23);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  60000,
);

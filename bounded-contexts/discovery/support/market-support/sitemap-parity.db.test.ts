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

type Request = { route: "counts" } | { route: "page"; kind: string; page: string };
type Statement = { sql: string; params: readonly unknown[] };
const binary = process.env.DISCOVERY_SITEMAP_PARITY_BINARY;
const timestamp = "2026-07-13T03:35:42.123Z";

function probe(path: string, input: unknown): unknown {
  return JSON.parse(execFileSync(path, [], { env: {}, input: JSON.stringify(input), encoding: "utf8", timeout: 5000 }));
}

async function compare(db: PgTransactionalPool, path: string, request: Request, status: number, expectedBody: unknown) {
  const observed: Statement[] = [];
  const services = createDiscoveryServices({
    connect: () => db.connect(),
    query: <Row>(sql: string, params: readonly unknown[] = []) => {
      observed.push({ sql, params });
      return db.query<Row>(sql, params);
    },
  });
  const app = new Hono().route("/api/marketplace", buildDiscoveryApi(services));
  const endpoint =
    request.route === "counts"
      ? "sitemap-entity-counts"
      : "sitemap-entities/" + encodeURIComponent(request.kind) + "/" + encodeURIComponent(request.page);
  const response = await app.request("/api/marketplace/" + endpoint);
  const body: unknown = status === 500 ? await response.text() : await response.json();
  expect(response.status, endpoint).toBe(status);
  expect(body, endpoint).toEqual(expectedBody);
  expect(observed).toHaveLength(status === 400 ? 0 : request.route === "counts" ? 5 : 1);
  const plan = probe(path, { request }) as Statement[];
  // Admit only SQL and bindings that the mounted incumbent actually sent for this request.
  expect(plan, endpoint).toStrictEqual(observed);
  const batches = [];
  let database_error = false;
  for (const stmt of plan) {
    try {
      batches.push((await db.query(stmt.sql, stmt.params)).rows);
    } catch (error) {
      if (status !== 500 || !(error instanceof Error) || !("code" in error) || error.code !== "22003") throw error;
      database_error = true;
    }
  }
  expect(database_error).toBe(status === 500);
  expect(probe(path, { request, batches, database_error })).toStrictEqual({
    status,
    body,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
  });
}

function page(paths: string[]) {
  return { items: paths.map((path) => ({ path, updated_at: timestamp })), count: paths.length };
}

it.skipIf(binary === undefined)(
  "matches both mounted sitemap reads, including zero-read refusals, on marked PostgreSQL",
  async () => {
    const raw = process.env.TEST_DATABASE_URL;
    const nonce = process.env.DISCOVERY_SITEMAP_PARITY_NONCE;
    const port = Number(
      raw?.match(/^postgresql:\/\/sitemap_parity:[0-9a-f]{64}@127\.0\.0\.1:([1-9]\d{0,4})\/sitemap_parity$/u)?.[1],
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
      throw new Error("Expected the absolute probe and a marked literal-loopback sitemap fixture.");
    }
    const pools = createMultiContextTestPools({ discovery: raw });
    const db = pools.discovery;
    try {
      const identity = await db.query(
        `SELECT current_database() = 'sitemap_parity' AND current_user = 'sitemap_parity'
        AND d.datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND current_setting('server_version_num')::int / 10000 = 18
        AND shobj_description(d.oid,'pg_database') = $1 AND NOT EXISTS
          (SELECT FROM pg_tables WHERE schemaname = 'public') AS admitted
       FROM pg_database d WHERE d.datname = current_database()`,
        ["sitemap-parity:" + nonce],
      );
      expect(identity.rows).toEqual([{ admitted: true }]);
      await db.query(realtimeOutboxSchemaSql);
      await bootstrapContextDatabase(discovery, db);
      await db.query(`
      INSERT INTO discovery_item_detail_pages (catalog_item_id,slug,status,updated_at) VALUES
        ('z','z','active','2026-07-13 05:35:42.123456+02'),('a','a','active','2026-07-13 05:35:42.123456+02'),
        ('draft','draft','draft',now()),('blank','','active',now());
      INSERT INTO discovery_categories (category_id,key,slug,name,status,item_count,updated_at) VALUES
        ('cat','cat','cat','Category','active',1,'2026-07-13 05:35:42.123456+02'),
        ('empty','empty','empty','Empty','active',0,now()),('inactive','inactive','inactive','Inactive','inactive',2,now());
      INSERT INTO discovery_market_accounts (account_id,seller_slug,status,seller_listing_availability_status,updated_at) VALUES
        ('seller','card-shop','active','available','2026-07-13 05:35:42.123456+02'),
        ('away','away','active','unavailable',now()),('closed','closed','closed','available',now()),('none','none','active','available',now());
      INSERT INTO discovery_market_listings (listing_id,listing_slug,account_id,inventory_item_id,catalog_catalog_item_id,product_id,
        price_amount,price_currency_code,listing_stream_version,quantity_cap,active_held_quantity,product_measure_snapshot,status,updated_at)
        SELECT slug,slug,actor,slug,'item',slug,'1',currency,version,1,held,measure,state,'2026-07-13 05:35:42.123456+02'::timestamptz
        FROM (VALUES ('listing','seller','USD',1,0,'{}'::jsonb,'active'),('away','away','USD',1,0,'{}','active'),
          ('closed','closed','USD',1,0,'{}','active'),('missing','missing','USD',1,0,'{}','active'),
          ('held','seller','USD',1,1,'{}','active'),('measure','seller','USD',1,0,NULL,'active'),
          ('currency','seller',NULL,1,0,'{}','active'),('version','seller','USD',0,0,'{}','active'),
          ('paused','seller','USD',1,0,'{}','paused')) AS l(slug,actor,currency,version,held,measure,state);
      INSERT INTO discovery_search_catalog_reference_records (reference_record_id,type_key,key,name,slug,status)
        VALUES ('draft','expansion','draft','Draft','draft','draft'),('blank','other','blank','Blank','','active');
    `);
      let compared = 0;
      async function check(request: Request, status: number, expected: unknown) {
        await compare(db, binary!, request, status, expected);
        compared++;
      }
      await check({ route: "page", kind: "sets", page: "1" }, 200, page([]));
      await db.query(
        "INSERT INTO discovery_search_catalog_reference_records (reference_record_id,type_key,key,name,slug,status,updated_at) VALUES ('set','expansion','set','Set','set','active','2026-07-13 05:35:42.123456+02')",
      );
      await check({ route: "counts" }, 200, { items: 2, categories: 1, sellers: 1, listings: 1, sets: 1 });
      const paths = {
        items: ["/items/a", "/items/z"],
        categories: ["/categories/cat"],
        sellers: ["/accounts/card-shop"],
        listings: ["/listings/listing"],
        sets: ["/sets/set"],
      };
      for (const [kind, result] of Object.entries(paths)) {
        await check({ route: "page", kind, page: "1" }, 200, page(result));
        await check({ route: "page", kind, page: "2" }, 200, page([]));
      }
      for (const token of ["01", "1.0", "+1", "1e0", "0x1", "0b1", "0o1", " 1 "]) {
        await check({ route: "page", kind: "items", page: token }, 200, page(paths.items));
      }
      await check({ route: "page", kind: "items", page: "1000000000000" }, 200, page([]));
      await check({ route: "page", kind: "items", page: "9007199254740992" }, 500, "Internal Server Error");
      for (const [kind, token] of [
        ["Items", "1"],
        ["unknown", "1"],
        ["sets", "0"],
        ["sets", "-1"],
        ["sets", "1.5"],
        ["sets", "2abc"],
        ["sets", "NaN"],
        ["sets", "Infinity"],
        ["sets", "1e309"],
      ] as const) {
        await check({ route: "page", kind, page: token }, 400, {
          error: { code: "invalid_request", message: "Invalid sitemap entity kind or page." },
        });
      }
      expect(compared).toBe(31);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  60000,
);

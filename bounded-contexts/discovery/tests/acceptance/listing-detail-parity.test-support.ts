import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { Hono } from "hono";
import { expect } from "vitest";
import { DISCOVERY_PUBLIC_LISTING_FIELDS } from "../../support/market-support/public-listing";

function frame(binary: string, mode: "query" | "response", value: unknown): unknown {
  return JSON.parse(
    execFileSync(binary, [mode], {
      env: {},
      input: JSON.stringify(value),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 10_000,
    }),
  );
}

async function nativeRead(binary: string, db: PgQueryable, decoded: string) {
  const plan = frame(binary, "query", decoded);
  if (
    !plan ||
    typeof plan !== "object" ||
    !("sql" in plan) ||
    typeof plan.sql !== "string" ||
    createHash("sha256").update(plan.sql).digest("hex") !==
      "17c9242242ea2cdef72b36f3fbc59db59a1832d48d8e08deeddbc27f80f81331" ||
    !("params" in plan) ||
    !Array.isArray(plan.params) ||
    plan.params.length !== 1 ||
    plan.params[0] !== decoded
  ) {
    throw new Error("Unexpected listing parity SQL or binding");
  }
  return frame(binary, "response", (await db.query(plan.sql, [decoded])).rows);
}

async function seed(db: PgQueryable) {
  await db.query(`INSERT INTO discovery_market_accounts (account_id, status, seller_listing_availability_status,
    seller_listing_available_again_on, seller_available_again_at, seller_at_capacity, badges, average_rating_as_seller,
    rating_count_as_seller, review_count_as_seller, founder_number) VALUES
    ('away', 'active', 'unavailable', '2026-06-12', '2026-06-12T05:00:00Z', false, '["trusted",7,"founder"]', 4.25, 8, 12, 3),
    ('full', 'active', 'available', NULL, NULL, true, '{}', NULL, 0, 0, NULL),
    ('inactive', 'inactive', 'available', NULL, NULL, false, '[]', NULL, 0, 0, NULL)`);
  await db.query(`INSERT INTO discovery_item_detail_pages (catalog_item_id, slug) VALUES ('item', 'sample-card')`);
  await db.query(`INSERT INTO discovery_search_items
    (catalog_item_id, slug, title, status, blueprint_id, field_filter_values) VALUES
    ('item', 'sample-card', 'Sample card', 'active', 'bpr_seed_magic_card_print',
     '[{"fieldId":"fld_seed_card_variant","valueLabel":"Foil"}]')`);
  // The slug of "away-id" collides with a real ID; both must outrank redirects.
  for (const [id, slug, account, status, supply, held, measure] of [
    ["away-id", "collision", "away", "active", 7, 5, "{}"],
    ["collision", "capacity", "full", "active", null, null, "{}"],
    ["encoded-id", "red / blue+", "full", "active", 20, 1, "{}"],
    ["gone", "gone", "full", "active", 2, 3, "{}"],
    ["draft", "draft", "full", "draft", null, null, "{}"],
    ["inactive-owner", "inactive-owner", "inactive", "active", null, null, "{}"],
    ["no-measure", "no-measure", "away", "active", null, null, null],
  ] as const) {
    await db.query(
      `INSERT INTO discovery_market_listings
      (listing_id, listing_slug, product_slug, account_id, inventory_item_id, catalog_catalog_item_id,
       product_id, price_amount, price_currency_code, listing_stream_version, product_measure_snapshot,
       status, quantity_cap, supply_total_quantity, active_held_quantity, selected_options, max_units_per_order,
       created_at, updated_at)
      VALUES ($1,$2,'product',$3,'private-inventory','item','product','10.00',NULL,0,$7::jsonb,
              $4,4,$5,$6,$8::jsonb,2,'2026-01-02T03:04:05.678Z','2026-01-02T03:04:05.678Z')`,
      [id, slug, account, status, supply, held, measure, id === "away-id" ? '[{"option":"foil"}]' : "{}"],
    );
  }
  await db.query(`INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug) VALUES
    ('listing','old-id','away-id','nonexistent'), ('listing','old-target','absent','capacity'),
    ('listing','collision','encoded-id','absent'), ('listing','away-id','encoded-id','absent'),
    ('item','wrong-kind','away-id','capacity')`);
  await db.query(`INSERT INTO discovery_google_shopping_feed_rows
    (row_id,listing_id,account_id,catalog_catalog_item_id,product_id,merchant_offer_id,external_seller_id,
     canonical_url,target_country,content_language,payload,eligibility_status,tombstone_status)
    VALUES ('fixture','away-id','away','item','product','offer','seller','/listings/collision','US','en',
            '{"name":"sample"}','eligible','live')`);
}

export async function proveListingDetail(binary: string, db: PgQueryable, app: Hono) {
  if (!isAbsolute(binary)) throw new Error("Expected absolute listing detail parity binary");
  await seed(db);
  let comparisons = 0;
  async function compare(segment: string, expected: Record<string, unknown> | null) {
    const response = await app.request(`/api/marketplace/listings/${segment}`);
    const body = (await response.json()) as Record<string, unknown>;
    expect(response.status, segment).toBe(expected ? 200 : 404);
    if (expected) {
      expect(Object.keys(body).sort(), segment).toEqual([...DISCOVERY_PUBLIC_LISTING_FIELDS].sort());
      expect(body, segment).toMatchObject(expected);
    } else {
      expect(body).toEqual({ error: { code: "not_found", message: "Listing not found." } });
    }
    expect(await nativeRead(binary, db, decodeURIComponent(segment)), segment).toEqual({
      status: response.status,
      contentType: response.headers.get("content-type"),
      body,
    });
    comparisons++;
  }
  await compare("collision", {
    listing_id: "away-id",
    seller_listing_availability_status: "unavailable",
    seller_listing_available_again_on: "2026-06-12",
    seller_available_again_at: "2026-06-12 05:00:00+00",
    seller_average_rating: "4.25",
    seller_review_count: 8,
    seller_badges: ["trusted", "founder"],
    seller_founder_number: 3,
    google_shopping_structured_data_payload: { name: "sample" },
    selected_options: [{ option: "foil" }],
    visible_quantity: 2,
    price_amount: "10.00",
    price_currency_code: null,
    listing_stream_version: 0,
    created_at: "2026-01-02T03:04:05.678Z",
    max_units_per_order: 2,
    max_units_per_day: null,
    catalog_item_slug: "sample-card",
    card_variant: "Foil",
  });
  await compare("away-id", { listing_id: "away-id" });
  await compare("old-id", { listing_id: "away-id" });
  await compare("old-target", {
    listing_id: "collision",
    seller_at_capacity: true,
    seller_badges: [],
    selected_options: [],
    seller_listing_available_again_on: null,
    visible_quantity: 4,
    google_shopping_structured_data_payload: null,
  });
  await compare("red%20%2F%20blue%2B", { listing_id: "encoded-id", visible_quantity: 4 });
  for (const segment of ["gone", "draft", "inactive-owner", "no-measure", "wrong-kind", "missing"])
    await compare(segment, null);
  for (const [eligibility, tombstone, payload] of [
    ["eligible", "deleted", '{"name":"gone"}'],
    ["excluded", "live", '{"name":"excluded"}'],
    ["eligible", "live", "{}"],
    ["eligible", "live", '["not-an-object"]'],
  ]) {
    await db.query(
      `UPDATE discovery_google_shopping_feed_rows SET eligibility_status=$1, tombstone_status=$2,
      payload=$3::jsonb WHERE row_id='fixture'`,
      [eligibility, tombstone, payload],
    );
    await compare("away-id", { google_shopping_structured_data_payload: null });
  }
  expect(comparisons).toBe(15);
}

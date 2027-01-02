import { describe, expect, it } from "vitest";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { apiContextRegistry } from "../src/context-registry";

/**
 * The migrations that run TypeScript. The native bootstrap cannot run them, and refuses each by name in a database
 * that has rows and lacks it. Staging and production have them all, so that matters only for an old backup.
 */
const existing = [
  "20261018_catalog_remove_tcgplayer_server_custody",
  "20261019_marketplace_inventory_draft_receipts_v1",
  "20261020_inventory_import_raw_source_contraction",
  "20261025_catalog_repair_ygojson_set_scope_keys",
  "20261028_inventory_offline_sale_ledger_handoff",
  "20261102_inventory_hold_consumption_handoff",
  "20261115_reported_content_response",
  "20261217_discovery_market_listing_json_objects",
  "20261217_public_presence_promo_bar_retire_unbacked_seed_claims",
  "20261219_catalog_trim_mtgjson_set_payloads",
  "20261231_payments_creation_reservations_order_set_digest",
];

describe("migrations that run TypeScript", () => {
  it("has no new one", () => {
    const all = apiContextRegistry.flatMap(
      ({ module }) => (module.schemaMigrations ?? []) as readonly BcSchemaMigration[],
    );
    const running = all.filter(({ dataStep }) => dataStep).map(({ migrationId }) => migrationId);
    expect(running.sort(), "Write a new migration's data work as SQL in its statements, without a dataStep.").toEqual(
      existing,
    );
  });
});

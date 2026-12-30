import { describe, expect, it } from "vitest";
import { fulfillmentShipmentSchemaMigrations, fulfillmentShipmentSchemaSql } from "./schema";

describe("fulfillment shipment schema", () => {
  it("keeps one-time shipment read-model reshapes out of boot schema SQL", () => {
    expect(fulfillmentShipmentSchemaSql).toContain("CREATE TABLE IF NOT EXISTS fulfillment_shipment_pages");
    expect(fulfillmentShipmentSchemaSql).toContain("CREATE TABLE IF NOT EXISTS fulfillment_shipment_line_pages");
    expect(fulfillmentShipmentSchemaSql).toContain(
      "CREATE TABLE IF NOT EXISTS fulfillment_channel_fulfillment_record_tenant_resolutions",
    );
    expect(fulfillmentShipmentSchemaSql).toContain("subject_kind text NOT NULL");
    expect(fulfillmentShipmentSchemaSql).toContain("subject_id text NOT NULL");
    expect(fulfillmentShipmentSchemaSql).not.toContain("UPDATE fulfillment_shipment_line_pages");
    expect(fulfillmentShipmentSchemaSql).not.toContain("UPDATE fulfillment_postage_label_operations");
    expect(fulfillmentShipmentSchemaSql).not.toContain("DROP CONSTRAINT IF EXISTS");
    expect(fulfillmentShipmentSchemaSql).not.toContain("fulfillment_postage_label_operations_active_kind_idx");
    expect(fulfillmentShipmentSchemaSql).not.toContain("fulfillment_shipment_pages_postage_label_idx");
  });

  it("ledgers shipment backfills and active postage-operation uniqueness", () => {
    expect(fulfillmentShipmentSchemaMigrations).toEqual([
      expect.objectContaining({
        migrationId: "20260703_fulfillment_shipment_line_packing_confirmed_quantity",
        statements: [expect.stringContaining("UPDATE fulfillment_shipment_line_pages")],
      }),
      expect.objectContaining({
        migrationId: "20260703_fulfillment_postage_label_operation_active_fence",
        statements: [
          expect.stringContaining("SET lock_timeout"),
          expect.stringContaining("DROP CONSTRAINT IF EXISTS fulfillment_postage_label_operations_status_check"),
          expect.stringContaining("UPDATE fulfillment_postage_label_operations AS operation"),
          expect.stringContaining(
            "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS fulfillment_postage_label_operations_active_kind_idx",
          ),
        ],
      }),
      expect.objectContaining({
        migrationId: "20260710_fulfillment_shipment_postage_label_provider_uniqueness",
        statements: [
          expect.stringContaining("WHERE postage_provider_label_id IS NOT NULL"),
          expect.stringContaining(
            "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS fulfillment_shipment_pages_postage_label_idx",
          ),
        ],
      }),
      expect.objectContaining({
        migrationId: "20260711_fulfillment_shipment_display_reference_unique_idx",
        statements: [
          expect.stringContaining("SET lock_timeout"),
          expect.stringContaining(
            "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS fulfillment_shipment_pages_display_reference_key",
          ),
        ],
      }),
      expect.objectContaining({
        migrationId: "20260910_fulfillment_postage_operation_subject_v1",
        statements: expect.arrayContaining([
          expect.stringContaining("SET subject_id = shipment_id"),
          expect.stringContaining("DROP COLUMN shipment_id"),
          expect.stringContaining("SET subject_kind = 'shipment'"),
          expect.stringContaining("fulfillment_channel_fulfillment_record_tenant_resolutions"),
        ]),
      }),
      expect.objectContaining({
        migrationId: "20260823_fulfillment_shipment_mutation_authority_v1",
        statements: expect.arrayContaining([
          expect.stringContaining("fulfillment_shipment_tenant_resolutions"),
          expect.stringContaining("status IN ('reserved', 'invoking', 'ambiguous'"),
          expect.stringContaining(
            "DROP INDEX CONCURRENTLY IF EXISTS fulfillment_postage_label_operations_active_kind_idx",
          ),
          expect.stringContaining("fulfillment_postage_label_operations_active_target_v2_idx"),
        ]),
      }),
      expect.objectContaining({
        migrationId: "20260910_fulfillment_postage_operation_subject_indexes_v1",
        statements: expect.arrayContaining([
          expect.stringContaining(
            "DROP INDEX CONCURRENTLY IF EXISTS fulfillment_postage_label_operations_active_target_v1_idx",
          ),
          expect.stringContaining("fulfillment_postage_label_operations_active_target_v2_idx"),
          expect.stringContaining("fulfillment_postage_provider_events_subject_idx"),
          expect.stringContaining("fulfillment_postage_label_operations_subject_tracking_idx"),
          expect.stringContaining("fulfillment_postage_label_operations_subject_provider_shipment_idx"),
        ]),
      }),
      expect.objectContaining({
        migrationId: "20260906_fulfillment_shipment_cancellation_conflicts",
        statements: [
          expect.stringContaining("CREATE UNLOGGED TABLE IF NOT EXISTS fulfillment_shipment_conflict_pages"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20261214_fulfillment_channel_pick_summary",
        statements: [
          expect.stringContaining("ADD COLUMN IF NOT EXISTS pick_summary jsonb"),
          expect.stringContaining("SET pick_summary=jsonb_build_object"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20261224_fulfillment_postage_voided_subject_index",
        statements: [
          expect.stringContaining("SET lock_timeout"),
          expect.stringContaining(
            "CREATE INDEX CONCURRENTLY IF NOT EXISTS fulfillment_postage_label_operations_voided_subject_idx",
          ),
        ],
      }),
      expect.objectContaining({
        migrationId: "20261228_fulfillment_postage_return_label_kind",
        statements: [
          expect.stringContaining("'purchase-return-label', 'void-label', 'orphan-label-void')) NOT VALID"),
          expect.stringContaining("VALIDATE CONSTRAINT fulfillment_postage_label_operations_operation_kind_check"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20261229_fulfillment_carrier_event_json",
        statements: [
          expect.stringContaining("SET lock_timeout"),
          expect.stringContaining("ADD COLUMN IF NOT EXISTS event_json jsonb NULL"),
        ],
      }),
      expect.objectContaining({
        migrationId: "20261229_fulfillment_shipment_created_order_index",
        statements: [
          expect.stringContaining("CREATE INDEX CONCURRENTLY IF NOT EXISTS fulfillment_shipment_created_order_idx"),
        ],
      }),
    ]);
  });

  it("scopes the purchased postage label uniqueness index by provider so ids never collide across providers", () => {
    const uniquenessMigration = fulfillmentShipmentSchemaMigrations.find(
      (migration) => migration.migrationId === "20260710_fulfillment_shipment_postage_label_provider_uniqueness",
    );
    const indexStatement = uniquenessMigration?.statements.find((statement) =>
      statement.includes("fulfillment_shipment_pages_postage_label_idx"),
    );

    expect(indexStatement).toContain(
      "ON fulfillment_shipment_pages (postage_provider_name, postage_provider_label_id)",
    );
    expect(indexStatement).toContain("WHERE postage_provider_label_id IS NOT NULL");
  });
});

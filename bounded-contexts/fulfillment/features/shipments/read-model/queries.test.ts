import { describe, expect, it, vi } from "vitest";
import {
  getBuyerShipment,
  getSellerShipment,
  listBuyerShipments,
  listSellerCommandCenterShipments,
  listSellerShipments,
} from "./queries";

const buyerVisibleConflictSet = [
  {
    order_id: "ord_1",
    conflict_kind: "cancellation" as const,
    origin: "order-cancelled",
    reason: "buyer-cancelled",
    shipment_status: "packing",
    detected_at: "2026-04-02T00:06:00.000Z",
  },
  {
    order_id: "ord_1",
    conflict_kind: "cancellation" as const,
    origin: "payment-fraud-warning",
    reason: null,
    shipment_status: "packing",
    detected_at: "2026-04-02T00:07:00.000Z",
  },
  {
    order_id: "ord_1",
    conflict_kind: "destination-correction" as const,
    origin: "order-address-corrected",
    reason: null,
    shipment_status: "packing",
    detected_at: "2026-04-02T00:08:00.000Z",
  },
];

/** A shipment row with a value in every column the query selects, so a new column shows up here. */
function fullRow(sql: string) {
  const columns = sql.slice(0, sql.indexOf("FROM fulfillment_shipment_pages AS page"));
  const names = [...columns.matchAll(/(?:page\.(\w+)|AS (\w+)),?\s*$/gm)].map((match) => match[2] ?? match[1] ?? "");
  return {
    ...Object.fromEntries(names.map((name) => [name, `the ${name}`])),
    shipping_plan_snapshot: {
      packagePlanVersion: "v1",
      packageCount: 1,
      packages: [{ packageId: "pkg_1", mailpieceClass: "letter" }],
      letterEligibility: { eligible: true, reasons: ["within-letter-limits"] },
      postagePolicySnapshot: { policyVersion: "operator-postage-v1", insuredValueAmount: "80.00" },
      missingProductIds: ["prd_1"],
    },
    conflicts: buyerVisibleConflictSet,
  };
}

/** A row with a value in every column a plain SELECT names. */
function selectedColumns(sql: string) {
  const columns = sql.slice(sql.indexOf("SELECT") + "SELECT".length, sql.indexOf("FROM"));
  return Object.fromEntries(columns.split(",").map((column) => [column.trim(), `the ${column.trim()}`]));
}

const buyerColumns = [
  "buyer_account_id",
  "buyer_display_name",
  "cancelled_at",
  "carrier_name",
  "conflicts",
  "created_at",
  "current_exception_notes",
  "current_exception_type",
  "delivered_at",
  "dispatched_at",
  "display_reference",
  "exception_raised_at",
  "label_attached_at",
  "label_status",
  "line_count",
  "order_id",
  "package_count",
  "package_prepared_at",
  "package_status",
  "packing_started_at",
  "returned_at",
  "seller_account_id",
  "seller_display_name",
  "shipment_id",
  "shipping_destination_snapshot",
  "shipping_method",
  "shipping_option",
  "shipping_plan_snapshot",
  "status",
  "total_quantity",
  "tracking_identifier",
  "updated_at",
];

const buyerPlan = {
  packagePlanVersion: "v1",
  packageCount: 1,
  packages: [{ packageId: "pkg_1", mailpieceClass: "letter" }],
  letterEligibility: { eligible: true, reasons: [] },
  missingProductIds: [],
};

function filled(row: object | null | undefined) {
  return Object.entries(row ?? {})
    .filter(([, value]) => value !== null)
    .map(([name]) => name)
    .sort();
}

describe("fulfillment shipment read model queries", () => {
  it("returns only what the buyer needs from the list query", async () => {
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("COUNT(*) AS count") ? { rows: [{ count: "1" }] } : { rows: [fullRow(sql)] },
      ),
    };

    const { items } = await listBuyerShipments(db as never, { buyerAccountId: "acc_buyer" });

    expect(filled(items[0])).toEqual(buyerColumns);
    expect(JSON.parse(JSON.stringify(items[0]?.shipping_plan_snapshot))).toEqual(buyerPlan);
  });

  it("returns only what the buyer needs from the detail query", async () => {
    const db = {
      query: vi.fn(async (sql: string) => ({
        rows: [
          sql.includes("FROM fulfillment_shipment_pages AS page")
            ? fullRow(sql)
            : sql.includes("FROM fulfillment_postage_provider_events")
              ? selectedColumns(sql)
              : { sql },
        ],
      })),
    };

    const detail = await getBuyerShipment(db as never, "shp_1", "acc_buyer");

    expect(detail?.address_override_audits).toEqual([]);
    expect(detail?.postage_label_operations).toEqual([]);
    // Exactly these three: no provider ids, references, costs or raw payload.
    expect(detail?.postage_provider_events).toEqual([
      { status: "the status", status_detail: "the status_detail", occurred_at: "the occurred_at" },
    ]);
    expect(detail?.lines).toHaveLength(1);
    expect(detail?.exceptions).toHaveLength(1);
    expect(filled(detail)).toEqual(
      [
        ...buyerColumns,
        "address_override_audits",
        "exceptions",
        "lines",
        "postage_label_operations",
        "postage_provider_events",
      ].sort(),
    );
    expect(JSON.parse(JSON.stringify(detail?.shipping_plan_snapshot))).toEqual(buyerPlan);
    const queries = db.query.mock.calls.map(([sql]) => sql);
    expect(queries).toHaveLength(4);
    // A refund is between the seller and the provider, so the buyer reads carrier scans only.
    expect(queries.find((sql) => sql.includes("FROM fulfillment_postage_provider_events"))).toContain(
      "event_kind = 'tracking-status'",
    );
  });

  it("reads a buyer's shipment whose stored plan is empty or missing", async () => {
    for (const plan of [{}, null]) {
      const db = {
        query: vi.fn(async (sql: string) => ({
          rows: sql.includes("FROM fulfillment_shipment_pages AS page")
            ? [{ ...fullRow(sql), shipping_plan_snapshot: plan }]
            : [],
        })),
      };

      const detail = await getBuyerShipment(db as never, "shp_1", "acc_buyer");

      expect(JSON.parse(JSON.stringify(detail?.shipping_plan_snapshot))).toEqual(
        plan && { ...plan, missingProductIds: [] },
      );
    }
  });

  it("keeps every column for the seller", async () => {
    const db = {
      query: vi.fn(async (sql: string) => ({
        rows: [sql.includes("FROM fulfillment_shipment_pages AS page") ? fullRow(sql) : { sql }],
      })),
    };

    const detail = await getSellerShipment(db as never, "shp_1", "acc_seller");

    expect(detail).toMatchObject(fullRow(String(db.query.mock.calls[0]?.[0])));
    expect(detail?.address_override_audits).toHaveLength(1);
    expect(detail?.postage_provider_events).toHaveLength(1);
  });

  it("redacts the conflict set and origin snapshot from the buyer list query", async () => {
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("COUNT(*) AS count")
          ? { rows: [{ count: "1" }] }
          : {
              rows: [
                {
                  shipment_id: "shp_1",
                  buyer_account_id: "acc_buyer",
                  shipping_origin_snapshot: { name: "Seller", line1: "1 Main St" },
                  conflicts: buyerVisibleConflictSet,
                },
              ],
            },
      ),
    };

    const result = await listBuyerShipments(db as never, { buyerAccountId: "acc_buyer" });

    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.shipment_id).toBe("shp_1");
    expect(result.items[0]?.conflicts).toEqual([]);
    expect(result.items[0]?.shipping_origin_snapshot).toBeNull();
  });

  it("keeps the conflict set, origin snapshot and postage operations from the buyer detail query", async () => {
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("FROM fulfillment_shipment_pages AS page")
          ? {
              rows: [
                {
                  shipment_id: "shp_1",
                  buyer_account_id: "acc_buyer",
                  shipping_origin_snapshot: { name: "Seller", line1: "1 Main St" },
                  conflicts: buyerVisibleConflictSet,
                },
              ],
            }
          : { rows: sql.includes("fulfillment_postage_label_operations") ? [{ operation_key: "purchase-1" }] : [] },
      ),
    };

    const detail = await getBuyerShipment(db as never, "shp_1", "acc_buyer");

    expect(detail?.shipment_id).toBe("shp_1");
    expect(detail?.conflicts).toEqual([]);
    expect(detail?.shipping_origin_snapshot).toBeNull();
    expect(detail?.lines).toEqual([]);
    expect(detail?.postage_label_operations).toEqual([]);
  });

  it("keeps the ordered conflict set on the seller list query without row fanout", async () => {
    const conflicts = [
      {
        order_id: "ord_1",
        conflict_kind: "cancellation" as const,
        origin: "order-cancelled",
        reason: "buyer-cancelled",
        shipment_status: "packing",
        detected_at: "2026-04-02T00:06:00.000Z",
      },
    ];
    const db = {
      query: vi.fn(async (sql: string) =>
        sql.includes("COUNT(*) AS count")
          ? { rows: [{ count: "1" }] }
          : { rows: [{ shipment_id: "shp_1", conflicts }] },
      ),
    };

    const result = await listSellerShipments(db as never, { sellerAccountId: "acc_seller" });

    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.conflicts).toEqual(conflicts);
    expect(vi.mocked(db.query).mock.calls[1]?.[0]).toContain("ORDER BY conflict.conflict_kind, conflict.origin");
  });

  it("reads every working or conflicted shipment of the seller, unpaged, for the command center", async () => {
    const db = { query: vi.fn(async () => ({ rows: [{ shipment_id: "shp_1", conflicts: [] }] })) };

    const rows = await listSellerCommandCenterShipments(db as never, { sellerAccountId: "acc_seller" });

    expect(rows).toEqual([{ shipment_id: "shp_1", conflicts: [] }]);
    const [sql, params] = vi.mocked(db.query).mock.calls[0] as unknown as [string, unknown[]];
    expect(params).toEqual(["acc_seller"]);
    expect(sql).toContain("WHERE page.seller_account_id = $1");
    expect(sql).toContain("page.status <> 'cancelled'");
    expect(sql).toContain("OR conflict_stats.shipment_id IS NOT NULL");
    expect(sql).not.toContain("LIMIT");
    expect(sql).toContain("AS first_item_title");
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it("loads bounded postage diagnostics without exposing raw provider payloads", async () => {
    const queries: string[] = [];
    const operationDiagnostic = {
      operation_key: "shipment:shp_1:purchase-usps-label:2026-04-02T00:10:00.000Z",
      operation_kind: "purchase-usps-label",
      provider_name: "sandbox-usps",
      provider_mode: "test",
      status: "failed",
      requested_service_level: "USPS_GROUND_ADVANTAGE",
      requested_delivery_confirmation: "signature",
      requested_label_size: null,
      requested_mailpiece_class: "parcel",
      requested_weight_ounces: "5.25",
      address_override_changed_side: null,
      address_override_reason: null,
      policy_version: "operator-postage-v1",
      parcel_required: "true",
      signature_required: "true",
      provider_shipment_id: null,
      provider_label_id: null,
      tracking_identifier: null,
      error_message: "Signature delivery confirmation is unavailable.",
      created_at: "2026-04-02T00:10:00.000Z",
      updated_at: "2026-04-02T00:10:01.000Z",
      completed_at: "2026-04-02T00:10:01.000Z",
    };
    const providerEventDiagnostic = {
      provider_event_id: "evt_tracker_1",
      provider_name: "easypost",
      provider_mode: "production",
      event_kind: "tracking-status",
      provider_object_reference: "trk_provider_1",
      tracking_identifier: "940000000000000000",
      status: "delivered",
      status_detail: "arrived_at_destination",
      processing_result: "delivered",
      occurred_at: "2026-04-02T00:20:00.000Z",
      received_at: "2026-04-02T00:20:01.000Z",
    };
    const db = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM fulfillment_shipment_pages AS page")) {
          return {
            rows: [
              {
                shipment_id: "shp_1",
                order_id: "ord_1",
                buyer_account_id: "acc_buyer",
                buyer_display_name: "Buyer",
                seller_account_id: "acc_seller",
                seller_display_name: "Seller",
                shipping_option: "standard",
                shipping_destination_snapshot: {},
                shipping_origin_snapshot: {},
                shipping_plan_snapshot: null,
                shipping_method: null,
                carrier_name: null,
                label_reference: null,
                label_document_url: null,
                tracking_identifier: null,
                postage_provider_name: null,
                postage_provider_mode: null,
                postage_provider_shipment_id: null,
                postage_provider_label_id: null,
                postage_rate_id: null,
                postage_service_level: null,
                postage_amount_cents: null,
                postage_currency: null,
                label_status: "purchase-error",
                label_error_code: "postage_provider_capability_failure",
                label_error_message: "Signature delivery confirmation is unavailable.",
                label_refund_status: null,
                label_refund_reference: null,
                status: "awaiting-label",
                package_status: "packed",
                package_count: 1,
                current_exception_type: null,
                current_exception_notes: null,
                created_at: "2026-04-02T00:00:00.000Z",
                updated_at: "2026-04-02T00:10:01.000Z",
                packing_started_at: null,
                package_prepared_at: "2026-04-02T00:05:00.000Z",
                label_attached_at: null,
                label_voided_at: null,
                cancelled_at: null,
                dispatched_at: null,
                delivered_at: null,
                returned_at: null,
                exception_raised_at: null,
                line_count: 1,
                total_quantity: 1,
                conflicts: [
                  {
                    order_id: "ord_1",
                    conflict_kind: "cancellation",
                    origin: "order-cancelled",
                    reason: "buyer-cancelled",
                    shipment_status: "awaiting-label",
                    detected_at: "2026-04-02T00:06:00.000Z",
                  },
                ],
              },
            ],
          };
        }
        if (sql.includes("FROM fulfillment_postage_label_operations")) {
          return { rows: [operationDiagnostic] };
        }
        if (sql.includes("FROM fulfillment_postage_provider_events")) {
          return { rows: [providerEventDiagnostic] };
        }
        return { rows: [] };
      }),
    };

    const detail = await getSellerShipment(db as never, "shp_1", "acc_seller");

    expect(detail?.postage_label_operations).toEqual([operationDiagnostic]);
    expect(detail?.postage_provider_events).toEqual([providerEventDiagnostic]);
    expect(detail?.conflicts).toEqual([
      expect.objectContaining({ conflict_kind: "cancellation", origin: "order-cancelled" }),
    ]);
    const shipmentSql = queries.find((sql) => sql.includes("FROM fulfillment_shipment_pages AS page")) ?? "";
    expect(shipmentSql).toContain("fulfillment_shipment_conflict_pages AS conflict");
    expect(shipmentSql).toContain("ORDER BY conflict.conflict_kind, conflict.origin");
    const operationSql = queries.find((sql) => sql.includes("FROM fulfillment_postage_label_operations")) ?? "";
    expect(operationSql).toContain("request_json #>>");
    expect(operationSql).not.toContain("sender");
    expect(operationSql).not.toContain("recipient");
    const providerEventSql = queries.find((sql) => sql.includes("FROM fulfillment_postage_provider_events")) ?? "";
    expect(providerEventSql).not.toContain("payload_json");
  });
});

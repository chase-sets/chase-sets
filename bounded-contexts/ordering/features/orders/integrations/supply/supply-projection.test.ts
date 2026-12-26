import {
  assertMeasurePublicationConsumer,
  withMeasurePublicationStaging,
} from "@chase-sets/event-core-postgres/measure-publication-test-support";
import { describe, expect, it, vi } from "vitest";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import {
  buildOrderingInventorySupplyProjectionHandlers,
  buildOrderingMarketplaceSupplyProjectionHandlers,
} from "./supply-projection";

describe("ordering inventory supply projection", () => {
  const holdClaim = {
    ...event("inventory.item.stock-authority-claimed", "inventory.item-inv_1", {
      itemId: "inv_1",
      authorityRef: "inh_1",
      operation: "hold-placement",
      quantity: 2,
    }),
    streamVersion: 4,
  };

  it.each([
    event("inventory.item.stock-authority-claimed", "inventory.item-inv_1", {
      itemId: "inv_1",
      authorityRef: "sale_1",
      operation: "stock-reduction",
      quantity: 1,
    }),
    event("inventory.item.offline-sale-recorded", "inventory.item-inv_1", { itemId: "inv_1", quantity: 1 }),
  ])("advances only the item watermark monotonically for $type", async (fact) => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const handlers = buildOrderingInventorySupplyProjectionHandlers({ query });
    await handlers[fact.type]!({ ...fact, streamVersion: 4 });

    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /^UPDATE ordering_inventory_item_inputs\s+SET last_stream_version = \$2\s+WHERE item_id = \$1\s+AND last_stream_version < \$2$/,
      ),
      ["inv_1", 4],
    );
  });

  it("ends a hold whose units shipped", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const handlers = buildOrderingInventorySupplyProjectionHandlers({ query });
    const fact = event("inventory.hold.consumed", "inventory.hold-inh_1", {
      holdId: "inh_1",
      consumedAt: "2026-05-10T00:00:00.000Z",
      consumptionReason: "Order shipped",
    });
    await handlers[fact.type]!({ ...fact, streamVersion: 2 });

    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^UPDATE ordering_inventory_hold_inputs[\s\S]+last_stream_version < \$5$/),
      ["inh_1", "consumed", "2026-05-10T00:00:00.000Z", "2026-05-09T00:00:00.000Z", 2],
    );
  });

  it("defers a hold claim until the matching placement in the target transaction", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const fallbackQuery = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const handlers = buildOrderingInventorySupplyProjectionHandlers({ query: fallbackQuery });
    const context = { db: { query } };

    await handlers[holdClaim.type]!(holdClaim, context);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/FROM ordering_inventory_hold_inputs\s+WHERE hold_id = \$1 AND item_id = \$2/),
      ["inh_1", "inv_1"],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("INSERT INTO ordering_inventory_pending_hold_claims"),
      ["inh_1", "inv_1", 4],
    );
    query.mockClear();

    await handlers["inventory.hold.placed"]!(
      event("inventory.hold.placed", "inventory.hold-inh_1", {
        holdId: "inh_1",
        accountId: "acc_1",
        itemId: "inv_1",
        quantity: 2,
      }),
      context,
    );
    expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("INSERT INTO ordering_inventory_hold_inputs"), [
      "inh_1",
      "inv_1",
      "acc_1",
      2,
      "2026-05-09T00:00:00.000Z",
      1,
    ]);
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(
        /DELETE FROM ordering_inventory_pending_hold_claims[\s\S]+WHERE hold_id = \$1 AND item_id = \$2[\s\S]+last_stream_version < claim.item_stream_version/,
      ),
      ["inh_1", "inv_1"],
    );
    expect(fallbackQuery).not.toHaveBeenCalled();
  });

  it("advances a replayed hold claim when the matching hold already exists", async () => {
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValueOnce({ rows: [{ "?column?": 1 }], rowCount: 1 });
    query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const handlers = buildOrderingInventorySupplyProjectionHandlers({ query });

    await handlers[holdClaim.type]!(holdClaim);

    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringMatching(/UPDATE ordering_inventory_item_inputs[\s\S]+last_stream_version < \$2/),
      ["inv_1", 4],
    );
  });
});

type ListingInputRow = {
  listing_id: string;
  seller_account_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: string;
  product_summary: string | null;
  product_measure_snapshot: string | null;
  graded_card: string | null;
  storage_location_name: string | null;
  ship_from_code: string | null;
  ship_from_address: string;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string | null;
  fee_locks: string;
  quantity_cap: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  seller_listing_availability_status: string;
  status: string;
  updated_at: string;
};

type AcceptedOfferInputRow = {
  offer_id: string;
  buyer_account_id: string;
  seller_account_id: string;
  listing_id: string;
  inventory_item_id: string;
  listing_version: number;
  catalog_catalog_item_id: string;
  product_id: string;
  item_title: string;
  item_subtitle: string | null;
  selected_options: string;
  product_summary: string | null;
  price_amount: string;
  price_currency_code: string | null;
  offer_stream_version: number;
  marketplace_sales_fee_percentage_bps: number;
  marketplace_sales_fee_fixed_amount: string;
  marketplace_sales_fee_cap_amount: string | null;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string;
  fee_quote_fingerprint: string;
  listing_evidence_policy_id: string | null;
  listing_evidence_policy_version: number | null;
  listing_evidence_policy_hash: string;
  listing_evidence_snapshot: string;
  quantity_requested: number;
  shipping_destination_snapshot: string;
  accepted_at: string;
  acceptance_batch_id: string | null;
  acceptance_batch_size: number | null;
  updated_at: string;
};

class ProjectionDb implements PgQueryable {
  public readonly listings = new Map<string, ListingInputRow>();
  public readonly sellerAvailability = new Map<string, string>();
  public readonly acceptedOffers = new Map<string, AcceptedOfferInputRow>();

  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    if (sql.includes("INSERT INTO ordering_market_listing_inputs")) {
      const listingId = String(values[0]);
      const existing = this.listings.get(listingId);
      this.listings.set(listingId, {
        listing_id: listingId,
        seller_account_id: String(values[1]),
        inventory_item_id: String(values[2]),
        catalog_catalog_item_id: String(values[3]),
        product_id: String(values[4]),
        item_title: values[5] === null ? null : String(values[5]),
        item_subtitle: values[6] === null ? null : String(values[6]),
        selected_options: String(values[7]),
        product_summary: values[8] === null ? null : String(values[8]),
        product_measure_snapshot: values[9] === null ? null : String(values[9]),
        graded_card: values[10] === null ? null : String(values[10]),
        storage_location_name: values[11] === null ? null : String(values[11]),
        ship_from_code: values[12] === null ? null : String(values[12]),
        ship_from_address: String(values[13]),
        price_amount: String(values[14]),
        price_currency_code: values[15] === null ? null : String(values[15]),
        listing_stream_version: Number(values[16]),
        marketplace_sales_fee_unit_amount: String(values[17]),
        seller_net_unit_amount: String(values[18]),
        shipping_allowance_percentage_bps: Number(values[19]),
        terms_schedule_id: values[20] === null ? null : String(values[20]),
        terms_agreement_id: values[21] === null ? null : String(values[21]),
        terms_resolved_at: values[22] === null ? null : String(values[22]),
        fee_locks: String(values[23]),
        quantity_cap: Number(values[24]),
        max_units_per_order: values[25] === null ? null : Number(values[25]),
        max_units_per_day: values[26] === null ? null : Number(values[26]),
        max_units_per_customer_account: values[27] === null ? null : Number(values[27]),
        seller_listing_availability_status:
          existing?.seller_listing_availability_status ?? this.sellerAvailability.get(String(values[1])) ?? "available",
        status: "draft",
        updated_at: String(values[28]),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SET status = 'active'")) {
      const row = this.listings.get(String(values[0]));
      if (row) {
        row.status = "active";
        row.updated_at = String(values[1]);
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("INSERT INTO ordering_offer_acceptance_inputs")) {
      const row: AcceptedOfferInputRow = {
        offer_id: String(values[0]),
        buyer_account_id: String(values[1]),
        seller_account_id: String(values[2]),
        listing_id: String(values[3]),
        inventory_item_id: String(values[4]),
        listing_version: Number(values[5]),
        catalog_catalog_item_id: String(values[6]),
        product_id: String(values[7]),
        item_title: String(values[8]),
        item_subtitle: values[9] === null ? null : String(values[9]),
        selected_options: String(values[10]),
        product_summary: values[11] === null ? null : String(values[11]),
        price_amount: String(values[12]),
        price_currency_code: values[13] === null ? null : String(values[13]),
        offer_stream_version: Number(values[14]),
        marketplace_sales_fee_percentage_bps: Number(values[15]),
        marketplace_sales_fee_fixed_amount: String(values[16]),
        marketplace_sales_fee_cap_amount: values[17] === null ? null : String(values[17]),
        marketplace_sales_fee_unit_amount: String(values[18]),
        seller_net_unit_amount: String(values[19]),
        shipping_allowance_percentage_bps: Number(values[20]),
        terms_schedule_id: values[21] === null ? null : String(values[21]),
        terms_agreement_id: values[22] === null ? null : String(values[22]),
        terms_resolved_at: String(values[23]),
        fee_quote_fingerprint: String(values[24]),
        listing_evidence_policy_id: values[25] === null ? null : String(values[25]),
        listing_evidence_policy_version: values[26] === null ? null : Number(values[26]),
        listing_evidence_policy_hash: String(values[27]),
        listing_evidence_snapshot: String(values[28]),
        quantity_requested: Number(values[29]),
        shipping_destination_snapshot: String(values[30]),
        accepted_at: String(values[31]),
        acceptance_batch_id: values[32] === null ? null : String(values[32]),
        acceptance_batch_size: values[33] === null ? null : Number(values[33]),
        updated_at: String(values[34]),
      };
      this.acceptedOffers.set(row.offer_id, row);
      return { rows: [{ offer_id: row.offer_id }] as Row[], rowCount: 1 };
    }

    if (sql.includes("UPDATE ordering_market_listing_inputs AS listing")) {
      const catalogItemId = String(values[0]);
      const products = JSON.parse(String(values[1])) as { productId?: unknown }[];
      let affected = 0;
      for (const row of this.listings.values()) {
        if (row.catalog_catalog_item_id !== catalogItemId) {
          continue;
        }
        const measure = products.find((product) => product?.productId === row.product_id) ?? null;
        row.product_measure_snapshot = measure ? JSON.stringify(measure) : null;
        row.updated_at = String(values[2]);
        affected += 1;
      }
      return { rows: [], rowCount: affected };
    }

    if (sql.includes("DELETE FROM event_projection_measure_publication_parts")) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected query: ${sql}`);
  }
}

function event(type: string, streamId: string, data: Record<string, unknown>): TransportEvent {
  return buildTransportEvent(type, data, {
    id: "evt_1",
    streamId,
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    timing: { occurredAt: "2026-05-09T00:00:00.000Z", recordedAt: "2026-05-09T00:00:00.000Z" },
  });
}

function createdEvent(overrides: Partial<Record<string, unknown>> = {}) {
  return event("marketplace.listing.created", "marketplace.listing-lst_1", {
    listingId: "lst_1",
    accountId: "acc_seller",
    inventoryItemId: "inv_1",
    catalogItemId: "cat_1",
    productId: "prd_1",
    itemTitle: "Charizard",
    itemSubtitle: "Base Set",
    selectedOptions: [],
    productSummary: "Charizard - Base Set",
    productMeasureSnapshot: null,
    gradedCard: null,
    storageLocationName: "Vault",
    shipFromCode: "VAULT",
    shipFromAddress: {
      name: "Vault",
      line1: "1 Main",
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      country: "US",
    },
    priceAmount: "120.00",
    priceCurrencyCode: "EUR",
    marketplaceSalesFeeUnitAmount: "6.00",
    sellerNetUnitAmount: "114.00",
    shippingAllowancePercentageBps: 500,
    termsScheduleId: "terms_standard",
    termsAgreementId: null,
    termsResolvedAt: "2026-05-09T00:00:00.000Z",
    feeLocks: [],
    quantityCap: 5,
    purchaseLimits: {
      maxUnitsPerOrder: null,
      maxUnitsPerDay: null,
      maxUnitsPerCustomerAccount: null,
    },
    ...overrides,
  });
}

function offerAcceptedEvent(overrides: Partial<Record<string, unknown>> = {}) {
  return event("marketplace.offer.accepted", "marketplace.offer-off_1", {
    offerId: "off_1",
    buyerAccountId: "acc_buyer",
    sellerAccountId: "acc_seller",
    listingId: "lst_1",
    inventoryItemId: "inv_1",
    listingVersion: 3,
    catalogItemId: "cat_1",
    productId: "prd_1",
    itemTitle: "Charizard",
    itemSubtitle: "Base Set",
    selectedOptions: [{ dimensionId: "condition", optionId: "raw" }],
    productSummary: "Charizard - Base Set",
    shippingDestinationSnapshot: {
      name: "Buyer",
      line1: "100 Market",
      line2: null,
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
      phone: null,
      email: "buyer@example.test",
    },
    priceAmount: "120.00",
    priceCurrencyCode: "USD",
    quantityRequested: 1,
    acceptedAt: "2026-05-09T00:02:00.000Z",
    marketplaceSalesFeePercentageBps: 500,
    marketplaceSalesFeeFixedAmount: "0.00",
    marketplaceSalesFeeCapAmount: "25.00",
    marketplaceSalesFeeUnitAmount: "6.00",
    sellerNetUnitAmount: "114.00",
    shippingAllowancePercentageBps: 500,
    termsScheduleId: "terms_standard",
    termsAgreementId: null,
    termsResolvedAt: "2026-05-09T00:01:00.000Z",
    feeQuoteFingerprint: "quote_1",
    listingEvidencePolicyId: "pol_1",
    listingEvidencePolicyVersion: 2,
    listingEvidencePolicyHash: "sha256:policy",
    listingEvidenceSnapshot: {
      schemaVersion: 1,
      policyHash: "sha256:policy",
      snapshotHash: "sha256:evidence",
      createdAt: "2026-05-09T00:02:00.000Z",
      evidence: [],
    },
    acceptanceBatchId: null,
    acceptanceBatchSize: null,
    ...overrides,
  });
}

describe("ordering marketplace supply projection", () => {
  it("keeps creation-time listing terms unchanged when the listing is published", async () => {
    const db = new ProjectionDb();
    const handlers = buildOrderingMarketplaceSupplyProjectionHandlers(db);

    await handlers["marketplace.listing.created"]!(createdEvent());

    expect(db.listings.get("lst_1")).toMatchObject({
      status: "draft",
      terms_schedule_id: "terms_standard",
      terms_resolved_at: "2026-05-09T00:00:00.000Z",
    });

    await handlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", "marketplace.listing-lst_1", {}),
    );

    expect(db.listings.get("lst_1")).toMatchObject({
      status: "active",
      terms_schedule_id: "terms_standard",
      terms_agreement_id: null,
      terms_resolved_at: "2026-05-09T00:00:00.000Z",
    });
  });

  it("refreshes existing listing inputs from Catalog resolved product measures", async () => {
    const db = new ProjectionDb();
    const handlers = buildOrderingMarketplaceSupplyProjectionHandlers(db);

    await handlers["marketplace.listing.created"]!(createdEvent());
    await handlers["catalog.catalog-item.product-measures-resolved"]!(
      event("catalog.catalog-item.product-measures-resolved", "catalog.product-measures-cat_1", {
        catalogItemId: "cat_1",
        products: [
          {
            catalogItemId: "cat_1",
            productId: "prd_1",
            measureVersion: "pm_raw_v1",
          },
        ],
      }),
    );

    expect(db.listings.get("lst_1")).toMatchObject({
      product_measure_snapshot: JSON.stringify({
        catalogItemId: "cat_1",
        productId: "prd_1",
        measureVersion: "pm_raw_v1",
      }),
      updated_at: "2026-05-09T00:00:00.000Z",
    });
  });

  it("stores graded-card snapshots for downstream order and return context", async () => {
    const db = new ProjectionDb();
    const handlers = buildOrderingMarketplaceSupplyProjectionHandlers(db);

    await handlers["marketplace.listing.created"]!(
      createdEvent({
        gradedCard: {
          gradingCompany: "PSA",
          grade: "10",
          certificationNumber: "81234567",
        },
      }),
    );

    expect(db.listings.get("lst_1")?.graded_card).toBe(
      JSON.stringify({
        gradingCompany: "PSA",
        grade: "10",
        certificationNumber: "81234567",
      }),
    );
  });

  it("records accepted-offer inputs and hands them to Ordering order creation", async () => {
    const db = new ProjectionDb();
    const onOfferAccepted = vi.fn(async () => undefined);
    const handlers = buildOrderingMarketplaceSupplyProjectionHandlers(db, { onOfferAccepted });

    const event = offerAcceptedEvent({ inventoryItemVersion: 2 });
    await handlers["marketplace.offer.accepted"]!(event);

    expect(db.acceptedOffers.get("off_1")).toMatchObject({
      offer_id: "off_1",
      buyer_account_id: "acc_buyer",
      seller_account_id: "acc_seller",
      listing_id: "lst_1",
      inventory_item_id: "inv_1",
      price_amount: "120.00",
      price_currency_code: "USD",
      quantity_requested: 1,
      terms_schedule_id: "terms_standard",
      listing_evidence_policy_hash: "sha256:policy",
    });
    expect(onOfferAccepted).toHaveBeenCalledWith(
      expect.objectContaining({
        offerId: "off_1",
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        listingId: "lst_1",
        inventoryItemId: "inv_1",
        inventoryItemVersion: 2,
        recordedAt: event.timing.recordedAt,
        priceAmount: "120.00",
        marketplaceSalesFeeUnitAmount: "6.00",
        sellerNetUnitAmount: "114.00",
        quantityRequested: 1,
        listingEvidenceSnapshot: expect.objectContaining({ snapshotHash: "sha256:evidence" }),
        context: expect.objectContaining({
          tenantId: "tnt_1",
          audit: expect.objectContaining({ forAccountId: "acc_1" }),
        }),
      }),
      db,
    );
  });

  it("rejects malformed Inventory Item versions instead of treating them as missing", async () => {
    const db = new ProjectionDb();
    const onOfferAccepted = vi.fn(async () => undefined);
    const handlers = buildOrderingMarketplaceSupplyProjectionHandlers(db, { onOfferAccepted });

    for (const inventoryItemVersion of [null, "2", 0, 1.5]) {
      await expect(
        handlers["marketplace.offer.accepted"]!(offerAcceptedEvent({ inventoryItemVersion })),
      ).rejects.toThrow("Inventory Item version must be a positive integer");
    }
    expect(db.acceptedOffers.size).toBe(0);
    expect(onOfferAccepted).not.toHaveBeenCalled();
  });
});

it("stages 85 Products without partial visibility, rejects mismatch without mutation, and selects from the last part", async () => {
  const db = new ProjectionDb();
  const staging = withMeasurePublicationStaging(db);
  const handlers = buildOrderingMarketplaceSupplyProjectionHandlers(staging.db);
  await handlers["marketplace.listing.created"]!(createdEvent());
  await assertMeasurePublicationConsumer({
    handlers,
    staging,
    visible: () => ({ rows: [...db.listings.values()] }),
    assertProducts: (products) =>
      expect(JSON.parse(db.listings.get("lst_1")!.product_measure_snapshot ?? "null")).toEqual(
        products.find((product) => product.productId === "prd_1") ?? null,
      ),
  });
});

import {
  assertMeasurePublicationConsumer,
  withMeasurePublicationStaging,
} from "@chase-sets/event-core-postgres/measure-publication-test-support";
import { describe, expect, it, vi } from "vitest";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import { buildMarketplaceListingProjectionHandlers } from "./projection";

type ListingPageRow = {
  listing_id: string;
  account_id: string;
  inventory_item_id: string;
  catalog_catalog_item_id: string;
  product_id: string;
  item_language_code: string | null;
  item_title: string | null;
  item_subtitle: string | null;
  selected_options: unknown;
  product_summary: string | null;
  product_measure_snapshot: unknown;
  graded_card: unknown;
  storage_location_name: string | null;
  ship_from_code: string | null;
  ship_from_address: unknown;
  price_amount: string;
  price_currency_code: string | null;
  listing_stream_version: number | null;
  marketplace_sales_fee_unit_amount: string;
  seller_net_unit_amount: string;
  shipping_allowance_percentage_bps: number;
  terms_schedule_id: string | null;
  terms_agreement_id: string | null;
  terms_resolved_at: string | null;
  fee_quote_fingerprint: string;
  fee_locks: unknown;
  quantity_cap: number;
  follows_stock: boolean;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  evidence_requirements: unknown;
  evidence: unknown;
  status: string;
  created_at: string;
  updated_at: string;
};

type SellerListingAvailabilityPageRow = {
  account_id: string;
  status: string;
  disabled_reason_category: string | null;
  available_again_on: string | null;
  available_again_at: string | null;
  disabled_at: string | null;
  enabled_at: string | null;
  away_window_starts_at: string | null;
  away_window_ends_at: string | null;
  away_window_reason_category: string | null;
  away_window_scope: string;
  updated_at: string;
};

type SellerOrderCapacityPageRow = {
  account_id: string;
  max_open_orders: number | null;
  updated_at: string;
};

class ProjectionDb implements PgQueryable {
  public readonly listings = new Map<string, ListingPageRow>();
  public readonly sellerListingAvailability = new Map<string, SellerListingAvailabilityPageRow>();
  public readonly sellerOrderCapacity = new Map<string, SellerOrderCapacityPageRow>();
  public readonly realtimePayloads: unknown[] = [];

  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    if (sql.includes("INSERT INTO marketplace_listing_pages (")) {
      const row = listingPage({
        listing_id: String(values[0]),
        account_id: String(values[1]),
        inventory_item_id: String(values[2]),
        catalog_catalog_item_id: String(values[3]),
        product_id: String(values[4]),
        item_language_code: values[5] === null ? null : String(values[5]),
        item_title: values[6] === null ? null : String(values[6]),
        item_subtitle: values[7] === null ? null : String(values[7]),
        selected_options: JSON.parse(String(values[8])),
        product_summary: values[9] === null ? null : String(values[9]),
        product_measure_snapshot: values[10] === null ? null : JSON.parse(String(values[10])),
        graded_card: values[11] === null ? null : JSON.parse(String(values[11])),
        storage_location_name: values[12] === null ? null : String(values[12]),
        ship_from_code: values[13] === null ? null : String(values[13]),
        ship_from_address: JSON.parse(String(values[14])),
        price_amount: String(values[15]),
        price_currency_code: values[16] === null ? null : String(values[16]),
        listing_stream_version: Number(values[17]),
        marketplace_sales_fee_unit_amount: String(values[18]),
        seller_net_unit_amount: String(values[19]),
        shipping_allowance_percentage_bps: Number(values[20]),
        terms_schedule_id: values[21] === null ? null : String(values[21]),
        terms_agreement_id: values[22] === null ? null : String(values[22]),
        terms_resolved_at: values[23] === null ? null : String(values[23]),
        fee_quote_fingerprint: String(values[24]),
        fee_locks: JSON.parse(String(values[25])),
        quantity_cap: Number(values[26]),
        max_units_per_order: values[27] === null ? null : Number(values[27]),
        max_units_per_day: values[28] === null ? null : Number(values[28]),
        max_units_per_customer_account: values[29] === null ? null : Number(values[29]),
        evidence_requirements: values[30] === null ? null : JSON.parse(String(values[30])),
        evidence: JSON.parse(String(values[31])),
        status: "draft",
        created_at: String(values[32]),
        updated_at: String(values[32]),
        follows_stock: values[33] === true,
      });

      const existing = this.listings.get(row.listing_id);
      if (
        existing?.listing_stream_version !== null &&
        existing?.listing_stream_version !== undefined &&
        existing.listing_stream_version >= (row.listing_stream_version ?? 0)
      ) {
        return { rows: [], rowCount: 0 };
      }
      this.listings.set(row.listing_id, row);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE marketplace_listing_pages AS listing")) {
      const catalogItemId = String(values[0]);
      const products = JSON.parse(String(values[1])) as { productId?: unknown }[];
      const updated: { listing_id: string }[] = [];

      for (const row of this.listings.values()) {
        if (row.catalog_catalog_item_id !== catalogItemId) {
          continue;
        }
        row.product_measure_snapshot = products.find((product) => product?.productId === row.product_id) ?? null;
        row.updated_at = String(values[2]);
        updated.push({ listing_id: row.listing_id });
      }

      return { rows: updated as Row[], rowCount: updated.length };
    }

    if (sql.includes("UPDATE marketplace_listing_pages") && sql.includes("SET graded_card = jsonb_set")) {
      const row = this.listings.get(String(values[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.graded_card = { ...(row.graded_card as object), certificationNumber: values[1] };
      row.updated_at = String(values[2]);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE marketplace_listing_pages") && sql.includes("SET status = 'active'")) {
      const row = this.listings.get(String(values[0]));
      if (!row) {
        return { rows: [], rowCount: 0 };
      }

      row.status = "active";
      row.updated_at = String(values[1]);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE marketplace_listing_pages") && sql.includes("SET status = 'paused'")) {
      const row = this.listings.get(String(values[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.status = "paused";
      row.updated_at = String(values[1]);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT evidence FROM marketplace_listing_pages WHERE listing_id = $1")) {
      const row = this.listings.get(String(values[0]));
      return {
        rows: (row ? [{ evidence: row.evidence }] : []) as Row[],
        rowCount: row ? 1 : 0,
      };
    }

    if (
      sql.includes("UPDATE marketplace_listing_pages") &&
      sql.includes("SET evidence = $2") &&
      sql.includes("updated_at = $3")
    ) {
      const row = this.listings.get(String(values[0]));
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.evidence = JSON.parse(String(values[1]));
      row.updated_at = String(values[2]);
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("UPDATE marketplace_listing_pages") &&
      sql.includes("SET evidence_requirements = $2") &&
      sql.includes("updated_at = $3")
    ) {
      const row = this.listings.get(String(values[0]));
      if (!row) {
        return { rows: [], rowCount: 0 };
      }
      row.evidence_requirements = JSON.parse(String(values[1]));
      row.updated_at = String(values[2]);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("SELECT * FROM marketplace_listing_pages WHERE listing_id = $1")) {
      const row = this.listings.get(String(values[0]));
      return { rows: (row ? [row] : []) as Row[], rowCount: row ? 1 : 0 };
    }

    if (sql.includes("SET price_amount = $2") && sql.includes("listing_stream_version = $4")) {
      const row = this.listings.get(String(values[0]));
      const streamVersion = Number(values[3]);
      if (!row || (row.listing_stream_version !== null && row.listing_stream_version >= streamVersion)) {
        return { rows: [], rowCount: 0 };
      }
      row.price_amount = String(values[1]);
      row.price_currency_code = values[2] === null ? null : String(values[2]);
      row.listing_stream_version = streamVersion;
      row.marketplace_sales_fee_unit_amount = String(values[4]);
      row.seller_net_unit_amount = String(values[5]);
      row.updated_at = String(values[12]);
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("INSERT INTO marketplace_seller_listing_availability_pages AS availability (") &&
      sql.includes("VALUES ($1, 'unavailable', $2, $3, $4, $5, NULL, NULL, NULL, NULL, $6)")
    ) {
      const existing = this.sellerListingAvailability.get(String(values[0]));
      const offersWindow =
        values[6] === true && (existing?.away_window_scope === "offers" || existing?.away_window_scope === "both")
          ? existing
          : undefined;
      const row: SellerListingAvailabilityPageRow = {
        account_id: String(values[0]),
        status: "unavailable",
        disabled_reason_category: values[1] === null ? null : String(values[1]),
        available_again_on: values[2] === null ? null : String(values[2]),
        available_again_at: values[3] === null ? null : String(values[3]),
        disabled_at: String(values[4]),
        enabled_at: null,
        away_window_starts_at: offersWindow?.away_window_starts_at ?? null,
        away_window_ends_at: offersWindow?.away_window_ends_at ?? null,
        away_window_reason_category: offersWindow?.away_window_reason_category ?? null,
        away_window_scope: offersWindow ? "offers" : "listings",
        updated_at: String(values[5]),
      };
      this.sellerListingAvailability.set(row.account_id, row);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO marketplace_seller_listing_availability_pages (") && sql.includes("'available'")) {
      const existing = this.sellerListingAvailability.get(String(values[0]));
      const row: SellerListingAvailabilityPageRow = {
        account_id: String(values[0]),
        status: "available",
        disabled_reason_category: null,
        available_again_on: null,
        available_again_at: null,
        disabled_at: null,
        enabled_at: String(values[1]),
        away_window_starts_at: existing?.away_window_starts_at ?? null,
        away_window_ends_at: existing?.away_window_ends_at ?? null,
        away_window_reason_category: existing?.away_window_reason_category ?? null,
        away_window_scope: existing?.away_window_scope ?? "listings",
        updated_at: String(values[2]),
      };
      this.sellerListingAvailability.set(row.account_id, row);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO marketplace_seller_order_capacity_pages (") && sql.includes("VALUES ($1, $2, $3)")) {
      const row: SellerOrderCapacityPageRow = {
        account_id: String(values[0]),
        max_open_orders: Number(values[1]),
        updated_at: String(values[2]),
      };
      this.sellerOrderCapacity.set(row.account_id, row);
      return { rows: [], rowCount: 1 };
    }

    if (
      sql.includes("INSERT INTO marketplace_seller_order_capacity_pages (") &&
      sql.includes("VALUES ($1, NULL, $2)")
    ) {
      const row: SellerOrderCapacityPageRow = {
        account_id: String(values[0]),
        max_open_orders: null,
        updated_at: String(values[1]),
      };
      this.sellerOrderCapacity.set(row.account_id, row);
      return { rows: [], rowCount: 1 };
    }

    // The Away Window scheduled/cancelled handlers issue a partial upsert
    // that only ever touches the away_window_* columns and never mentions
    // a status literal -- distinct from the disable/enable branches above.
    if (
      sql.includes("INSERT INTO marketplace_seller_listing_availability_pages (") &&
      sql.includes("away_window_starts_at") &&
      !sql.includes("'unavailable'") &&
      !sql.includes("'available'")
    ) {
      const accountId = String(values[0]);
      const existing = this.sellerListingAvailability.get(accountId);
      const isCancel = sql.includes("VALUES ($1, NULL, NULL, NULL, $2)");
      const row: SellerListingAvailabilityPageRow = {
        account_id: accountId,
        status: existing?.status ?? "available",
        disabled_reason_category: existing?.disabled_reason_category ?? null,
        available_again_on: existing?.available_again_on ?? null,
        available_again_at: existing?.available_again_at ?? null,
        disabled_at: existing?.disabled_at ?? null,
        enabled_at: existing?.enabled_at ?? null,
        away_window_starts_at: isCancel ? null : values[1] === null ? null : String(values[1]),
        away_window_ends_at: isCancel ? null : values[2] === null ? null : String(values[2]),
        away_window_reason_category: isCancel ? null : values[3] === null ? null : String(values[3]),
        away_window_scope: isCancel ? "listings" : String(values[4]),
        updated_at: String(isCancel ? values[1] : values[5]),
      };
      this.sellerListingAvailability.set(row.account_id, row);
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO realtime_projection_outbox (")) {
      this.realtimePayloads.push(JSON.parse(String(values[4])));
      return { rows: [{ outbox_id: 1 }] as Row[], rowCount: 1 };
    }

    if (
      sql.includes("SELECT pg_advisory_xact_lock") ||
      sql.includes("realtime_projection_outbox_topics") ||
      sql.includes("realtime_projection_topic_heads") ||
      sql.includes("SELECT pg_notify")
    ) {
      return { rows: [], rowCount: 0 };
    }

    if (sql.includes("DELETE FROM event_projection_measure_publication_parts")) return { rows: [], rowCount: 0 };
    throw new Error(`Unexpected query: ${sql}`);
  }
}

function listingPage(overrides: Partial<ListingPageRow> = {}): ListingPageRow {
  return {
    listing_id: "lst_1",
    account_id: "acc_seller",
    inventory_item_id: "inv_1",
    catalog_catalog_item_id: "cat_1",
    product_id: "prd_1",
    item_language_code: "en",
    item_title: "Charizard",
    item_subtitle: "Base Set",
    selected_options: [],
    product_summary: "Raw",
    product_measure_snapshot: null,
    graded_card: null,
    storage_location_name: "Vault",
    ship_from_code: "VAULT",
    ship_from_address: {
      name: "Vault",
      line1: "1 Main",
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      country: "US",
    },
    price_amount: "120.00",
    price_currency_code: "USD",
    listing_stream_version: 1,
    marketplace_sales_fee_unit_amount: "6.00",
    seller_net_unit_amount: "114.00",
    shipping_allowance_percentage_bps: 500,
    terms_schedule_id: null,
    terms_agreement_id: null,
    terms_resolved_at: null,
    fee_quote_fingerprint: "fee_1",
    fee_locks: [],
    quantity_cap: 1,
    follows_stock: false,
    max_units_per_order: null,
    max_units_per_day: null,
    max_units_per_customer_account: null,
    evidence_requirements: null,
    evidence: [],
    status: "active",
    created_at: "2026-05-09T00:00:00.000Z",
    updated_at: "2026-05-09T00:00:00.000Z",
    ...overrides,
  };
}

const productMeasureSnapshot = {
  catalogItemId: "cat_1",
  productId: "prd_1",
  selectedOptions: [],
  measureVersion: "pm_test_v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.01,
  unitWeightOunces: 0.1,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
} as const;

function listingCreatedData(overrides: Record<string, unknown> = {}) {
  return {
    listingId: "lst_1",
    accountId: "acc_seller",
    inventoryItemId: "inv_1",
    catalogItemId: "cat_1",
    productId: "prd_1",
    itemLanguageCode: "en",
    itemTitle: "Charizard",
    itemSubtitle: "Base Set",
    selectedOptions: [],
    productSummary: "Raw",
    productMeasureSnapshot,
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
    priceCurrencyCode: "USD",
    marketplaceSalesFeeUnitAmount: "6.00",
    sellerNetUnitAmount: "114.00",
    shippingAllowancePercentageBps: 500,
    termsScheduleId: "cts_default",
    termsAgreementId: null,
    termsResolvedAt: "2026-05-09T00:00:00.000Z",
    feeQuoteFingerprint: "fee_1",
    feeLocks: [],
    quantityCap: 1,
    purchaseLimits: {
      maxUnitsPerOrder: null,
      maxUnitsPerDay: null,
      maxUnitsPerCustomerAccount: null,
    },
    evidenceRequirements: {
      policyId: "pol_evidence",
      policyVersion: 1,
      policyHash: "sha256:policy",
      evaluatedAt: "2026-05-09T00:00:00.000Z",
      requirementHash: "sha256:requirements",
      matchedRuleIds: [],
      explanationCodes: [],
      requirements: {
        minimumPhotoCount: 0,
        requiredSlots: [],
        sellerTrustRequirements: [],
        buyerAcknowledgment: "none",
      },
    },
    evidence: [],
    ...overrides,
  };
}

function listingPublishedData() {
  return {};
}

function event(
  type: string,
  data: Record<string, unknown>,
  streamId = "catalog.product-measures-cat_1",
  streamVersion = 1,
): TransportEvent {
  return buildTransportEvent(type, data, {
    id: "evt_1",
    streamId,
    streamVersion,
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    timing: { occurredAt: "2026-05-09T00:01:00.000Z", recordedAt: "2026-05-09T00:01:00.000Z" },
  });
}

describe("marketplace listing projection", () => {
  it("projects the new certification number without changing the grading company or grade", async () => {
    const db = new ProjectionDb();
    const gradedCard = {
      gradingCompany: "PSA",
      grade: "10",
      certificationNumber: null,
      population: null,
      conditionDescriptors: [],
    };
    db.listings.set("lst_graded", listingPage({ listing_id: "lst_graded", graded_card: gradedCard }));
    const handlers = buildMarketplaceListingProjectionHandlers(db);
    await handlers["marketplace.listing.certification-number-set"]!(
      event(
        "marketplace.listing.certification-number-set",
        { certificationNumber: "00123456" },
        "marketplace.listing-lst_graded",
        2,
      ),
    );
    expect(db.listings.get("lst_graded")?.graded_card).toEqual({ ...gradedCard, certificationNumber: "00123456" });
  });
  it("writes explicit capacity provenance and the durable recovery condition, clearing both on publication", async () => {
    const db = new ProjectionDb();
    db.listings.set("lst_capacity", listingPage({ listing_id: "lst_capacity" }));
    const query = vi.spyOn(db, "query");
    const handlers = buildMarketplaceListingProjectionHandlers(db);
    await handlers["marketplace.listing.paused"]!(
      event(
        "marketplace.listing.paused",
        { reason: "inventory-capacity", inventoryCapacityRecoveryBlock: "evidence-incomplete" },
        "marketplace.listing-lst_capacity",
      ),
    );
    expect(query).toHaveBeenCalledWith(expect.stringContaining("pause_reason = $3"), [
      "lst_capacity",
      "2026-05-09T00:01:00.000Z",
      "inventory-capacity",
      "evidence-incomplete",
    ]);
    await handlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", {}, "marketplace.listing-lst_capacity"),
    );
    expect(query).toHaveBeenCalledWith(expect.stringContaining("inventory_capacity_recovery_block = NULL"), [
      "lst_capacity",
      "2026-05-09T00:01:00.000Z",
    ]);
  });
  const automaticRemoval = {
    reportId: "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    reportCount: 3,
    threshold: 3,
    autoUnlistedAt: "2026-05-09T00:01:00.000Z",
  };
  const listingEnforcement = {
    version: 1,
    listingEnforcementActionId: "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    accountId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    source: "automatic-report-threshold",
    sourceActionId: automaticRemoval.reportId,
    occurredAt: automaticRemoval.autoUnlistedAt,
  };

  it("legacy-modern parity", async () => {
    // Expected public row captured from immutable base 43d1c261, not the candidate handler.
    for (const data of [automaticRemoval, { ...automaticRemoval, listingEnforcement }]) {
      const db = new ProjectionDb();
      db.listings.set("lst_1", listingPage({ account_id: listingEnforcement.accountId }));
      await buildMarketplaceListingProjectionHandlers(db)["marketplace.listing.auto-unlisted"]!(
        event("marketplace.listing.auto-unlisted", data, "marketplace.listing-lst_1"),
      );
      expect(db.listings.get("lst_1")).toEqual(
        listingPage({
          account_id: listingEnforcement.accountId,
          status: "paused",
          updated_at: "2026-05-09T00:01:00.000Z",
        }),
      );
      expect(db.realtimePayloads).toHaveLength(1);
      expect(JSON.stringify(db.realtimePayloads)).not.toContain("listingEnforcement");
    }
  });

  it("operator removal matches automatic visibility", async () => {
    const db = new ProjectionDb();
    const unrelated = listingPage({ listing_id: "lst_2", account_id: "acc_other" });
    db.listings.set("lst_1", listingPage({ account_id: listingEnforcement.accountId }));
    db.listings.set("lst_2", { ...unrelated });
    const handlers = buildMarketplaceListingProjectionHandlers(db);
    expect(db.listings.get("lst_1")?.status).toBe("active");
    await handlers["marketplace.listing.operator-unlisted"]!(
      event(
        "marketplace.listing.operator-unlisted",
        {
          listingEnforcement: {
            ...listingEnforcement,
            source: "operator-unlist",
            sourceActionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV",
          },
        },
        "marketplace.listing-lst_1",
      ),
    );
    expect(db.listings.get("lst_1")).toEqual(
      listingPage({
        account_id: listingEnforcement.accountId,
        status: "paused",
        updated_at: "2026-05-09T00:01:00.000Z",
      }),
    );
    expect(db.listings.get("lst_2")).toEqual(unrelated);
    expect(db.realtimePayloads).toHaveLength(1);
    const removed = { ...db.listings.get("lst_1") };
    await handlers["marketplace.listing.price-updated"]!(
      event(
        "marketplace.listing.price-updated",
        { priceAmount: "1.00", priceCurrencyCode: "USD" },
        "marketplace.listing-lst_1",
        0,
      ),
    );
    expect(db.listings.get("lst_1")).toEqual(removed);
    // A historical removal remains a visibility fact, without introducing identity into the page.
    await handlers["marketplace.listing.auto-unlisted"]!(
      event("marketplace.listing.auto-unlisted", automaticRemoval, "marketplace.listing-lst_1"),
    );
    expect(db.listings.get("lst_2")).toEqual(unrelated);
    await expect(
      handlers["marketplace.listing.operator-unlisted"]!(
        event("marketplace.listing.operator-unlisted", {}, "marketplace.listing-absent"),
      ),
    ).rejects.toThrow("missing marketplace listing");
  });

  it("creates seller listing pages from listing created events", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.listing.created"]!(
      event("marketplace.listing.created", listingCreatedData(), "marketplace.listing-lst_1"),
    );

    expect(db.listings.get("lst_1")).toMatchObject({
      listing_id: "lst_1",
      status: "draft",
      product_measure_snapshot: productMeasureSnapshot,
      evidence_requirements: { requirementHash: "sha256:requirements" },
      evidence: [],
    });
  });

  it("records whether a Listing offers everything in stock, and keeps it when a cap change does not say", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);
    const create = (listingId: string, extra: Record<string, unknown>) =>
      handlers["marketplace.listing.created"]!(
        event(
          "marketplace.listing.created",
          listingCreatedData({ listingId, ...extra }),
          `marketplace.listing-${listingId}`,
        ),
      );
    await create("lst_all", { followsStock: true });
    await create("lst_fixed", {});
    expect(db.listings.get("lst_all")?.follows_stock).toBe(true);
    expect(db.listings.get("lst_fixed")?.follows_stock).toBe(false);

    const query = vi.spyOn(db, "query").mockResolvedValue({ rows: [], rowCount: 1 });
    for (const [followsStock, expected] of [
      [true, true],
      [false, false],
      [undefined, null],
    ]) {
      query.mockClear();
      await handlers["marketplace.listing.quantity-cap-updated"]!(
        event(
          "marketplace.listing.quantity-cap-updated",
          { quantityCap: 4, followsStock },
          "marketplace.listing-lst_all",
        ),
      );
      const [sql, values] = query.mock.calls.find(([text]) => text.includes("follows_stock = COALESCE("))!;
      expect(sql).toContain("follows_stock = COALESCE($16::boolean, follows_stock)");
      expect(values).toHaveLength(16);
      expect(values?.[15]).toBe(expected);
    }
  });

  it("keeps legacy currency missing until a newer complete pair and rejects lower-version regression", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);
    const { priceCurrencyCode: _legacyOmission, ...legacyCreated } = listingCreatedData();

    await handlers["marketplace.listing.created"]!(
      event("marketplace.listing.created", legacyCreated, "marketplace.listing-lst_1", 1),
    );
    expect(db.listings.get("lst_1")).toMatchObject({
      price_amount: "120.00",
      price_currency_code: null,
      listing_stream_version: 1,
    });

    const priceData = {
      priceAmount: "120.00",
      priceCurrencyCode: "EUR",
      marketplaceSalesFeeUnitAmount: "6.00",
      sellerNetUnitAmount: "114.00",
      shippingAllowancePercentageBps: 500,
      termsScheduleId: "cts_default",
      termsAgreementId: null,
      termsResolvedAt: "2026-05-09T00:02:00.000Z",
      feeQuoteFingerprint: "fee_2",
      feeLocks: [],
    };
    const { priceCurrencyCode: _historicalOmission, ...legacyPriceData } = priceData;
    await handlers["marketplace.listing.price-updated"]!(
      event(
        "marketplace.listing.price-updated",
        { ...legacyPriceData, priceAmount: "119.00" },
        "marketplace.listing-lst_1",
        2,
      ),
    );
    expect(db.listings.get("lst_1")).toMatchObject({
      price_amount: "119.00",
      price_currency_code: null,
      listing_stream_version: 2,
    });

    await handlers["marketplace.listing.price-updated"]!(
      event("marketplace.listing.price-updated", priceData, "marketplace.listing-lst_1", 3),
    );
    await handlers["marketplace.listing.price-updated"]!(
      event(
        "marketplace.listing.price-updated",
        { ...priceData, priceCurrencyCode: null, priceAmount: "99.00" },
        "marketplace.listing-lst_1",
        2,
      ),
    );

    expect(db.listings.get("lst_1")).toMatchObject({
      price_amount: "120.00",
      price_currency_code: "EUR",
      listing_stream_version: 3,
    });
  });

  it("publishes an amount-frozen currency change as one version-fenced source pair", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.listing.created"]!(
      event("marketplace.listing.created", listingCreatedData(), "marketplace.listing-lst_1", 4),
    );
    await handlers["marketplace.listing.price-updated"]!(
      event(
        "marketplace.listing.price-updated",
        {
          priceAmount: "120.00",
          priceCurrencyCode: "EUR",
          marketplaceSalesFeeUnitAmount: "6.00",
          sellerNetUnitAmount: "114.00",
          shippingAllowancePercentageBps: 500,
          termsScheduleId: "cts_default",
          termsAgreementId: null,
          termsResolvedAt: "2026-05-09T00:02:00.000Z",
          feeQuoteFingerprint: "fee_5",
          feeLocks: [],
        },
        "marketplace.listing-lst_1",
        5,
      ),
    );

    expect(db.listings.get("lst_1")).toMatchObject({
      listing_id: "lst_1",
      price_amount: "120.00",
      price_currency_code: "EUR",
      listing_stream_version: 5,
    });
  });

  it("refreshes the resolved evidence requirement snapshot", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);
    const revised = {
      ...listingCreatedData().evidenceRequirements,
      requirementHash: "sha256:revised",
      requirements: {
        minimumPhotoCount: 2,
        requiredSlots: [],
        sellerTrustRequirements: [],
        buyerAcknowledgment: "none",
      },
    };

    await handlers["marketplace.listing.created"]!(
      event("marketplace.listing.created", listingCreatedData(), "marketplace.listing-lst_1"),
    );
    await handlers["marketplace.listing.evidence-requirements-refreshed"]!(
      event(
        "marketplace.listing.evidence-requirements-refreshed",
        { evidenceRequirements: revised },
        "marketplace.listing-lst_1",
      ),
    );

    expect(db.listings.get("lst_1")?.evidence_requirements).toEqual(revised);
  });

  it("publishes existing seller listing pages", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.listing.created"]!(
      event("marketplace.listing.created", listingCreatedData(), "marketplace.listing-lst_1"),
    );
    await handlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", listingPublishedData(), "marketplace.listing-lst_1"),
    );

    expect(db.listings.get("lst_1")).toMatchObject({
      status: "active",
      marketplace_sales_fee_unit_amount: "6.00",
      seller_net_unit_amount: "114.00",
      fee_quote_fingerprint: "fee_1",
    });
  });

  it("fails listing lifecycle events when the seller listing row is missing", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await expect(
      handlers["marketplace.listing.published"]!(
        event("marketplace.listing.published", listingPublishedData(), "marketplace.listing-missing"),
      ),
    ).rejects.toThrow("Cannot project marketplace.listing.published for missing marketplace listing missing.");
  });

  function evidencePhoto(photoId: string, overrides: Record<string, unknown> = {}) {
    return {
      photoId,
      originalFilename: null,
      altText: null,
      slotId: null,
      viewKind: null,
      status: "active",
      sortOrder: 0,
      capturedAt: null,
      uploadedAt: "2026-05-09T00:00:00.000Z",
      assetRevision: `rev-${photoId}`,
      replacesPhotoId: null,
      assetSet: {
        kind: "listing-photo",
        sourceHash: `hash_${photoId}`,
        source: {
          role: "source",
          width: 1200,
          height: 1600,
          density: null,
          mediaType: "image/webp",
          storageKey: `k/${photoId}/s`,
          publicUrl: `u/${photoId}/s`,
          byteSize: 100,
          generatedAt: "2026-05-09T00:00:00.000Z",
        },
        variants: [],
      },
      ...overrides,
    };
  }

  it("projects listing evidence classification", async () => {
    const db = new ProjectionDb();
    db.listings.set("lst_1", listingPage({ evidence: [evidencePhoto("lpho_1")] }));
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.listing.photo-classified"]!(
      event(
        "marketplace.listing.photo-classified",
        { photoId: "lpho_1", slotId: "front", viewKind: "front", altText: "Front", capturedAt: null },
        "marketplace.listing-lst_1",
      ),
    );

    const photos = db.listings.get("lst_1")!.evidence as Array<Record<string, unknown>>;
    expect(photos[0]).toMatchObject({ slotId: "front", viewKind: "front", altText: "Front" });
  });

  it("projects listing evidence replacement, removal, and reorder", async () => {
    const db = new ProjectionDb();
    db.listings.set(
      "lst_1",
      listingPage({ evidence: [evidencePhoto("lpho_1"), evidencePhoto("lpho_2", { sortOrder: 1 })] }),
    );
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.listing.photo-replaced"]!(
      event(
        "marketplace.listing.photo-replaced",
        { replacedPhotoId: "lpho_1", photo: evidencePhoto("lpho_3", { replacesPhotoId: "lpho_1" }) },
        "marketplace.listing-lst_1",
      ),
    );
    let photos = db.listings.get("lst_1")!.evidence as Array<Record<string, unknown>>;
    expect(photos.find((photo) => photo.photoId === "lpho_1")?.status).toBe("replaced");
    expect(photos.find((photo) => photo.photoId === "lpho_3")?.status).toBe("active");

    await handlers["marketplace.listing.photo-removed"]!(
      event("marketplace.listing.photo-removed", { photoId: "lpho_2" }, "marketplace.listing-lst_1"),
    );
    photos = db.listings.get("lst_1")!.evidence as Array<Record<string, unknown>>;
    expect(photos.find((photo) => photo.photoId === "lpho_2")?.status).toBe("removed");

    await handlers["marketplace.listing.photos-reordered"]!(
      event("marketplace.listing.photos-reordered", { orderedPhotoIds: ["lpho_3"] }, "marketplace.listing-lst_1"),
    );
    photos = db.listings.get("lst_1")!.evidence as Array<Record<string, unknown>>;
    expect(photos.find((photo) => photo.photoId === "lpho_3")?.sortOrder).toBe(0);
  });

  it("refreshes existing listing product measures from Catalog resolved-measure facts", async () => {
    const db = new ProjectionDb();
    db.listings.set("lst_1", listingPage());
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["catalog.catalog-item.product-measures-resolved"]!(
      event("catalog.catalog-item.product-measures-resolved", {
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
      product_measure_snapshot: {
        catalogItemId: "cat_1",
        productId: "prd_1",
        measureVersion: "pm_raw_v1",
      },
      updated_at: "2026-05-09T00:01:00.000Z",
    });
    expect(db.realtimePayloads[0]).toMatchObject({
      kind: "projection.patch",
      context: "marketplace",
      projection: "marketplace-listing-projection",
      topics: ["account:acc_seller:listings"],
      changes: [
        expect.objectContaining({
          op: "upsert",
          entity: "marketplace.sellerListing",
          id: "lst_1",
          value: expect.objectContaining({
            listing_id: "lst_1",
            product_measure_snapshot: {
              catalogItemId: "cat_1",
              productId: "prd_1",
              measureVersion: "pm_raw_v1",
            },
          }),
        }),
      ],
    });
  });

  it("projects the authoritative resume instant onto the seller listing availability page", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-listing-availability.disabled"]!(
      event(
        "marketplace.seller-listing-availability.disabled",
        {
          accountId: "acc_seller",
          reasonCategory: "travel",
          availableAgainOn: "2026-07-20",
          availableAgainAt: "2026-07-20T05:00:00.000Z",
          disabledAt: "2026-07-13T12:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );

    expect(db.sellerListingAvailability.get("acc_seller")).toMatchObject({
      account_id: "acc_seller",
      status: "unavailable",
      disabled_reason_category: "travel",
      available_again_on: "2026-07-20",
      available_again_at: "2026-07-20T05:00:00.000Z",
    });
  });

  it("projects legacy disabled events with no availableAgainAt payload key as a null column, existing rows unaffected", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-listing-availability.disabled"]!(
      event(
        "marketplace.seller-listing-availability.disabled",
        {
          accountId: "acc_seller",
          reasonCategory: "audit",
          availableAgainOn: "2026-06-01",
          disabledAt: "2026-05-13T12:00:00.000Z",
          // No `availableAgainAt` key -- matches a pre-migration stored event.
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );

    expect(db.sellerListingAvailability.get("acc_seller")).toMatchObject({
      status: "unavailable",
      available_again_on: "2026-06-01",
      available_again_at: null,
    });
  });

  it("clears the resume instant when availability is re-enabled", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-listing-availability.disabled"]!(
      event(
        "marketplace.seller-listing-availability.disabled",
        {
          accountId: "acc_seller",
          reasonCategory: "travel",
          availableAgainOn: "2026-07-20",
          availableAgainAt: "2026-07-20T05:00:00.000Z",
          disabledAt: "2026-07-13T12:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );
    await handlers["marketplace.seller-listing-availability.enabled"]!(
      event(
        "marketplace.seller-listing-availability.enabled",
        {
          accountId: "acc_seller",
          enabledAt: "2026-07-14T00:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );

    expect(db.sellerListingAvailability.get("acc_seller")).toMatchObject({
      status: "available",
      available_again_on: null,
      available_again_at: null,
      enabled_at: "2026-07-14T00:00:00.000Z",
    });
  });

  it("projects a seller order capacity cap being set", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-order-capacity.set"]!(
      event(
        "marketplace.seller-order-capacity.set",
        { accountId: "acc_seller", maxOpenOrders: 5 },
        "marketplace.seller-order-capacity-acc_seller",
      ),
    );

    expect(db.sellerOrderCapacity.get("acc_seller")).toEqual({
      account_id: "acc_seller",
      max_open_orders: 5,
      updated_at: "2026-05-09T00:01:00.000Z",
    });
  });

  it("projects a changed seller order capacity cap by overwriting the page", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-order-capacity.set"]!(
      event(
        "marketplace.seller-order-capacity.set",
        { accountId: "acc_seller", maxOpenOrders: 5 },
        "marketplace.seller-order-capacity-acc_seller",
      ),
    );
    await handlers["marketplace.seller-order-capacity.set"]!(
      event(
        "marketplace.seller-order-capacity.set",
        { accountId: "acc_seller", maxOpenOrders: 8 },
        "marketplace.seller-order-capacity-acc_seller",
      ),
    );

    expect(db.sellerOrderCapacity.get("acc_seller")).toMatchObject({ max_open_orders: 8 });
  });

  it("projects a seller order capacity cap being cleared back to unlimited", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-order-capacity.set"]!(
      event(
        "marketplace.seller-order-capacity.set",
        { accountId: "acc_seller", maxOpenOrders: 5 },
        "marketplace.seller-order-capacity-acc_seller",
      ),
    );
    await handlers["marketplace.seller-order-capacity.cleared"]!(
      event(
        "marketplace.seller-order-capacity.cleared",
        { accountId: "acc_seller" },
        "marketplace.seller-order-capacity-acc_seller",
      ),
    );

    expect(db.sellerOrderCapacity.get("acc_seller")).toMatchObject({
      account_id: "acc_seller",
      max_open_orders: null,
    });
  });

  it("projects a scheduled away window onto the seller listing availability page", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-listing-availability.away-window-scheduled"]!(
      event(
        "marketplace.seller-listing-availability.away-window-scheduled",
        {
          accountId: "acc_seller",
          startsAt: "2026-07-20T05:00:00.000Z",
          endsAt: "2026-07-27T05:00:00.000Z",
          reasonCategory: "travel",
          scheduledAt: "2026-07-13T12:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );

    expect(db.sellerListingAvailability.get("acc_seller")).toMatchObject({
      account_id: "acc_seller",
      status: "available",
      away_window_starts_at: "2026-07-20T05:00:00.000Z",
      away_window_ends_at: "2026-07-27T05:00:00.000Z",
      away_window_reason_category: "travel",
      away_window_scope: "listings",
      updated_at: "2026-05-09T00:01:00.000Z",
    });
  });

  it("clears the pending away window when it is cancelled", async () => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-listing-availability.away-window-scheduled"]!(
      event(
        "marketplace.seller-listing-availability.away-window-scheduled",
        {
          accountId: "acc_seller",
          startsAt: "2026-07-20T05:00:00.000Z",
          endsAt: "2026-07-27T05:00:00.000Z",
          reasonCategory: "travel",
          scheduledAt: "2026-07-13T12:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );
    await handlers["marketplace.seller-listing-availability.away-window-cancelled"]!(
      event(
        "marketplace.seller-listing-availability.away-window-cancelled",
        {
          accountId: "acc_seller",
          cancelledAt: "2026-07-14T12:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );

    expect(db.sellerListingAvailability.get("acc_seller")).toMatchObject({
      status: "available",
      away_window_starts_at: null,
      away_window_ends_at: null,
      away_window_reason_category: null,
    });
  });

  it.each([
    { name: "clears the pending window when a disable consumes it", preserveOtherSide: undefined },
    { name: "keeps the Offers window when only Listings are disabled", preserveOtherSide: true },
  ])("$name", async ({ preserveOtherSide }) => {
    const db = new ProjectionDb();
    const handlers = buildMarketplaceListingProjectionHandlers(db);

    await handlers["marketplace.seller-listing-availability.away-window-scheduled"]!(
      event(
        "marketplace.seller-listing-availability.away-window-scheduled",
        {
          accountId: "acc_seller",
          startsAt: "2026-07-20T05:00:00.000Z",
          endsAt: "2026-07-27T05:00:00.000Z",
          reasonCategory: "travel",
          scope: "both",
          scheduledAt: "2026-07-13T12:00:00.000Z",
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );
    await handlers["marketplace.seller-listing-availability.disabled"]!(
      event(
        "marketplace.seller-listing-availability.disabled",
        {
          accountId: "acc_seller",
          reasonCategory: "travel",
          availableAgainOn: "2026-07-27",
          availableAgainAt: "2026-07-27T05:00:00.000Z",
          disabledAt: "2026-07-20T05:00:00.000Z",
          disabledBy: "scheduled",
          ...(preserveOtherSide ? { preserveOtherSide } : {}),
        },
        "marketplace.seller-listing-availability-acc_seller",
      ),
    );

    expect(db.sellerListingAvailability.get("acc_seller")).toMatchObject({
      status: "unavailable",
      away_window_starts_at: preserveOtherSide ? "2026-07-20T05:00:00.000Z" : null,
      away_window_ends_at: preserveOtherSide ? "2026-07-27T05:00:00.000Z" : null,
      away_window_reason_category: preserveOtherSide ? "travel" : null,
      away_window_scope: preserveOtherSide ? "offers" : "listings",
    });
  });
});

it("stages 85 Products without partial visibility, rejects mismatch without mutation, and selects from the last part", async () => {
  const db = new ProjectionDb();
  const staging = withMeasurePublicationStaging(db);
  const handlers = buildMarketplaceListingProjectionHandlers(staging.db);
  db.listings.set("lst_1", listingPage());
  await assertMeasurePublicationConsumer({
    handlers,
    staging,
    visible: () => ({ rows: [...db.listings.values()], patches: db.realtimePayloads }),
    assertProducts: (products) =>
      expect(db.listings.get("lst_1")!.product_measure_snapshot).toEqual(
        products.find((product) => product.productId === "prd_1") ?? null,
      ),
  });
});

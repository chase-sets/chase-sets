import { listingBulkTestCommand, listingTestCommand } from "../tests/listing-attempt-test-support";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import { recordedInventoryItem, type RecordedInventoryItem } from "../tests/recorded-inventory-item-test-support";
import { describe, expect, it, vi } from "vitest";
import { createId } from "@chase-sets/primitives/typed-ids";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { isPgCommitOutcomeUnknown } from "@chase-sets/event-core-postgres";
import type { AppendToStreamsIndependentResult, EventStore } from "@chase-sets/event-core/event-store";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { createMarketplaceListingRuntime, MarketplaceSalesFeeQuoteStaleError } from "./runtime";
import { LISTINGS_CREATED_FOR_ITEMS_SQL } from "../read-model/created-listings";
import { parseShipFromAddressSnapshot } from "./listing-snapshot-parsers";
import {
  evaluateListingEvidencePolicy,
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
} from "../../listing-evidence-policy/domain/policy";
import {
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  type MarketplaceListingEvent,
} from "../domain/domain";
import type { MarketplaceListingFeeLock, MarketplaceListingFeeTermsSnapshot } from "../domain/fee-lock";
import {
  openMarketplaceListingTermsSession,
  requoteMarketplaceListingFeeLock,
} from "../../../support/runtime-support/fee-quotes";
import { SalesFeeExceedsPriceError } from "../../../support/request-support/commercial-terms-fee-quote";

/** Answers the search for an item's earlier Listings from the events a test has recorded. */
function listingsCreatedForItems(events: readonly StoredEvent[], values: readonly unknown[] | undefined) {
  const items = (values![0] as string[]).map((item) => JSON.parse(item) as string);
  return {
    rows: events
      .filter((event) => event.eventType === "marketplace.listing.created")
      .map((event) => ({
        inventory_item_id: (event.payload as { inventoryItemId: string }).inventoryItemId,
        stream_id: event.streamId,
      }))
      .filter((row) => items.includes(row.inventory_item_id)),
  };
}

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, GlobalPosition>();

  return {
    loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (projectorName, checkpoint) => {
      checkpoints.set(projectorName, checkpoint);
    },
  };
}

const context = {
  tenantId: "tnt_marketplace" as never,
  audit: {
    performedByUserId: "usr_seller" as never,
    forAccountId: "acc_seller" as never,
  },
};

const shipFromAddress = {
  name: "Seller Shipping",
  company: "Chase Sets",
  line1: "1 Warehouse Way",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: "3125550100",
  email: "shipping@example.com",
} as const;

const productMeasureSnapshot = {
  catalogItemId: "cat_1",
  productId: "cat_1::",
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

const listingPhoto = {
  photoId: "lpho_1",
  originalFilename: "front.png",
  altText: null,
  sortOrder: 0,
  uploadedAt: "2026-05-21T00:00:00.000Z",
  assetSet: {
    kind: "listing-photo",
    sourceHash: "hash_1",
    source: {
      role: "source",
      width: 600,
      height: 840,
      density: null,
      mediaType: "image/webp",
      storageKey: "marketplace/listings/acc_seller/lst_high_dollar/lpho_1/source.webp",
      publicUrl: "https://assets.test/source.webp",
      byteSize: 1234,
      generatedAt: "2026-05-21T00:00:00.000Z",
    },
    variants: [
      {
        role: "catalog-detail",
        width: 480,
        height: 672,
        density: 1,
        mediaType: "image/webp",
        storageKey: "marketplace/listings/acc_seller/lst_high_dollar/lpho_1/detail.webp",
        publicUrl: "https://assets.test/detail.webp",
        byteSize: 900,
        generatedAt: "2026-05-21T00:00:00.000Z",
      },
    ],
  },
} as const;

type DraftRow = {
  intent_id: string;
  anonymous_owner_id: string;
  source_path: string;
  catalog_item_id: string;
  product_id: string;
  selected_options: readonly { dimensionId: string; optionId: string }[];
  product_summary: string | null;
  price_amount: string;
  price_currency_code: string;
  quantity_cap: number;
  max_units_per_order: number | null;
  max_units_per_day: number | null;
  max_units_per_customer_account: number | null;
  status: "active" | "claimed" | "expired";
  claimed_account_id: string | null;
  claimed_at: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
};

function createDraftIntentDb() {
  const rows: DraftRow[] = [];
  const now = () => new Date().toISOString();
  const selectedOptionsMatch = (row: DraftRow, value: unknown) =>
    JSON.stringify(row.selected_options) === String(value);
  const isActive = (row: DraftRow) => row.status === "active" && new Date(row.expires_at).getTime() > Date.now();

  const db = {
    query: vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      if (sql.includes("SET status = 'expired'")) {
        const ownerId = String(params[0] ?? "");
        for (const row of rows) {
          if (row.anonymous_owner_id === ownerId && row.status === "active" && !isActive(row)) {
            row.status = "expired";
            row.updated_at = now();
          }
        }
        return { rows: [] };
      }

      if (sql.includes("ORDER BY updated_at DESC")) {
        return {
          rows: rows
            .filter(
              (row) =>
                row.anonymous_owner_id === params[0] &&
                isActive(row) &&
                row.catalog_item_id === params[1] &&
                row.product_id === params[2] &&
                selectedOptionsMatch(row, params[3]) &&
                row.price_amount === params[4] &&
                row.price_currency_code === params[5] &&
                row.quantity_cap === params[6] &&
                row.max_units_per_order === params[7] &&
                row.max_units_per_day === params[8] &&
                row.max_units_per_customer_account === params[9],
            )
            .sort((left, right) => right.updated_at.localeCompare(left.updated_at))
            .slice(0, 1),
        };
      }

      if (sql.includes("SELECT count(*)::text AS count")) {
        return {
          rows: [
            {
              count: String(rows.filter((row) => row.anonymous_owner_id === params[0] && isActive(row)).length),
            },
          ],
        };
      }

      if (sql.includes("INSERT INTO marketplace_anonymous_listing_draft_intents")) {
        const row: DraftRow = {
          intent_id: String(params[0]),
          anonymous_owner_id: String(params[1]),
          source_path: String(params[2]),
          catalog_item_id: String(params[3]),
          product_id: String(params[4]),
          selected_options: JSON.parse(String(params[5])) as DraftRow["selected_options"],
          product_summary: params[6] === null ? null : String(params[6]),
          price_amount: String(params[7]),
          price_currency_code: String(params[8]),
          quantity_cap: Number(params[9]),
          max_units_per_order: params[10] === null ? null : Number(params[10]),
          max_units_per_day: params[11] === null ? null : Number(params[11]),
          max_units_per_customer_account: params[12] === null ? null : Number(params[12]),
          status: "active",
          claimed_account_id: null,
          claimed_at: null,
          expires_at: String(params[13]),
          created_at: now(),
          updated_at: now(),
        };
        rows.push(row);
        return { rows: [row] };
      }

      if (sql.includes("SET source_path = $2")) {
        const row = rows.find((candidate) => candidate.intent_id === params[0]);
        if (!row) {
          return { rows: [] };
        }
        row.source_path = String(params[1]);
        row.product_summary = params[2] === null ? null : String(params[2]);
        row.expires_at = String(params[3]);
        row.updated_at = now();
        return { rows: [row] };
      }

      if (sql.includes("SET status = 'claimed'")) {
        const row = rows.find(
          (candidate) => candidate.intent_id === params[0] && candidate.anonymous_owner_id === params[1],
        );
        if (!row || !isActive(row)) {
          return { rows: [] };
        }
        row.status = "claimed";
        row.claimed_account_id = String(params[2]);
        row.claimed_at = now();
        row.updated_at = now();
        return { rows: [row] };
      }

      if (sql.includes("WHERE intent_id = $1") && sql.includes("anonymous_owner_id = $2")) {
        return {
          rows: rows.filter((row) => row.intent_id === params[0] && row.anonymous_owner_id === params[1]).slice(0, 1),
        };
      }

      throw new Error(`Unexpected query in test: ${sql}`);
    }),
  };

  return { db, rows };
}

describe("marketplace listing runtime", () => {
  it.each([
    { baseUrl: "https://assets.test/photos/", allowLocal: false, expectedBase: "https://assets.test/photos" },
    {
      baseUrl: "http://localhost:6182/marketplace-listing-photos",
      allowLocal: true,
      expectedBase: "http://localhost:6182/marketplace-listing-photos",
    },
    { baseUrl: "http://localhost:8080/marketplace-listing-photos", allowLocal: false, expectedBase: null },
    { baseUrl: "https://cdn.localhost.", allowLocal: false, expectedBase: null },
    { baseUrl: "https://127.1", allowLocal: false, expectedBase: null },
    { baseUrl: "https://[::1]", allowLocal: false, expectedBase: null },
    { baseUrl: "http://assets.test", allowLocal: false, expectedBase: null },
    { baseUrl: "/photos", allowLocal: false, expectedBase: null },
  ])(
    "serves only this listing's display keys from the current photo base $baseUrl",
    async ({ baseUrl, allowLocal, expectedBase }) => {
      const listingId = "lst_high_dollar";
      const key = "marketplace/listings/lst_high_dollar/lpho_1/catalog-detail-480w-1x-abc-trim-alpha-v1-def.webp";
      const original = listingPhoto.assetSet.variants[0];
      const stale = "http://localhost:8080/marketplace-listing-photos/" + key;
      const asset = { ...original, storageKey: key, publicUrl: stale };
      const legacyKey = key.replace("/listings/", "/listings/acc_seller/");
      const legacy = { ...asset, storageKey: legacyKey, publicUrl: `https://assets.test/${legacyKey}` };
      const evidence = [
        {
          ...listingPhoto,
          assetSet: {
            ...listingPhoto.assetSet,
            variants: [
              legacy,
              asset,
              { ...asset, storageKey: undefined },
              { ...asset, storageKey: key.replace(listingId, "lst_other") },
              { ...asset, storageKey: key.replace("lpho_1", "lpho_other") },
              { ...asset, storageKey: key.replace("catalog-detail-", "../source-") },
              { ...asset, storageKey: key.replace("catalog-detail-", "source-") },
            ],
          },
        },
        { ...listingPhoto, photoId: "legacy", assetSet: { ...listingPhoto.assetSet, variants: [legacy] } },
      ];
      const services = createMarketplaceListingRuntime({
        eventStore: createInMemoryEventStore().eventStore,
        checkpointStore: createCheckpointStore(),
        db: { query: async <Row>() => ({ rows: [{ listing_id: listingId, evidence } as Row] }) },
        commercialTermsResolver: { resolveListingTerms: vi.fn() } as never,
        listingPhotoStorage: { getObject: vi.fn(), putObject: vi.fn(), publicDelivery: { baseUrl, allowLocal } },
      });
      for (const filter of [undefined, listingId]) {
        const [row] = await services.listItemListings("cat_1::", filter);
        const gallery = row?.public_gallery;
        expect(gallery).toHaveLength(expectedBase ? 1 : 0);
        if (expectedBase)
          expect(gallery?.[0]?.assets.map((item) => item.publicUrl)).toEqual([`${expectedBase}/${key}`]);
        expect(JSON.stringify(row)).not.toMatch(/acc_seller|storageKey|localhost:8080/);
      }
      expect(asset.publicUrl).toBe(stale);
    },
  );

  it.each([
    { idempotencyKey: "", requestHash: undefined, code: "invalid_attempt" },
    { idempotencyKey: "snapshot_attempt_00000001", requestHash: "0".repeat(64), code: "attempt_conflict" },
  ])("rejects $code before snapshot or owner writes", async ({ idempotencyKey, requestHash, code }) => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const query = vi.fn(async () => ({ rows: [] }));
    const resolveListingTerms = vi.fn();
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query } as never,
      commercialTermsResolver: { resolveListingTerms } as never,
    });
    const request = {
      idempotencyKey,
      requestHash,
      accountId: context.audit.forAccountId,
      inventoryItemId: "inv_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      storageLocationId: "loc_1",
      storageLocationName: "Shelf",
      shipFromCode: "CHI",
      shipFromAddress,
      totalQuantity: 3,
      acquisitionCostAmount: null,
      priceAmount: "5.00",
      priceCurrencyCode: "USD",
      quantityCap: 1,
    };
    await expect(services.createListing(request, context)).rejects.toMatchObject({ code });
    await expect(services.createListingFromInventorySnapshot(request, context)).rejects.toMatchObject({ code });
    expect(query).not.toHaveBeenCalled();
    expect(resolveListingTerms).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(0);
  });

  it("deduplicates and claims anonymous listing draft intents without creating listing events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-17T00:00:00.000Z"));
    const { eventStore } = createInMemoryEventStore();
    const { db, rows } = createDraftIntentDb();
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(),
      } as never,
    });

    try {
      const first = await services.createAnonymousListingDraftIntent({
        anonymousOwnerId: "anon_listing_draft",
        sourcePath: "/items/charizard?market=sell",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form:raw",
        selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
        productSummary: "Form: Raw",
        priceAmount: "20",
        priceCurrencyCode: "USD",
        quantityCap: 1,
      });
      const second = await services.createAnonymousListingDraftIntent({
        anonymousOwnerId: "anon_listing_draft",
        sourcePath: "/items/charizard-base-set?market=sell",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form:raw",
        selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
        productSummary: "Form: Raw",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
      });

      expect(second.intent_id).toBe(first.intent_id);
      expect(rows).toHaveLength(1);
      expect(await eventStore.readAll()).toEqual([]);

      const claimed = await services.claimAnonymousListingDraftIntent({
        anonymousOwnerId: "anon_listing_draft",
        intentId: first.intent_id,
        accountId: "acc_seller",
      });

      expect(claimed).toMatchObject({
        intent_id: first.intent_id,
        status: "claimed",
        claimed_account_id: "acc_seller",
        price_amount: "20.00",
      });
      await expect(
        services.claimAnonymousListingDraftIntent({
          anonymousOwnerId: "anon_listing_draft",
          intentId: first.intent_id,
          accountId: "acc_seller",
        }),
      ).resolves.toMatchObject({ status: "claimed" });
      await expect(
        services.claimAnonymousListingDraftIntent({
          anonymousOwnerId: "anon_listing_draft",
          intentId: first.intent_id,
          accountId: "acc_other",
        }),
      ).rejects.toThrow("Listing draft is no longer available.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes a newly created listing before projections catch up", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return {
            rows: [{ quantity_cap: "0" }],
          };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };

    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    const { result, metadata } = await runWithEventCommitMetadata(async () => {
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_seed_1" as never,
        }),
        context,
      );

      const preview = await services.previewListingTerms({
        accountId: "acc_seller",
        priceAmount: "20.00",
      });

      const result = await services.publishListing(
        listingTestCommand("listing.publish", {
          accountId: "acc_seller",
          listingId: "lst_seed_1",
          feeQuoteFingerprint: preview.fee_quote_fingerprint,
        }),
        context,
      );

      return { result, metadata: getEventCommitMetadata() };
    });

    expect(result).toEqual({
      listingId: "lst_seed_1",
      version: 3,
    });
    expect(metadata).toEqual({
      eventIds: allEvents.map((event) => event.eventId),
      maxGlobalPosition: allEvents.at(-1)?.globalPosition,
      committedEvents: allEvents,
      sources: [
        {
          sourceContextName: "marketplace",
          eventIds: allEvents.map((event) => event.eventId),
          maxGlobalPosition: allEvents.at(-1)?.globalPosition,
        },
      ],
    });
  });

  it("allows only one concurrent publish when two listing caps compete for the final inventory unit", async () => {
    const { eventStore, streams, allEvents } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 1,
              },
            ],
          };
        }
        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }
        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return listingsCreatedForItems(allEvents, values);
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    for (const listingId of ["lst_concurrent_1", "lst_concurrent_2"]) {
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: listingId as never,
        }),
        context,
      );
    }

    const results = await Promise.allSettled(
      ["lst_concurrent_1", "lst_concurrent_2"].map((listingId) =>
        services.publishListing(listingTestCommand("listing.publish", { accountId: "acc_seller", listingId }), context),
      ),
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    expect((rejected?.reason as Error).message).toBe(
      "Active listing quantity caps cannot exceed current sellable inventory.",
    );
    const published = await Promise.all(
      ["lst_concurrent_1", "lst_concurrent_2"].map(
        async (listingId) =>
          (await eventStore.readStream({ streamId: `marketplace.listing-${listingId}` })).filter(
            (event) => event.eventType === "marketplace.listing.published",
          ).length,
      ),
    );
    expect(published).toEqual(expect.arrayContaining([0, 1]));
    for (const listingId of ["lst_concurrent_1", "lst_concurrent_2"]) {
      for (const event of (await eventStore.readStream({ streamId: `marketplace.listing-${listingId}` })).filter(
        (event) => event.eventType === "marketplace.listing.published",
      )) {
        expect(event.payload).toEqual({ listingId, sellerAccountId: "acc_seller", publishedAt: expect.any(String) });
        expect(Number.isFinite(Date.parse(event.payload.publishedAt as string))).toBe(true);
      }
    }

    streams.delete("marketplace.inventory-listing-capacity-inv_1");
    await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_after_rollout" as never,
      }),
      context,
    );

    await expect(
      services.publishListing(
        listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: "lst_after_rollout" }),
        context,
      ),
    ).rejects.toMatchObject({
      code: "quantity-exceeds-stock",
      message: "Active listing quantity caps cannot exceed current sellable inventory.",
    });
  });

  it("suppresses the price-updated event when a recommendation resubmits the current price (no-op)", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return {
            rows: [{ quantity_cap: "0" }],
          };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };

    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_seed_1" as never,
      }),
      context,
    );

    // Mirrors what pricing's applyRecommendations does per row: preview the fee quote for the
    // recommended price, then submit UpdateListingPrice. When the recommendation reproduces the
    // current price (e.g. a bulk-price file with mostly unchanged rows), the domain suppresses
    // the event and the version stays unchanged — the write is free.
    const preview = await services.previewListingTerms({
      accountId: "acc_seller",
      priceAmount: "20.00",
    });

    await expect(
      services.updateListingPrice(
        listingTestCommand("listing.update-price", {
          accountId: "acc_seller",
          listingId: "lst_seed_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          feeQuoteFingerprint: preview.fee_quote_fingerprint,
        }),
        context,
      ),
    ).resolves.toEqual({
      listingId: "lst_seed_1",
      version: 1,
    });

    const streamEvents = await eventStore.readStream({ streamId: "marketplace.listing-lst_seed_1" });
    expect(streamEvents.map((event) => event.eventType)).toEqual(["marketplace.listing.created"]);

    await expect(
      services.updateListingPrice(
        listingTestCommand("listing.update-price", {
          accountId: "acc_seller",
          listingId: "lst_seed_1",
          priceAmount: "20.00",
          priceCurrencyCode: "EUR",
          feeQuoteFingerprint: preview.fee_quote_fingerprint,
        }),
        context,
      ),
    ).resolves.toEqual({ listingId: "lst_seed_1", version: 2 });
    await expect(services.loadListingState("lst_seed_1")).resolves.toMatchObject({
      priceAmount: "20.00",
      priceCurrencyCode: "EUR",
    });
  });

  it("lists fee history from listing events owned by the seller", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    const createResult = await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_history" as never,
      }),
      context,
    );
    expect(createResult.version).toBe(1);

    const preview = await services.previewListingTerms({
      accountId: "acc_seller",
      priceAmount: "20.00",
    });
    await services.publishListing(
      listingTestCommand("listing.publish", {
        accountId: "acc_seller",
        listingId: "lst_history",
        feeQuoteFingerprint: preview.fee_quote_fingerprint,
      }),
      context,
    );

    const history = await services.listSellerListingFeeHistory({
      accountId: "acc_seller",
      listingId: "lst_history",
    });

    expect(history).toMatchObject([
      {
        event_type: "marketplace.listing.created",
        stream_version: 1,
        price_amount: "20.00",
        quantity_cap: 1,
        marketplace_sales_fee_unit_amount: "1.00",
        seller_net_unit_amount: "19.00",
      },
    ]);
  });

  it("blocks publication when configured evidence coverage is incomplete", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }

        if (sql.includes("FROM marketplace_account_pages")) {
          return { rows: [{ account_id: "acc_seller", badges: [], review_count: 0, average_rating: null }] };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "15.00",
          sellerNetUnitAmount: "285.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    const created = await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "300.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_high_dollar" as never,
      }),
      context,
    );

    await expect(
      services.publishListing(
        listingTestCommand("listing.publish", {
          accountId: "acc_seller",
          listingId: "lst_high_dollar",
          feeQuoteFingerprint: created.feeQuoteFingerprint,
        }),
        context,
      ),
    ).rejects.toThrow("Listing evidence is incomplete.");
  });

  it("blocks publication when configured seller-trust requirements are incomplete", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }

        if (sql.includes("FROM marketplace_account_pages")) {
          return { rows: [{ account_id: "acc_seller", badges: [], review_count: 0, average_rating: null }] };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "15.00",
          sellerNetUnitAmount: "285.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    const created = await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "300.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_high_dollar" as never,
      }),
      context,
    );

    await services.commandHandler({
      streamId: "marketplace.listing-lst_high_dollar",
      command: {
        type: "AddListingPhotos",
        photos: [listingPhoto],
      },
      context,
      expectedVersion: created.version,
    });

    await expect(
      services.publishListing(
        listingTestCommand("listing.publish", {
          accountId: "acc_seller",
          listingId: "lst_high_dollar",
          feeQuoteFingerprint: created.feeQuoteFingerprint,
        }),
        context,
      ),
    ).rejects.toThrow("Listing evidence is incomplete.");
  });

  it("keeps existing listing fee locks when management changes future terms", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 4,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    let managedFee = {
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "19.00",
      scheduleId: "cts_launch",
      resolvedAt: "2026-04-17T00:00:00.000Z",
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: managedFee.marketplaceSalesFeeUnitAmount,
          sellerNetUnitAmount: managedFee.sellerNetUnitAmount,
          scheduleId: managedFee.scheduleId,
          agreementId: null,
          resolvedAt: managedFee.resolvedAt,
        })),
      } as never,
    });

    const original = await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_original" as never,
      }),
      context,
    );
    await services.publishListing(
      listingTestCommand("listing.publish", {
        accountId: "acc_seller",
        listingId: "lst_original",
        feeQuoteFingerprint: original.feeQuoteFingerprint,
      }),
      context,
    );

    managedFee = {
      marketplaceSalesFeeUnitAmount: "2.00",
      sellerNetUnitAmount: "18.00",
      scheduleId: "cts_after_launch",
      resolvedAt: "2026-04-18T00:00:00.000Z",
    };
    const currentQuote = await services.previewListingTerms({
      accountId: "acc_seller",
      priceAmount: "20.00",
    });
    const newListing = await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_after_change" as never,
      }),
      context,
    );

    const originalHistory = await services.listSellerListingFeeHistory({
      accountId: "acc_seller",
      listingId: "lst_original",
    });
    const newHistory = await services.listSellerListingFeeHistory({
      accountId: "acc_seller",
      listingId: "lst_after_change",
    });

    expect(currentQuote).toMatchObject({
      marketplace_sales_fee_unit_amount: "2.00",
      seller_net_unit_amount: "18.00",
      schedule_id: "cts_after_launch",
    });
    expect(newListing.feeQuoteFingerprint).toBe(currentQuote.fee_quote_fingerprint);
    expect(originalHistory).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_type: "marketplace.listing.created",
          marketplace_sales_fee_unit_amount: "1.00",
          seller_net_unit_amount: "19.00",
          terms_schedule_id: "cts_launch",
        }),
      ]),
    );
    expect(newHistory).toEqual([
      expect.objectContaining({
        event_type: "marketplace.listing.created",
        marketplace_sales_fee_unit_amount: "2.00",
        seller_net_unit_amount: "18.00",
        terms_schedule_id: "cts_after_launch",
      }),
    ]);
  });

  it("creates batch draft listings from committed inventory snapshots with fee terms", async () => {
    const { eventStore } = createInMemoryEventStore();
    const supplyByItemId = new Map<
      string,
      {
        itemId: string;
        accountId: string;
        catalogItemId: string;
        productId: string;
        selectedOptions: readonly { dimensionId: string; optionId: string }[];
        storageLocationName: string;
        shipFromCode: string;
        shipFromAddress: typeof shipFromAddress;
        totalQuantity: number;
      }
    >();
    const resolveListingTerms = vi.fn(async ({ amount, accountId }) => ({
      accountId,
      accountType: "business" as const,
      basisAmount: amount,
      marketplaceSalesFeeUnitAmount: "0.75",
      sellerNetUnitAmount: "4.25",
      scheduleId: "cts_batch",
      agreementId: null,
      resolvedAt: "2026-05-09T00:00:00.000Z",
    }));
    const db = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("INSERT INTO marketplace_supply_locations")) {
          return { rows: [{ storage_location_id: String(values[0]) }] };
        }

        if (sql.includes("INSERT INTO marketplace_supply_items")) {
          supplyByItemId.set(String(values[0]), {
            itemId: String(values[0]),
            accountId: String(values[1]),
            catalogItemId: String(values[2]),
            productId: String(values[3]),
            selectedOptions: JSON.parse(String(values[4])) as readonly {
              dimensionId: string;
              optionId: string;
            }[],
            storageLocationName: "Batch shelf",
            shipFromCode: "CHI",
            shipFromAddress: shipFromAddress,
            totalQuantity: Number(values[6]),
          });
          return { rows: [{ item_id: String(values[0]) }] };
        }

        if (sql.includes("FROM marketplace_supply_items AS item")) {
          const supply = supplyByItemId.get(String(values[0]));
          return {
            rows: supply
              ? [
                  {
                    item_id: supply.itemId,
                    account_id: supply.accountId,
                    catalog_catalog_item_id: supply.catalogItemId,
                    product_id: supply.productId,
                    item_language_code: "ja",
                    item_title: "Batch card",
                    item_subtitle: null,
                    selected_options: supply.selectedOptions,
                    product_summary: "Condition: Near Mint",
                    product_measure_snapshot: {
                      ...productMeasureSnapshot,
                      catalogItemId: supply.catalogItemId,
                      productId: supply.productId,
                      selectedOptions: supply.selectedOptions,
                    },
                    graded_card: null,
                    storage_location_name: supply.storageLocationName,
                    ship_from_code: supply.shipFromCode,
                    ship_from_address: supply.shipFromAddress,
                    available_quantity: supply.totalQuantity,
                  },
                ]
              : [],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms,
      } as never,
      inventoryItemGradedCardAuthority: rawInventoryItem,
    });

    const result = await services.createBatchDraftListingFromInventorySnapshot(
      {
        accountId: "acc_seller",
        importBatchId: "imb_1",
        importRowId: "imr_1",
        inventoryItemId: "inv_batch",
        listingIdOverride: "lst_batch" as never,
        catalogItemId: "cat_1",
        productId: "cat_1::condition:near_mint",
        selectedOptions: [{ dimensionId: "condition", optionId: "near_mint" }],
        storageLocationId: "loc_1",
        storageLocationName: "Batch shelf",
        shipFromCode: "CHI",
        shipFromAddress: shipFromAddress,
        totalQuantity: 3,
        acquisitionCostAmount: "1.00",
        priceAmount: "5.00",
        priceCurrencyCode: "USD",
        quantityCap: 2,
      },
      context,
    );
    const events = await eventStore.readStream({
      streamId: "marketplace.listing-lst_batch",
    });

    expect(result).toMatchObject({
      listingId: "lst_batch",
      version: 1,
    });
    expect(resolveListingTerms).toHaveBeenCalledWith({
      accountId: "acc_seller",
      amount: "5.00",
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventType: "marketplace.listing.created",
      payload: expect.objectContaining({
        listingId: "lst_batch",
        itemLanguageCode: "ja",
        marketplaceSalesFeeUnitAmount: "0.75",
        sellerNetUnitAmount: "4.25",
        termsScheduleId: "cts_batch",
      }),
    });
  });

  it("rejects batch draft listing caps above the committed available inventory", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) } as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(),
      } as never,
    });

    await expect(
      services.createBatchDraftListingFromInventorySnapshot(
        {
          accountId: "acc_seller",
          importBatchId: "imb_1",
          importRowId: "imr_1",
          inventoryItemId: "inv_batch",
          listingIdOverride: "lst_batch" as never,
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          storageLocationId: "loc_1",
          storageLocationName: "Batch shelf",
          shipFromCode: "CHI",
          shipFromAddress: shipFromAddress,
          totalQuantity: 1,
          acquisitionCostAmount: null,
          priceAmount: "5.00",
          priceCurrencyCode: "USD",
          quantityCap: 2,
        },
        context,
      ),
    ).rejects.toThrow("Listing quantity caps cannot exceed created available inventory.");
  });

  it("checks a snapshot listing's cap against the quantity Inventory says no hold covers", async () => {
    const { eventStore } = createInMemoryEventStore();
    const query = vi.fn(async () => ({ rows: [] }));
    const held = {
      accountId: "acc_seller",
      inventoryItemId: "inv_held",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      storageLocationId: "loc_1",
      storageLocationName: "Held shelf",
      shipFromCode: "CHI",
      shipFromAddress,
      totalQuantity: 3,
      acquisitionCostAmount: null,
      priceAmount: "5.00",
      priceCurrencyCode: "USD",
      quantityCap: 2,
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query } as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(),
      } as never,
      inventoryItemGradedCardAuthority: rawInventoryItem,
      // The request leaves the available quantity out, which would default to its total of 3.
      inventoryCurrentItemAuthority: inventoryRecording(held, { availableQuantity: 1 }),
    });

    await expect(
      services.createListingFromInventorySnapshot(listingTestCommand("listing.create", held), context),
    ).rejects.toThrow("Listing quantity caps cannot exceed available listing stock.");
    expect(query).not.toHaveBeenCalled();
  });

  it("uses the compiled Listing Evidence Policy when no policy runtime is wired", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }

        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }

        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "5.00",
          sellerNetUnitAmount: "95.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
    });

    const created = await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "100.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_default_threshold" as never,
      }),
      context,
    );

    await expect(
      services.publishListing(
        listingTestCommand("listing.publish", {
          accountId: "acc_seller",
          listingId: "lst_default_threshold",
          feeQuoteFingerprint: created.feeQuoteFingerprint,
        }),
        context,
      ),
    ).resolves.toMatchObject({ listingId: "lst_default_threshold" });
  });

  it("enforces a revised (lower) anonymous listing draft cap from the injected platform-policy runtime", async () => {
    const { db } = createDraftIntentDb();
    const resolvePolicy = vi.fn(async () => ({
      policyKey: "marketplace.listing-gate",
      value: {
        maxActiveAnonymousListingDrafts: 1,
        anonymousListingDraftTtlDays: 30,
        maxListingEvidenceUploadBytes: 10 * 1024 * 1024,
      },
      source: "policy" as const,
      documentId: "pol_listing_gate",
      effectiveFrom: "2026-04-01T00:00:00.000Z",
      effectiveUntil: null,
      resolvedAt: "2026-04-17T00:00:00.000Z",
    }));
    const { eventStore } = createInMemoryEventStore();
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(),
      } as never,
      policies: { resolvePolicy } as never,
    });

    await services.createAnonymousListingDraftIntent({
      anonymousOwnerId: "anon_capped_draft",
      sourcePath: "/items/charizard?market=sell",
      catalogItemId: "cat_charizard",
      productId: "cat_charizard::form:raw",
      selectedOptions: [],
      priceAmount: "20.00",
      priceCurrencyCode: "USD",
      quantityCap: 1,
    });

    await expect(
      services.createAnonymousListingDraftIntent({
        anonymousOwnerId: "anon_capped_draft",
        sourcePath: "/items/blastoise?market=sell",
        catalogItemId: "cat_blastoise",
        productId: "cat_blastoise::form:raw",
        selectedOptions: [],
        priceAmount: "30.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
      }),
    ).rejects.toThrow(
      "Too many saved listing drafts. Review or finish registration before saving another listing draft.",
    );
    expect(resolvePolicy).toHaveBeenCalledWith(expect.objectContaining({ policyKey: "marketplace.listing-gate" }));
  });

  describe("applyBulkListingPriceUpdates (#4326 chunked multi-listing appends)", () => {
    const syntheticFounderTerms = {
      marketplaceSalesFeePercentageBps: 0,
      marketplaceSalesFeeFixedAmount: "0.00",
      marketplaceSalesFeeCapAmount: null,
      shippingAllowancePercentageBps: 500,
      termsScheduleId: "cts_founders_zero",
      termsAgreementId: "agr_founders",
      termsResolvedAt: "2026-07-01T00:00:00.000Z",
    } as const satisfies MarketplaceListingFeeTermsSnapshot;

    const nonzeroCurrentTerms = {
      marketplaceSalesFeePercentageBps: 900,
      marketplaceSalesFeeFixedAmount: "0.50",
      marketplaceSalesFeeCapAmount: "10.00",
      shippingAllowancePercentageBps: 500,
      termsScheduleId: "cts_current_nonzero",
      termsAgreementId: null,
      termsResolvedAt: "2026-08-01T00:00:00.000Z",
    } as const satisfies MarketplaceListingFeeTermsSnapshot;

    function resolvedTerms(accountId: string, amount: string, terms: MarketplaceListingFeeTermsSnapshot) {
      const lock = requoteMarketplaceListingFeeLock(
        {
          unitCount: 1,
          terms,
          marketplaceSalesFeeUnitAmount: "0.00",
          sellerNetUnitAmount: "0.00",
          feeQuoteFingerprint: "synthetic-before-requote",
        },
        amount,
      );
      return {
        accountId,
        accountType: "business" as const,
        basisAmount: amount,
        marketplaceSalesFeeUnitAmount: lock.marketplaceSalesFeeUnitAmount,
        sellerNetUnitAmount: lock.sellerNetUnitAmount,
        marketplaceSalesFeePercentageBps: terms.marketplaceSalesFeePercentageBps,
        marketplaceSalesFeeFixedAmount: terms.marketplaceSalesFeeFixedAmount,
        marketplaceSalesFeeCapAmount: terms.marketplaceSalesFeeCapAmount,
        shippingAllowancePercentageBps: terms.shippingAllowancePercentageBps,
        scheduleId: terms.termsScheduleId,
        agreementId: terms.termsAgreementId,
        resolvedAt: terms.termsResolvedAt,
      };
    }

    function mutableBulkTermsResolver(initialTerms: MarketplaceListingFeeTermsSnapshot) {
      let currentTerms = initialTerms;
      return {
        useTerms(terms: MarketplaceListingFeeTermsSnapshot) {
          currentTerms = terms;
        },
        resolveListingTerms: vi.fn(async ({ amount, accountId }: { amount: string; accountId: string }) =>
          resolvedTerms(accountId, amount, currentTerms),
        ),
        openListingTermsSession: vi.fn(async ({ accountId }: { accountId: string }) => {
          const sessionTerms = currentTerms;
          return {
            accountId,
            accountType: "business" as const,
            scheduleId: sessionTerms.termsScheduleId,
            agreementId: sessionTerms.termsAgreementId,
            resolvedAt: sessionTerms.termsResolvedAt,
            quote: (amount: string) => resolvedTerms(accountId, amount, sessionTerms),
          };
        }),
      };
    }

    async function readPriceUpdatedPayload(eventStore: EventStore, listingId: string) {
      const events = await eventStore.readStream({ streamId: `marketplace.listing-${listingId}` });
      const event = events.filter((candidate) => candidate.eventType === "marketplace.listing.price-updated").at(-1);
      expect(event).toBeDefined();
      return event!.payload as {
        priceCurrencyCode: string;
        feeLocks: readonly MarketplaceListingFeeLock[];
        feeQuoteFingerprint: string;
        termsScheduleId: string | null;
      };
    }

    function bulkListingsDb() {
      return {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM marketplace_supply_items AS item")) {
            return {
              rows: [
                {
                  item_id: "inv_1",
                  account_id: "acc_seller",
                  catalog_catalog_item_id: "cat_1",
                  product_id: "cat_1::",
                  item_title: "Charizard",
                  item_subtitle: null,
                  selected_options: [],
                  product_summary: null,
                  product_measure_snapshot: productMeasureSnapshot,
                  storage_location_name: "North shelf",
                  ship_from_code: "CHI",
                  ship_from_address: shipFromAddress,
                  available_quantity: 10,
                },
              ],
            };
          }
          if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
            return { rows: [{ quantity_cap: "0" }] };
          }
          if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
          throw new Error(`Unexpected query in test: ${sql}`);
        }),
      };
    }

    function bulkTermsResolver() {
      return {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_bulk",
          agreementId: null,
          resolvedAt: "2026-07-09T00:00:00.000Z",
        })),
        openListingTermsSession: vi.fn(async ({ accountId }: { accountId: string }) => ({
          accountId,
          accountType: "business" as const,
          scheduleId: "cts_bulk",
          agreementId: null,
          resolvedAt: "2026-07-09T00:00:00.000Z",
          quote: (amount: string) => ({
            accountId,
            accountType: "business" as const,
            basisAmount: amount,
            marketplaceSalesFeeUnitAmount: "1.00",
            sellerNetUnitAmount: "19.00",
            scheduleId: "cts_bulk",
            agreementId: null,
            resolvedAt: "2026-07-09T00:00:00.000Z",
          }),
        })),
      };
    }

    it("creates channel-only without Terms and refuses native publication, Resume, prices, purchase limits and capacity with zero events", async () => {
      const { eventStore } = createInMemoryEventStore();
      const terms = bulkTermsResolver();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: terms as never,
      });
      const params = {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_1",
        priceAmount: "20",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        publicationScope: "channel-only" as const,
        listingIdOverride: "lst_channel" as never,
      };
      const result = await services.createListing(listingTestCommand("listing.create", params), context);
      expect(result.state).toEqual(await services.loadListingState("lst_channel"));
      expect(result.state).toMatchObject({
        status: "draft",
        publicationScope: "channel-only",
        nativeVisibility: "disabled",
        nativeFeeState: "not-enrolled",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        feeLocks: [],
      });
      const owned = { accountId: "acc_seller", listingId: "lst_channel" };
      // The seller can open it: its reference price answers what the evidence policy asks.
      expect(await services.getListingReadiness(owned)).toMatchObject({
        publicationScope: "channel-only",
        evidenceReadiness: { ready: expect.any(Boolean), requirements: expect.any(Object) },
      });
      for (const command of [
        () => services.publishListing(listingTestCommand("listing.publish", owned), context),
        () =>
          services.updateListingPrice(
            listingTestCommand("listing.update-price", { ...owned, priceAmount: "25.00", priceCurrencyCode: "USD" }),
            context,
          ),
        () =>
          services.updateListingQuantityCap(
            listingTestCommand("listing.update-quantity", { ...owned, quantityCap: 2 }),
            context,
          ),
        () =>
          services.updateListingPurchaseLimits(
            listingTestCommand("listing.update-purchase-limits", { ...owned, purchaseLimits: { maxUnitsPerOrder: 1 } }),
            context,
          ),
      ])
        await expect(command()).rejects.toThrow("channel-only");
      expect(
        await services.applyBulkListingPriceUpdates(
          listingBulkTestCommand({
            accountId: "acc_seller",
            updates: [{ listingId: "lst_channel", priceAmount: "25.00", priceCurrencyCode: "USD" }],
          }),
          context,
        ),
      ).toMatchObject([{ outcome: "error", message: expect.stringContaining("channel-only") }]);
      expect(terms.resolveListingTerms).not.toHaveBeenCalled();
      expect(terms.openListingTermsSession).not.toHaveBeenCalled();
      expect(await eventStore.readStream({ streamId: "marketplace.listing-lst_channel" })).toHaveLength(1);
      expect(await services.createListing(listingTestCommand("listing.create", params), context)).toEqual(result);
      await expect(
        services.createListing(
          listingTestCommand("listing.create", { ...params, publicationScope: "native" }),
          context,
        ),
      ).rejects.toThrow("scope cannot change");
      await services.withdrawListing(listingTestCommand("listing.withdraw", owned), context);
      expect(await services.loadListingState("lst_channel")).toMatchObject({
        status: "withdrawn",
        publicationScope: "channel-only",
      });
    });

    it("preserves a synthetic 0% founder tranche's seven stored terms while changing its price fingerprint", async () => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = mutableBulkTermsResolver(syntheticFounderTerms);
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_founder_preserved" as never,
        }),
        context,
      );
      const created = await services.loadListingState("lst_founder_preserved");
      termsResolver.useTerms(nonzeroCurrentTerms);

      await expect(
        services.applyBulkListingPriceUpdates(
          listingBulkTestCommand({
            accountId: "acc_seller",
            updates: [{ listingId: "lst_founder_preserved", priceAmount: "25.00", priceCurrencyCode: "USD" }],
          }),
          context,
        ),
      ).resolves.toEqual([{ listingId: "lst_founder_preserved", outcome: "applied", version: 2 }]);

      await expect(
        services.applyBulkListingPriceUpdates(
          listingBulkTestCommand({
            accountId: "acc_seller",
            updates: [{ listingId: "lst_founder_preserved", priceAmount: "25.00", priceCurrencyCode: "EUR" }],
          }),
          context,
        ),
      ).resolves.toEqual([{ listingId: "lst_founder_preserved", outcome: "applied", version: 3 }]);

      const payload = await readPriceUpdatedPayload(eventStore, "lst_founder_preserved");
      expect(payload.priceCurrencyCode).toBe("EUR");
      expect(payload.feeLocks[0]?.terms).toEqual(syntheticFounderTerms);
      expect(payload.feeLocks[0]?.terms).toEqual(created.feeLocks[0]?.terms);
      expect(payload.feeQuoteFingerprint).not.toBe(created.feeLocks[0]?.feeQuoteFingerprint);
    });

    it.each([
      {
        name: "recomputes nonzero percentage, fixed, and capped money from the preserved terms",
        storedTerms: {
          marketplaceSalesFeePercentageBps: 1_000,
          marketplaceSalesFeeFixedAmount: "0.50",
          marketplaceSalesFeeCapAmount: "5.00",
          shippingAllowancePercentageBps: 425,
          termsScheduleId: "cts_capped",
          termsAgreementId: "agr_capped",
          termsResolvedAt: "2026-07-02T00:00:00.000Z",
        } satisfies MarketplaceListingFeeTermsSnapshot,
      },
    ])("$name", async ({ storedTerms }) => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = mutableBulkTermsResolver(storedTerms);
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_nonzero_requote" as never,
        }),
        context,
      );
      const created = await services.loadListingState("lst_nonzero_requote");
      const expected = requoteMarketplaceListingFeeLock(created.feeLocks[0]!, "40.00");
      termsResolver.useTerms(nonzeroCurrentTerms);

      await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [{ listingId: "lst_nonzero_requote", priceAmount: "40.00", priceCurrencyCode: "USD" }],
        }),
        context,
      );

      const lock = (await readPriceUpdatedPayload(eventStore, "lst_nonzero_requote")).feeLocks[0]!;
      expect(lock.terms).toMatchObject({
        marketplaceSalesFeePercentageBps: storedTerms.marketplaceSalesFeePercentageBps,
        marketplaceSalesFeeFixedAmount: storedTerms.marketplaceSalesFeeFixedAmount,
        marketplaceSalesFeeCapAmount: storedTerms.marketplaceSalesFeeCapAmount,
      });
      expect(lock.marketplaceSalesFeeUnitAmount).toBe(expected.marketplaceSalesFeeUnitAmount);
      expect(lock.sellerNetUnitAmount).toBe(expected.sellerNetUnitAmount);
      expect(lock.marketplaceSalesFeeUnitAmount).not.toBe(created.feeLocks[0]?.marketplaceSalesFeeUnitAmount);
      expect(lock.sellerNetUnitAmount).not.toBe(created.feeLocks[0]?.sellerNetUnitAmount);
    });

    it("preserves every tranche's stored terms, unit count, and order independently", async () => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = mutableBulkTermsResolver(syntheticFounderTerms);
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_multi_tranche" as never,
        }),
        context,
      );
      const restockTerms = {
        ...nonzeroCurrentTerms,
        termsScheduleId: "cts_restock",
        termsAgreementId: "agr_restock",
        termsResolvedAt: "2026-08-02T00:00:00.000Z",
      } satisfies MarketplaceListingFeeTermsSnapshot;
      termsResolver.useTerms(restockTerms);
      const restockQuote = await services.previewListingTerms({ accountId: "acc_seller", priceAmount: "20.00" });
      await services.updateListingQuantityCap(
        listingTestCommand("listing.update-quantity", {
          accountId: "acc_seller",
          listingId: "lst_multi_tranche",
          quantityCap: 3,
          feeQuoteFingerprint: restockQuote.fee_quote_fingerprint,
        }),
        context,
      );
      const before = await services.loadListingState("lst_multi_tranche");
      termsResolver.useTerms({
        ...nonzeroCurrentTerms,
        termsScheduleId: "cts_after_restock",
        termsResolvedAt: "2026-08-03T00:00:00.000Z",
      });

      await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [{ listingId: "lst_multi_tranche", priceAmount: "30.00", priceCurrencyCode: "USD" }],
        }),
        context,
      );

      const locks = (await readPriceUpdatedPayload(eventStore, "lst_multi_tranche")).feeLocks;
      expect(locks.map(({ unitCount, terms }) => ({ unitCount, terms }))).toEqual(
        before.feeLocks.map(({ unitCount, terms }) => ({ unitCount, terms })),
      );
      expect(locks.map((lock) => lock.unitCount)).toEqual([1, 2]);
      expect(locks.map((lock) => lock.terms.termsScheduleId)).toEqual(["cts_founders_zero", "cts_restock"]);
    });

    it("previews for a listing what saving the price gives its units, beside today's terms", async () => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = mutableBulkTermsResolver(syntheticFounderTerms);
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });
      const listingId = "lst_previewed";
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: listingId as never,
        }),
        context,
      );
      const addUnits = async (quantityCap: number, termsScheduleId: string) => {
        termsResolver.useTerms({ ...nonzeroCurrentTerms, termsScheduleId });
        const quote = await services.previewListingTerms({ accountId: "acc_seller", priceAmount: "20.00" });
        await services.updateListingQuantityCap(
          listingTestCommand("listing.update-quantity", {
            accountId: "acc_seller",
            listingId,
            quantityCap,
            feeQuoteFingerprint: quote.fee_quote_fingerprint,
          }),
          context,
        );
      };
      await addUnits(3, "cts_restock");
      // The same fee under another schedule is the same amount to the seller.
      await addUnits(4, "cts_second_restock");
      termsResolver.useTerms({ ...nonzeroCurrentTerms, marketplaceSalesFeePercentageBps: 299 });

      const today = await services.previewListingTerms({ accountId: "acc_seller", priceAmount: "30.00" });
      expect(today).not.toHaveProperty("listing_units");
      const before = await eventStore.readAll();
      const preview = await services.previewListingPrice({ accountId: "acc_seller", priceAmount: "30.00", listingId });
      expect(await eventStore.readAll()).toEqual(before);
      const { listing_units, ...rest } = preview;
      expect({ ...rest, resolved_at: today.resolved_at }).toEqual(today);

      await services.updateListingPrice(
        listingTestCommand("listing.update-price", {
          accountId: "acc_seller",
          listingId,
          priceAmount: "30.00",
          priceCurrencyCode: "USD",
        }),
        context,
      );
      const [first, second, third] = (await services.loadListingState(listingId)).feeLocks;
      expect(third?.marketplaceSalesFeeUnitAmount).toBe(second?.marketplaceSalesFeeUnitAmount);
      expect(second?.marketplaceSalesFeeUnitAmount).not.toBe(today.marketplace_sales_fee_unit_amount);
      expect(listing_units).toEqual([
        {
          unit_count: 1,
          marketplace_sales_fee_unit_amount: first?.marketplaceSalesFeeUnitAmount,
          seller_net_unit_amount: first?.sellerNetUnitAmount,
        },
        {
          unit_count: 3,
          marketplace_sales_fee_unit_amount: second?.marketplaceSalesFeeUnitAmount,
          seller_net_unit_amount: second?.sellerNetUnitAmount,
        },
      ]);
    });

    it("checks a price for a listing by the fee terms saving it uses, whatever today's fee is", async () => {
      const { eventStore } = createInMemoryEventStore();
      const withFee = { ...syntheticFounderTerms, marketplaceSalesFeeFixedAmount: "0.30" };
      const termsResolver = mutableBulkTermsResolver(syntheticFounderTerms);
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });
      const create = (listingIdOverride: string) =>
        services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_1",
            priceAmount: "20.00",
            priceCurrencyCode: "USD",
            quantityCap: 1,
            listingIdOverride: listingIdOverride as never,
          }),
          context,
        );
      const check = (listingId: string) =>
        services.previewListingPrice({ accountId: "acc_seller", listingId, priceAmount: "0.10" });
      const save = (listingId: string) =>
        services.updateListingPrice(
          listingTestCommand("listing.update-price", {
            accountId: "acc_seller",
            listingId,
            priceAmount: "0.10",
            priceCurrencyCode: "USD",
          }),
          context,
        );
      const sellOut = async (listingId: string) => {
        const { feeLocks } = await services.loadListingState(listingId);
        await eventStore.appendToStream({
          streamId: `marketplace.listing-${listingId}`,
          expectedVersion: 1,
          context,
          events: [
            {
              eventType: "marketplace.listing.paused",
              payload: {
                reason: "quantity-sold",
                quantityUse: { orderId: "ord_1", change: "sold", units: 1, feeLocks: [...feeLocks] },
              },
            },
          ],
        });
      };

      // Free when it was listed, and today's fee is above the price: the price can still be saved.
      await create("lst_free");
      await create("lst_free_sold");
      await sellOut("lst_free_sold");
      termsResolver.useTerms(withFee);
      await create("lst_fee");
      await create("lst_fee_sold");
      await sellOut("lst_fee_sold");
      expect(await check("lst_free")).toEqual({
        basis_amount: "0.10",
        listing_units: [{ unit_count: 1, marketplace_sales_fee_unit_amount: "0.00", seller_net_unit_amount: "0.10" }],
      });
      await expect(save("lst_free")).resolves.toMatchObject({ listingId: "lst_free" });
      // Every unit it can still sell would pay today's fee.
      await expect(check("lst_free_sold")).rejects.toThrow(SalesFeeExceedsPriceError);

      // The other way around: saving is refused for the fee it was listed with, also once it has sold out.
      termsResolver.useTerms(syntheticFounderTerms);
      for (const listingId of ["lst_fee", "lst_fee_sold"]) {
        await expect(check(listingId)).rejects.toThrow(SalesFeeExceedsPriceError);
        await expect(save(listingId)).rejects.toThrow(SalesFeeExceedsPriceError);
      }
      expect(await check("lst_free_sold")).toMatchObject({
        marketplace_sales_fee_unit_amount: "0.00",
        listing_units: [],
      });
    });

    it.each([
      ["HTTP shape with a current-session fee fingerprint", "http"],
      ["repricing-engine shape with tolerance and idempotency", "repricing-engine"],
      ["recommendations shape with listing id and price", "recommendations"],
      ["bulk-reprice-ingestion shape with listing id and price", "bulk-reprice-ingestion"],
    ] as const)("%s preserves stored tranche terms", async (_name, callerShape) => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = mutableBulkTermsResolver(syntheticFounderTerms);
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });
      const listingId = `lst_caller_${callerShape}`;
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: listingId as never,
        }),
        context,
      );
      termsResolver.useTerms(nonzeroCurrentTerms);
      const currentSession =
        callerShape === "http"
          ? await openMarketplaceListingTermsSession(termsResolver as never, { accountId: "acc_seller" })
          : null;
      const update = {
        listingId,
        priceAmount: "25.00",
        priceCurrencyCode: "USD",
        ...(callerShape === "http"
          ? {
              feeQuoteFingerprint: currentSession!.quote("25.00").fee_quote_fingerprint,
            }
          : {}),
        ...(callerShape === "repricing-engine"
          ? {
              minimumChange: { mode: "absolute" as const, amount: "0.25" },
              idempotencyKey: `repricing:round-1:product-1:${listingId}:price`,
            }
          : {}),
      };

      await expect(
        services.applyBulkListingPriceUpdates(
          listingBulkTestCommand({ accountId: "acc_seller", updates: [update] }),
          context,
        ),
      ).resolves.toMatchObject([{ listingId, outcome: "applied" }]);
      expect((await readPriceUpdatedPayload(eventStore, listingId)).feeLocks[0]?.terms).toEqual(syntheticFounderTerms);
    });

    it("does not disclose an existing deterministic listing to another account", async () => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = bulkTermsResolver();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });

      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_owned" as never,
        }),
        context,
      );

      await expect(
        services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_intruder" as never,
            inventoryItemId: "inv_1",
            priceAmount: "20.00",
            priceCurrencyCode: "USD",
            quantityCap: 1,
            listingIdOverride: "lst_owned" as never,
          }),
          context,
        ),
      ).rejects.toThrow("Listing not found.");
      expect(termsResolver.resolveListingTerms).toHaveBeenCalledTimes(1);
    });

    it("applies changed prices, suppresses no-ops, and isolates a domain error per listing", async () => {
      const { eventStore } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });

      for (const listingId of ["lst_bulk_1", "lst_bulk_2", "lst_bulk_3"]) {
        await services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_1",
            priceAmount: "20.00",
            priceCurrencyCode: "USD",
            quantityCap: 1,
            listingIdOverride: listingId as never,
          }),
          context,
        );
      }
      // lst_bulk_3 is withdrawn -- its later bulk price update must isolate to an "error" outcome.
      await services.withdrawListing(
        listingTestCommand("listing.withdraw", { accountId: "acc_seller", listingId: "lst_bulk_3" }),
        context,
      );

      const [changedQuote, sameQuote, withdrawnQuote] = await Promise.all([
        services.previewListingTerms({ accountId: "acc_seller", priceAmount: "25.00" }),
        services.previewListingTerms({ accountId: "acc_seller", priceAmount: "20.00" }),
        services.previewListingTerms({ accountId: "acc_seller", priceAmount: "30.00" }),
      ]);

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [
            {
              listingId: "lst_bulk_1",
              priceAmount: "25.00",
              priceCurrencyCode: "USD",
              feeQuoteFingerprint: changedQuote.fee_quote_fingerprint,
            },
            {
              listingId: "lst_bulk_2",
              priceAmount: "20.00",
              priceCurrencyCode: "USD",
              feeQuoteFingerprint: sameQuote.fee_quote_fingerprint,
            },
            {
              listingId: "lst_bulk_3",
              priceAmount: "30.00",
              priceCurrencyCode: "USD",
              feeQuoteFingerprint: withdrawnQuote.fee_quote_fingerprint,
            },
          ],
        }),
        context,
      );

      expect(outcomes).toEqual([
        { listingId: "lst_bulk_1", outcome: "applied", version: 2 },
        { listingId: "lst_bulk_2", outcome: "no_op", version: 1 },
        {
          listingId: "lst_bulk_3",
          outcome: "error",
          version: 0,
          message: "Withdrawn listings cannot be updated.",
        },
      ]);

      await expect(eventStore.readStream({ streamId: "marketplace.listing-lst_bulk_1" })).resolves.toMatchObject([
        { eventType: "marketplace.listing.created" },
        { eventType: "marketplace.listing.price-updated" },
      ]);
      await expect(eventStore.readStream({ streamId: "marketplace.listing-lst_bulk_2" })).resolves.toHaveLength(1);
      await expect(eventStore.readStream({ streamId: "marketplace.listing-lst_bulk_3" })).resolves.toMatchObject([
        { eventType: "marketplace.listing.created" },
        { eventType: "marketplace.listing.withdrawn" },
      ]);
    });

    it("lets a manual edit win when an automated bulk update carries a stale observed version", async () => {
      const { eventStore } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_manual_wins" as never,
        }),
        context,
      );
      await services.updateListingPrice(
        listingTestCommand("listing.update-price", {
          accountId: "acc_seller",
          listingId: "lst_manual_wins",
          priceAmount: "22.00",
          priceCurrencyCode: "USD",
        }),
        context,
      );

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [
            { listingId: "lst_manual_wins", priceAmount: "18.00", priceCurrencyCode: "USD", expectedVersion: 1 },
          ],
        }),
        context,
      );

      expect(outcomes).toEqual([
        {
          listingId: "lst_manual_wins",
          outcome: "conflict",
          version: 2,
          message: "Expected stream version does not match current version.",
        },
      ]);
      await expect(services.loadListingState("lst_manual_wins")).resolves.toMatchObject({ priceAmount: "22.00" });
    });

    it("applies tolerance against Marketplace's authoritative price instead of a stale caller projection", async () => {
      const { eventStore } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_authoritative_tolerance" as never,
        }),
        context,
      );

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [
            {
              listingId: "lst_authoritative_tolerance",
              priceAmount: "11.00",
              priceCurrencyCode: "USD",
              expectedVersion: 1,
              minimumChange: { mode: "absolute", amount: "0.25" },
              idempotencyKey: "repricing:round:product:listing:price",
            },
          ],
        }),
        context,
      );

      expect(outcomes[0]).toMatchObject({ outcome: "applied" });
      await expect(services.loadListingState("lst_authoritative_tolerance")).resolves.toMatchObject({
        priceAmount: "11.00",
        priceCurrencyCode: "USD",
      });
    });

    it("replays a deterministic repricing mutation after a crash without appending a second move", async () => {
      const { eventStore } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "100.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_retry_once" as never,
        }),
        context,
      );
      const mutation = {
        accountId: "acc_seller",
        updates: [
          {
            listingId: "lst_retry_once",
            priceAmount: "90.00",
            priceCurrencyCode: "USD",
            expectedVersion: 1,
            minimumChange: { mode: "absolute" as const, amount: "0.25" },
            idempotencyKey: "repricing:round-1:product-1:lst_retry_once:price",
          },
        ],
      };

      await expect(services.applyBulkListingPriceUpdates(mutation, context)).resolves.toMatchObject([
        { outcome: "applied" },
      ]);
      await expect(services.applyBulkListingPriceUpdates(mutation, context)).resolves.toMatchObject([
        { outcome: "applied" },
      ]);
      await expect(eventStore.readStream({ streamId: "marketplace.listing-lst_retry_once" })).resolves.toHaveLength(2);
      await expect(services.loadListingState("lst_retry_once")).resolves.toMatchObject({ priceAmount: "90.00" });
    });

    it("issue-6299-acceptance-control replays and lists fee history through event 501", async () => {
      const { eventStore, streams } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });
      const listingId = "lst_complete_history";
      const idempotencyKey = "repricing:complete-history:lst_complete_history:price";
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "100.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: listingId as never,
        }),
        context,
      );
      const createdPayload = streams.get(`marketplace.listing-${listingId}`)?.[0]?.payload as {
        marketplaceSalesFeeUnitAmount: string;
        sellerNetUnitAmount: string;
        shippingAllowancePercentageBps: number;
        termsScheduleId: string | null;
        termsAgreementId: string | null;
        termsResolvedAt: string | null;
        feeQuoteFingerprint: string;
        feeLocks: readonly Record<string, unknown>[];
      };
      if (!createdPayload) {
        throw new Error("Expected the created Listing event.");
      }
      await eventStore.appendToStream({
        streamId: `marketplace.listing-${listingId}`,
        expectedVersion: 1,
        context,
        events: Array.from({ length: 500 }, (_, index) => ({
          ...(index === 499 ? { eventId: `${idempotencyKey}:0` as never } : {}),
          eventType: "marketplace.listing.price-updated",
          payload: {
            priceAmount: "90.00",
            priceCurrencyCode: "USD",
            marketplaceSalesFeeUnitAmount: createdPayload.marketplaceSalesFeeUnitAmount,
            sellerNetUnitAmount: createdPayload.sellerNetUnitAmount,
            shippingAllowancePercentageBps: createdPayload.shippingAllowancePercentageBps,
            termsScheduleId: createdPayload.termsScheduleId,
            termsAgreementId: createdPayload.termsAgreementId,
            termsResolvedAt: createdPayload.termsResolvedAt,
            feeQuoteFingerprint: createdPayload.feeQuoteFingerprint,
            feeLocks: createdPayload.feeLocks as never,
          },
        })),
      });

      await expect(
        services.applyBulkListingPriceUpdates(
          listingBulkTestCommand({
            accountId: "acc_seller",
            updates: [
              {
                listingId,
                priceAmount: "90.00",
                priceCurrencyCode: "USD",
                expectedVersion: 501,
                idempotencyKey,
              },
            ],
          }),
          context,
        ),
      ).resolves.toEqual([{ listingId, outcome: "applied", version: 501 }]);

      const history = await services.listSellerListingFeeHistory({
        accountId: "acc_seller",
        listingId,
      });
      expect(history).toHaveLength(501);
      expect(history[0]?.stream_version).toBe(501);
      expect(streams.get(`marketplace.listing-${listingId}`)).toHaveLength(501);
    });

    it("isolates an unowned/unknown listing to an error outcome without blocking the rest of the batch", async () => {
      const { eventStore } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });

      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_owned" as never,
        }),
        context,
      );

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [
            {
              listingId: "lst_does_not_exist",
              priceAmount: "25.00",
              priceCurrencyCode: "USD",
              feeQuoteFingerprint: "stale",
            },
            {
              listingId: "lst_owned",
              priceAmount: "25.00",
              priceCurrencyCode: "USD",
              feeQuoteFingerprint: "stale-too",
            },
          ],
        }),
        context,
      );

      expect(outcomes[0]).toMatchObject({ listingId: "lst_does_not_exist", outcome: "error" });
      expect(outcomes[1]).toMatchObject({ listingId: "lst_owned", outcome: "error" });
      await expect(eventStore.readStream({ streamId: "marketplace.listing-lst_owned" })).resolves.toHaveLength(1);
    });

    it("chunks the append according to the resolved marketplace.listing-bulk-price-update policy", async () => {
      const { eventStore } = createInMemoryEventStore();
      const appendSpy = vi.fn(eventStore.appendToStreamsIndependently!);
      const spyEventStore: EventStore = { ...eventStore, appendToStreamsIndependently: appendSpy };
      const resolvePolicy = vi.fn(async (policy: { policyKey: string }) => {
        if (policy.policyKey === "marketplace.listing-bulk-price-update") {
          return {
            policyKey: policy.policyKey,
            value: { chunkSize: 2, yieldIntervalMs: 0 },
            source: "policy" as const,
            documentId: "pol_bulk_chunk",
            effectiveFrom: "2026-07-01T00:00:00.000Z",
            effectiveUntil: null,
            resolvedAt: "2026-07-09T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected policy resolution in test: ${policy.policyKey}`);
      });

      const services = createMarketplaceListingRuntime({
        eventStore: spyEventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
        policies: { resolvePolicy } as never,
      });

      const listingIds = ["lst_chunk_1", "lst_chunk_2", "lst_chunk_3"];
      for (const listingId of listingIds) {
        await services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_1",
            priceAmount: "20.00",
            priceCurrencyCode: "USD",
            quantityCap: 1,
            listingIdOverride: listingId as never,
          }),
          context,
        );
      }

      const quotes = await Promise.all(
        listingIds.map((_, index) =>
          services.previewListingTerms({ accountId: "acc_seller", priceAmount: `${21 + index}.00` }),
        ),
      );

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: listingIds.map((listingId, index) => ({
            listingId,
            priceAmount: `${21 + index}.00`,
            priceCurrencyCode: "USD",
            feeQuoteFingerprint: quotes[index]!.fee_quote_fingerprint,
          })),
        }),
        context,
      );

      expect(outcomes.every((outcome) => outcome.outcome === "applied")).toBe(true);
      // 3 listings at chunkSize 2 -> two appendToStreamsIndependently calls (2 + 1).
      expect(appendSpy).toHaveBeenCalledTimes(2);
      expect(appendSpy.mock.calls[0]?.[0]).toHaveLength(2);
      expect(appendSpy.mock.calls[1]?.[0]).toHaveLength(1);
      expect(resolvePolicy).toHaveBeenCalledWith(
        expect.objectContaining({ policyKey: "marketplace.listing-bulk-price-update" }),
      );
    });

    it("opens one current-terms session for the whole bulk run", async () => {
      const { eventStore } = createInMemoryEventStore();
      const termsResolver = bulkTermsResolver();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: termsResolver as never,
      });

      const listingIds = ["lst_session_1", "lst_session_2", "lst_session_3", "lst_session_4", "lst_session_5"];
      for (const listingId of listingIds) {
        await services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_1",
            priceAmount: "20.00",
            priceCurrencyCode: "USD",
            quantityCap: 1,
            listingIdOverride: listingId as never,
          }),
          context,
        );
      }

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: listingIds.map((listingId, index) => ({
            listingId,
            priceAmount: `${21 + index}.00`,
            priceCurrencyCode: "USD",
          })),
        }),
        context,
      );

      expect(outcomes.every((outcome) => outcome.outcome === "applied")).toBe(true);
      expect(termsResolver.openListingTermsSession).toHaveBeenCalledTimes(1);
      expect(termsResolver.openListingTermsSession).toHaveBeenCalledWith({ accountId: "acc_seller" });
    });

    it("preserves stored terms across every chunk while opening one current-terms session for the run", async () => {
      const { eventStore } = createInMemoryEventStore();
      const resolvePolicy = vi.fn(async (policy: { policyKey: string }) => {
        if (policy.policyKey === "marketplace.listing-bulk-price-update") {
          return {
            policyKey: policy.policyKey,
            // chunkSize 1 forces one wave per listing and proves the terms
            // session remains stable across append waves.
            value: { chunkSize: 1, yieldIntervalMs: 0 },
            source: "policy" as const,
            documentId: "pol_bulk_chunk",
            effectiveFrom: "2026-07-01T00:00:00.000Z",
            effectiveUntil: null,
            resolvedAt: "2026-07-09T00:00:00.000Z",
          };
        }
        throw new Error(`Unexpected policy resolution in test: ${policy.policyKey}`);
      });

      let revision = "cts_before_revision";
      let openSessionCalls = 0;
      const revisableTermsResolver = {
        // Used by `createListing` while seeding the two listings below --
        // unrelated to the bulk path's revalidation behavior under test.
        resolveListingTerms: vi.fn(async ({ amount, accountId }: { amount: string; accountId: string }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_seed",
          agreementId: null,
          resolvedAt: "2026-07-09T00:00:00.000Z",
        })),
        openListingTermsSession: vi.fn(async ({ accountId }: { accountId: string }) => {
          openSessionCalls += 1;
          const scheduleId = revision;
          return {
            accountId,
            accountType: "business" as const,
            scheduleId,
            agreementId: null,
            resolvedAt: "2026-07-09T00:00:00.000Z",
            quote: (amount: string) => ({
              accountId,
              accountType: "business" as const,
              basisAmount: amount,
              marketplaceSalesFeeUnitAmount: "1.00",
              sellerNetUnitAmount: "19.00",
              scheduleId,
              agreementId: null,
              resolvedAt: "2026-07-09T00:00:00.000Z",
            }),
          };
        }),
      };

      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: revisableTermsResolver as never,
        policies: { resolvePolicy } as never,
      });

      const listingIds = ["lst_revision_1", "lst_revision_2"];
      for (const listingId of listingIds) {
        await services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_1",
            priceAmount: "20.00",
            priceCurrencyCode: "USD",
            quantityCap: 1,
            listingIdOverride: listingId as never,
          }),
          context,
        );
      }

      const outcomes = await services.applyBulkListingPriceUpdates(
        listingBulkTestCommand({
          accountId: "acc_seller",
          updates: [
            { listingId: "lst_revision_1", priceAmount: "21.00", priceCurrencyCode: "USD" },
            { listingId: "lst_revision_2", priceAmount: "22.00", priceCurrencyCode: "USD" },
          ],
        }),
        context,
      );

      expect(outcomes.every((outcome) => outcome.outcome === "applied")).toBe(true);
      expect(revisableTermsResolver.openListingTermsSession).toHaveBeenCalledTimes(1);

      const firstListingEvents = await eventStore.readStream({ streamId: "marketplace.listing-lst_revision_1" });
      const secondListingEvents = await eventStore.readStream({ streamId: "marketplace.listing-lst_revision_2" });
      const firstPriceUpdate = firstListingEvents.find(
        (event) => event.eventType === "marketplace.listing.price-updated",
      );
      const secondPriceUpdate = secondListingEvents.find(
        (event) => event.eventType === "marketplace.listing.price-updated",
      );

      expect((firstPriceUpdate?.payload as { termsScheduleId?: string })?.termsScheduleId).toBe("cts_seed");
      expect((secondPriceUpdate?.payload as { termsScheduleId?: string })?.termsScheduleId).toBe("cts_seed");
      expect((firstPriceUpdate?.payload as { feeQuoteFingerprint?: string })?.feeQuoteFingerprint).not.toBe(
        (secondPriceUpdate?.payload as { feeQuoteFingerprint?: string })?.feeQuoteFingerprint,
      );
    });

    it("returns an empty result and skips the lane entirely for an empty update batch", async () => {
      const { eventStore } = createInMemoryEventStore();
      const services = createMarketplaceListingRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: bulkListingsDb() as never,
        commercialTermsResolver: bulkTermsResolver() as never,
      });

      await expect(
        services.applyBulkListingPriceUpdates(
          listingBulkTestCommand({ accountId: "acc_seller", updates: [] }),
          context,
        ),
      ).resolves.toEqual([]);
    });
  });
});

describe("inventory capacity recovery", () => {
  function fixture(quantity = 6) {
    const memory = createInMemoryEventStore();
    let available = quantity;
    let publication: "ready" | "unavailable" | "missing-evidence" = "ready";
    let beforeAppend: (() => Promise<void>) | undefined;
    let beforeTerms: (() => Promise<void>) | undefined;
    const eventStore: EventStore = {
      ...memory.eventStore,
      appendToStreams: async (inputs) => {
        const callback = beforeAppend;
        if (callback && inputs.some((i) => i.events.some((e) => e.eventType === "marketplace.listing.published"))) {
          beforeAppend = undefined;
          await callback();
        }
        return memory.eventStore.appendToStreams!(inputs);
      },
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string, values?: readonly unknown[]) => {
          if (sql.includes("FROM marketplace_supply_items AS item"))
            return {
              rows: [
                {
                  item_id: "inv_shared",
                  account_id: "acc_seller",
                  catalog_catalog_item_id: "cat_1",
                  product_id: "cat_1::",
                  item_title: "Test Card",
                  selected_options: [],
                  product_measure_snapshot: productMeasureSnapshot,
                  storage_location_name: "Main",
                  ship_from_code: "CHI",
                  ship_from_address: shipFromAddress,
                  available_quantity: available,
                },
              ],
            };
          if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return listingsCreatedForItems(memory.allEvents, values);
          return { rows: [] };
        }),
      } as never,
      listingEvidencePolicyEvaluator: {
        evaluate: async (facts) => {
          if (publication === "unavailable") throw new Error("unavailable");
          const evaluation = evaluateListingEvidencePolicy(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, facts, {
            policyId: null,
            policyVersion: null,
            effectiveFrom: null,
            effectiveUntil: null,
          });
          return publication === "missing-evidence"
            ? { ...evaluation, requirements: { ...evaluation.requirements, minimumPhotoCount: 1 } }
            : evaluation;
        },
      },
      commercialTermsResolver: {
        resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => {
          const callback = beforeTerms;
          beforeTerms = undefined;
          await callback?.();
          return {
            accountId,
            accountType: "business",
            basisAmount: amount,
            marketplaceSalesFeeUnitAmount: "0.50",
            sellerNetUnitAmount: "9.50",
            scheduleId: "cts_test",
            agreementId: null,
            resolvedAt: "2026-10-28T00:00:00.000Z",
          };
        },
      } as never,
    });
    return {
      ...memory,
      services,
      raceTerms: (callback: () => Promise<void>) => {
        beforeTerms = callback;
      },
      setAvailable: (value: number) => {
        available = value;
      },
      setPublication: (value: typeof publication) => {
        publication = value;
      },
      race: (callback: () => Promise<void>) => {
        beforeAppend = callback;
      },
      reconcile: () => services.reconcileInventoryCapacity("inv_shared"),
      create: async (listingId: string, quantityCap: number | null = 1) => {
        await services.createListing(
          listingTestCommand("listing.create", {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_shared",
            priceAmount: "10.00",
            priceCurrencyCode: "USD",
            quantityCap,
            listingIdOverride: listingId as never,
          }),
          context,
        );
        await services.publishListing(
          listingTestCommand("listing.publish", { accountId: "acc_seller", listingId }),
          context,
        );
      },
    };
  }

  it("includes every recovery candidate beyond the first seller-listings page", async () => {
    const f = fixture(51);
    for (let i = 0; i < 51; i += 1) await f.create(`lst_page_${String(i).padStart(3, "0")}`);
    await f.services.publishListing(
      listingTestCommand("listing.publish", {
        accountId: "acc_seller",
        listingId: "lst_page_000",
        idempotencyKey: "repricing:round:product:lst_page_000:publish",
      }),
      context,
    );
    expect(f.allEvents.filter((event) => event.eventType === "marketplace.listing.published")).toHaveLength(51);
    f.setAvailable(0);
    await f.reconcile();
    f.setAvailable(51);
    await f.reconcile();
    expect((await f.services.loadListingState("lst_page_050")).status).toBe("active");
    expect(f.allEvents.filter((event) => event.eventType === "marketplace.listing.published")).toHaveLength(102);
    for (const event of f.allEvents.filter((event) => event.eventType === "marketplace.listing.published")) {
      expect(event.payload).toEqual({
        listingId: expect.any(String),
        sellerAccountId: "acc_seller",
        publishedAt: expect.any(String),
      });
      expect(Number.isFinite(Date.parse(event.payload.publishedAt as string))).toBe(true);
    }
  });

  it("never activates a moderated Listing or a channel-only Listing", async () => {
    const f = fixture(2);
    await f.create("lst_moderated");
    await f.services.operatorUnlistListing(
      {
        listingId: "lst_moderated" as never,
        sourceActionId: createId("rca"),
        listingEnforcementActionId: createId("lea"),
        recordedAt: new Date().toISOString(),
      },
      context,
    );
    await f.services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_shared",
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_channel_only" as never,
        publicationScope: "channel-only",
      }),
      context,
    );
    const count = f.allEvents.length;
    await f.reconcile();
    expect(f.allEvents).toHaveLength(count);
    expect((await f.services.loadListingState("lst_moderated")).status).toBe("paused");
    expect((await f.services.loadListingState("lst_channel_only")).status).toBe("draft");
  });

  it.each(["unavailable", "missing-evidence"] as const)(
    "persists an actionable %s gate condition, stays inert, and clears it on recovery",
    async (gate) => {
      const f = fixture(1);
      await f.create("lst_blocked");
      f.setAvailable(0);
      await f.reconcile();
      f.setAvailable(1);
      f.setPublication(gate);
      await f.reconcile();
      const expectedBlock = gate === "unavailable" ? "publication-unavailable" : "evidence-incomplete";
      expect(await f.services.loadListingState("lst_blocked")).toMatchObject({
        status: "paused",
        pauseReason: "inventory-capacity",
        inventoryCapacityRecoveryBlock: expectedBlock,
      });
      const blockedCount = f.allEvents.length;
      await f.reconcile();
      expect(f.allEvents).toHaveLength(blockedCount);
      const replayed = (await f.eventStore.readStream({ streamId: "marketplace.listing-lst_blocked" })).reduce(
        (state, event) =>
          evolveMarketplaceListing(state, { type: event.eventType, data: event.payload } as MarketplaceListingEvent),
        initialMarketplaceListingState,
      );
      expect(replayed.inventoryCapacityRecoveryBlock).toBe(expectedBlock);
      f.setPublication("ready");
      await f.reconcile();
      expect(await f.services.loadListingState("lst_blocked")).toMatchObject({
        status: "active",
        inventoryCapacityRecoveryBlock: null,
      });
    },
  );

  it("allocates fitting candidates after active commitments in registry order and ignores stale empty Listing projections", async () => {
    const f = fixture(6);
    await f.create("lst_a_active", 1);
    await f.create("lst_b_large", 3);
    await f.create("lst_c_small", 1);
    await f.create("lst_z_small", 1);
    f.setAvailable(3);
    await f.reconcile();
    expect((await f.services.loadListingState("lst_a_active")).status).toBe("active");
    f.setAvailable(2);
    await Promise.all([f.reconcile(), f.reconcile()]);
    const states = await Promise.all(
      ["lst_a_active", "lst_b_large", "lst_c_small", "lst_z_small"].map((id) => f.services.loadListingState(id)),
    );
    expect(states.map((s) => s.status)).toEqual(["active", "paused", "active", "paused"]);
    expect(states.filter((s) => s.status === "active").reduce((sum, s) => sum + s.quantityCap, 0)).toBe(2);
    const settled = f.allEvents.length;
    await f.reconcile();
    expect(f.allEvents).toHaveLength(settled);
  });

  it("keeps a listing on sale while some of its quantity is left, and pauses it when none is", async () => {
    const f = fixture(4);
    await f.create("lst_playset", 4);
    const settled = f.allEvents.length;
    for (const left of [3, 1, 4]) {
      f.setAvailable(left);
      await f.reconcile();
    }
    expect(f.allEvents).toHaveLength(settled);
    expect(await f.services.loadListingState("lst_playset")).toMatchObject({ status: "active", quantityCap: 4 });
    f.setAvailable(0);
    await f.reconcile();
    expect(await f.services.loadListingState("lst_playset")).toMatchObject({
      status: "paused",
      pauseReason: "inventory-capacity",
    });
    f.setAvailable(2);
    await f.reconcile();
    expect(await f.services.loadListingState("lst_playset")).toMatchObject({ status: "active", quantityCap: 4 });
  });

  it("never lets listings that share an item show more than it has", async () => {
    const f = fixture(4);
    await f.create("lst_a", 2);
    await f.create("lst_b", 2);
    const standing = async () =>
      Promise.all(["lst_a", "lst_b"].map(async (id) => (await f.services.loadListingState(id)).status));
    f.setAvailable(3);
    await f.reconcile();
    expect(await standing()).toEqual(["active", "paused"]);
    f.setAvailable(1);
    await f.reconcile();
    expect(await standing()).toEqual(["active", "paused"]);
    f.setAvailable(0);
    await f.reconcile();
    expect(await standing()).toEqual(["paused", "paused"]);
    f.setAvailable(1);
    await Promise.all([f.reconcile(), f.reconcile()]);
    expect(await standing()).toEqual(["active", "paused"]);
    f.setAvailable(4);
    await f.reconcile();
    expect(await standing()).toEqual(["active", "active"]);
  });

  it("lets a seller put a partly sold listing back on sale, but not list or raise past the stock on hand", async () => {
    const f = fixture(4);
    await f.create("lst_sold", 4);
    const seller = { accountId: "acc_seller", listingId: "lst_sold" };
    const over = "Active listing quantity caps cannot exceed current sellable inventory.";
    f.setAvailable(3);
    await f.services.pauseListing(listingTestCommand("listing.pause", seller), context);
    const cap = async (quantityCap: number) => {
      const terms = await f.services.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
      const feeQuoteFingerprint = terms.fee_quote_fingerprint;
      return f.services.updateListingQuantityCap(
        listingTestCommand("listing.update-quantity", { ...seller, quantityCap, feeQuoteFingerprint }),
        context,
      );
    };
    await expect(cap(5)).rejects.toThrow(over);
    await f.services.publishListing(listingTestCommand("listing.publish", seller), context);
    expect(await f.services.loadListingState("lst_sold")).toMatchObject({ status: "active", quantityCap: 4 });
    await expect(cap(5)).rejects.toThrow(over);
    f.setAvailable(1);
    await cap(2);
    expect(await f.services.loadListingState("lst_sold")).toMatchObject({ status: "active", quantityCap: 2 });
    f.setAvailable(0);
    await expect(cap(1)).rejects.toThrow(over);

    const fresh = fixture(1);
    await expect(fresh.create("lst_too_many", 2)).rejects.toThrow(over);
  });

  it("checks stock for a draft raise that a publish overtakes", async () => {
    const f = fixture(2);
    const seller = { accountId: "acc_seller", listingId: "lst_overtaken" };
    const over = "Active listing quantity caps cannot exceed current sellable inventory.";
    await f.services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_shared",
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityCap: 2,
        listingIdOverride: "lst_overtaken" as never,
      }),
      context,
    );
    const terms = await f.services.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
    f.raceTerms(async () => {
      await f.services.publishListing(listingTestCommand("listing.publish", seller), context);
    });
    await expect(
      f.services.updateListingQuantityCap(
        listingTestCommand("listing.update-quantity", {
          ...seller,
          quantityCap: 5,
          feeQuoteFingerprint: terms.fee_quote_fingerprint,
        }),
        context,
      ),
    ).rejects.toThrow(over);
    expect(await f.services.loadListingState("lst_overtaken")).toMatchObject({ status: "active", quantityCap: 2 });
  });

  it("keeps a listing that follows stock offering all of it as stock is added", async () => {
    const f = fixture(3);
    await f.create("lst_all", null);
    expect(await f.services.loadListingState("lst_all")).toMatchObject({
      status: "active",
      quantityCap: 3,
      followsStock: true,
    });
    // One sells, then two more arrive.
    f.setAvailable(2);
    await f.services.raiseListingsFollowingStock("inv_shared");
    expect((await f.services.loadListingState("lst_all")).quantityCap).toBe(3);
    f.setAvailable(4);
    await Promise.all([
      f.services.raiseListingsFollowingStock("inv_shared"),
      f.services.raiseListingFollowingStock("lst_all"),
    ]);
    const raised = await f.services.loadListingState("lst_all");
    expect(raised).toMatchObject({ quantityCap: 4, followsStock: true });
    expect(raised.feeLocks.map((lock) => lock.unitCount)).toEqual([3, 1]);
    const settled = f.allEvents.length;
    await f.services.raiseListingsFollowingStock("inv_shared");
    expect(f.allEvents).toHaveLength(settled);
  });

  it("leaves a listing with its own quantity, or off sale, alone when stock is added", async () => {
    const f = fixture(2);
    const seller = { accountId: "acc_seller", listingId: "lst_paused" };
    await f.create("lst_paused", null);
    await f.services.pauseListing(listingTestCommand("listing.pause", seller), context);
    await f.create("lst_two", 2);
    f.setAvailable(9);
    const settled = f.allEvents.length;
    await f.services.raiseListingsFollowingStock("inv_shared");
    expect(f.allEvents).toHaveLength(settled);
    // Back on sale, it takes what the other listing leaves.
    await f.services.publishListing(listingTestCommand("listing.publish", seller), context);
    await f.services.raiseListingFollowingStock("lst_paused");
    expect((await f.services.loadListingState("lst_paused")).quantityCap).toBe(7);
    expect((await f.services.loadListingState("lst_two")).quantityCap).toBe(2);
  });

  it("offers one unit of stock through one listing when two follow the same item", async () => {
    const f = fixture(2);
    await f.create("lst_first", null);
    await expect(f.create("lst_second", null)).rejects.toThrow(
      "Active listing quantity caps cannot exceed current sellable inventory.",
    );
    f.setAvailable(5);
    await f.services.raiseListingsFollowingStock("inv_shared");
    const caps = await Promise.all(
      ["lst_first", "lst_second"].map(async (id) => (await f.services.loadListingState(id)).quantityCap),
    );
    expect(caps).toEqual([5, 1]);
  });

  it("takes the units another listing gives back when it is lowered or withdrawn, not when it is paused", async () => {
    const f = fixture(6);
    const fixed = { accountId: "acc_seller", listingId: "lst_fixed" };
    await f.create("lst_fixed", 4);
    await f.create("lst_follows", null);
    const caps = async () =>
      Promise.all(["lst_fixed", "lst_follows"].map(async (id) => (await f.services.loadListingState(id)).quantityCap));
    // The reaction runs for each change, its own raises included, until one adds nothing.
    let handled = f.allEvents.length;
    const settle = async () => {
      for (; handled < f.allEvents.length; handled += 1) {
        const { eventType, streamId } = f.allEvents[handled]!;
        if (["marketplace.listing.quantity-cap-updated", "marketplace.listing.withdrawn"].includes(eventType))
          await f.services.raiseListingsBesideListing(streamId.replace("marketplace.listing-", ""));
      }
    };
    expect(await caps()).toEqual([4, 2]);

    await f.services.updateListingQuantityCap(
      listingTestCommand("listing.update-quantity", { ...fixed, quantityCap: 1 }),
      context,
    );
    await settle();
    expect(await caps()).toEqual([1, 5]);

    await f.services.pauseListing(listingTestCommand("listing.pause", fixed), context);
    await settle();
    expect(await caps()).toEqual([1, 5]);

    await f.services.withdrawListing(listingTestCommand("listing.withdraw", fixed), context);
    await settle();
    expect((await caps())[1]).toBe(6);
  });

  it("puts a draft that follows stock on sale with what is left of it", async () => {
    const f = fixture(4);
    const seller = { accountId: "acc_seller", listingId: "lst_draft" };
    await f.services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_shared",
        priceAmount: "10.00",
        priceCurrencyCode: "USD",
        quantityCap: null,
        listingIdOverride: "lst_draft" as never,
      }),
      context,
    );
    f.setAvailable(0);
    await expect(f.services.publishListing(listingTestCommand("listing.publish", seller), context)).rejects.toThrow(
      "Active listing quantity caps cannot exceed current sellable inventory.",
    );
    f.setAvailable(1);
    await f.services.publishListing(listingTestCommand("listing.publish", seller), context);
    expect(await f.services.loadListingState("lst_draft")).toMatchObject({ status: "active", quantityCap: 4 });
  });

  it("lists unlisted stock once, however often it is asked for and whatever became of the first try", async () => {
    const f = fixture(3);
    const list = (idempotencyKey: string) =>
      f.services.createListingForUnlistedStock(
        {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          idempotencyKey,
          earlierListingIds: [],
        },
        context,
      );
    const made = await Promise.allSettled([list("unlisted_stock_attempt_one"), list("unlisted_stock_attempt_two")]);
    const listed = made.filter((result) => result.status === "fulfilled");
    expect(listed).toHaveLength(1);
    expect(made.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "already-listed" } });
    const { listingId } = listed[0]!.value;
    expect(await f.services.loadListingState(listingId)).toMatchObject({
      status: "draft",
      quantityCap: 3,
      followsStock: true,
    });

    const settled = f.allEvents.length;
    const repeated = await Promise.allSettled([list("unlisted_stock_attempt_one"), list("unlisted_stock_attempt_two")]);
    expect(repeated.filter((result) => result.status === "fulfilled").map((result) => result.value.listingId)).toEqual([
      listingId,
    ]);
    expect(f.allEvents).toHaveLength(settled);
  });

  it("answers one listing to two workers that list the same unlisted stock at once", async () => {
    const f = fixture(3);
    const list = () =>
      f.services.createListingForUnlistedStock(
        {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          idempotencyKey: "unlisted_stock_attempt_same",
          earlierListingIds: [],
        },
        context,
      );
    const [first, second] = await Promise.all([list(), list()]);
    expect(second.listingId).toBe(first.listingId);
    const publish = () =>
      f.services.publishListing(
        { accountId: "acc_seller", listingId: first.listingId, idempotencyKey: "unlisted_stock_attempt_same" },
        context,
      );
    await publish();
    await publish();
    expect(f.allEvents.filter((event) => event.eventType === "marketplace.listing.created")).toHaveLength(1);
    expect(f.allEvents.filter((event) => event.eventType === "marketplace.listing.published")).toHaveLength(1);
  });

  it("refuses stock that has a listing or nothing left, and lists it again after a withdrawal", async () => {
    const f = fixture(2);
    const list = (idempotencyKey: string) =>
      f.services.createListingForUnlistedStock(
        {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          idempotencyKey,
          earlierListingIds: [],
        },
        context,
      );
    f.setAvailable(0);
    await expect(list("unlisted_stock_attempt_empty")).rejects.toMatchObject({ code: "out-of-stock" });
    f.setAvailable(2);
    await f.create("lst_paused", 1);
    const seller = { accountId: "acc_seller", listingId: "lst_paused" };
    await f.services.pauseListing(listingTestCommand("listing.pause", seller), context);
    await expect(list("unlisted_stock_attempt_paused")).rejects.toMatchObject({ code: "already-listed" });
    await f.services.withdrawListing(listingTestCommand("listing.withdraw", seller), context);
    const { listingId } = await list("unlisted_stock_attempt_withdrawn");
    expect(await f.services.loadListingState(listingId)).toMatchObject({ quantityCap: 2, followsStock: true });
  });

  it("finds the listings of many items in one read, and refuses stock with one made before the registry", async () => {
    const f = fixture(2);
    await f.create("lst_b", 1);
    await f.create("lst_a", 1);
    const found = await f.services.findListingIdsByInventoryItem(["inv_shared", "inv_never_listed"]);
    expect([...found]).toEqual([
      ["inv_shared", ["lst_a", "lst_b"]],
      ["inv_never_listed", []],
    ]);

    // Before the registry existed, only the creation events knew of a Listing.
    f.streams.delete("marketplace.inventory-listing-capacity-inv_shared");
    await expect(
      f.services.createListingForUnlistedStock(
        {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          idempotencyKey: "unlisted_stock_attempt_unregistered",
          earlierListingIds: found.get("inv_shared")!,
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "already-listed" });
  });

  it("starts and stops following stock when the seller clears or enters a quantity", async () => {
    const f = fixture(6);
    const seller = { accountId: "acc_seller", listingId: "lst_switch" };
    await f.create("lst_switch", 2);
    const terms = await f.services.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
    const offer = (quantityCap: number | null) =>
      f.services.updateListingQuantityCap(
        listingTestCommand("listing.update-quantity", {
          ...seller,
          quantityCap,
          feeQuoteFingerprint: terms.fee_quote_fingerprint,
        }),
        context,
      );
    await offer(null);
    expect(await f.services.loadListingState("lst_switch")).toMatchObject({ quantityCap: 6, followsStock: true });
    // A number is a limit, even the same one: nothing raises it afterwards.
    await offer(6);
    expect(await f.services.loadListingState("lst_switch")).toMatchObject({ quantityCap: 6, followsStock: false });
    f.setAvailable(9);
    await f.services.raiseListingsFollowingStock("inv_shared");
    expect((await f.services.loadListingState("lst_switch")).quantityCap).toBe(6);
    // Partly sold, it keeps the units it already offers.
    f.setAvailable(1);
    await offer(null);
    expect(await f.services.loadListingState("lst_switch")).toMatchObject({ quantityCap: 6, followsStock: true });
  });

  it("decides a raise again when the seller sets a quantity first", async () => {
    const f = fixture(2);
    const seller = { accountId: "acc_seller", listingId: "lst_raced" };
    await f.create("lst_raced", null);
    f.setAvailable(5);
    f.raceTerms(async () => {
      await f.services.updateListingQuantityCap(
        listingTestCommand("listing.update-quantity", { ...seller, quantityCap: 1 }),
        context,
      );
    });
    await f.services.raiseListingFollowingStock("lst_raced");
    expect(await f.services.loadListingState("lst_raced")).toMatchObject({ quantityCap: 1, followsStock: false });
  });

  it("decides an active raise again when a pause or a new price overtakes it", async () => {
    const f = fixture(2);
    const seller = { accountId: "acc_seller", listingId: "lst_moved" };
    await f.create("lst_moved", 1);
    const terms = await f.services.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
    const raise = (quantityCap: number) =>
      f.services.updateListingQuantityCap(
        listingTestCommand("listing.update-quantity", {
          ...seller,
          quantityCap,
          feeQuoteFingerprint: terms.fee_quote_fingerprint,
        }),
        context,
      );

    f.raceTerms(async () => {
      await f.services.pauseListing(listingTestCommand("listing.pause", seller), context);
    });
    await expect(raise(5)).rejects.toThrow("Active listing quantity caps cannot exceed current sellable inventory.");
    expect(await f.services.loadListingState("lst_moved")).toMatchObject({ status: "paused", quantityCap: 1 });

    await f.services.publishListing(listingTestCommand("listing.publish", seller), context);
    const next = await f.services.previewListingTerms({ accountId: "acc_seller", priceAmount: "20.00" });
    f.raceTerms(async () => {
      await f.services.updateListingPrice(
        listingTestCommand("listing.update-price", {
          ...seller,
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          feeQuoteFingerprint: next.fee_quote_fingerprint,
        }),
        context,
      );
    });
    await expect(raise(2)).rejects.toThrow(MarketplaceSalesFeeQuoteStaleError);
    expect(await f.services.loadListingState("lst_moved")).toMatchObject({ priceAmount: "20.00", quantityCap: 1 });
  });

  it.each(["pause", "withdraw"] as const)(
    "does not override a seller %s racing the protected recovery append",
    async (action) => {
      const f = fixture(1);
      await f.create("lst_race");
      f.setAvailable(0);
      await f.reconcile();
      f.setAvailable(1);
      f.race(async () => {
        const params = { accountId: "acc_seller", listingId: "lst_race" };
        if (action === "pause") await f.services.pauseListing(listingTestCommand("listing.pause", params), context);
        else await f.services.withdrawListing(listingTestCommand("listing.withdraw", params), context);
      });
      await f.reconcile();
      expect(await f.services.loadListingState("lst_race")).toMatchObject({
        status: action === "pause" ? "paused" : "withdrawn",
        pauseReason: action === "pause" ? "seller" : null,
      });
      expect(f.allEvents.filter((e) => e.eventType === "marketplace.listing.published")).toHaveLength(1);
    },
  );

  it("recovers a seller-edited capacity-paused Listing on the fresh revision", async () => {
    const f = fixture(1);
    await f.create("lst_revision");
    f.setAvailable(0);
    await f.reconcile();
    f.setAvailable(1);
    f.race(async () => {
      await f.services.updateListingPurchaseLimits(
        listingTestCommand("listing.update-purchase-limits", {
          accountId: "acc_seller",
          listingId: "lst_revision",
          purchaseLimits: { maxUnitsPerOrder: 1 },
        }),
        context,
      );
    });
    await f.reconcile();
    expect(await f.services.loadListingState("lst_revision")).toMatchObject({
      status: "active",
      purchaseLimits: { maxUnitsPerOrder: 1 },
    });
    expect(f.allEvents.filter((e) => e.eventType === "marketplace.listing.published")).toHaveLength(2);
  });

  it.each(["seller", "channel-inbound-dark", "policy-input-missing"] as const)(
    "never recovers a %s pause",
    async (reason) => {
      const f = fixture(1);
      await f.create("lst_excluded");
      await f.services.commandHandler({
        streamId: "marketplace.listing-lst_excluded",
        command: { type: "PauseListing", reason },
        context,
      });
      const count = f.allEvents.length;
      await f.reconcile();
      expect(f.allEvents).toHaveLength(count);
      expect(await f.services.loadListingState("lst_excluded")).toMatchObject({
        status: "paused",
        pauseReason: reason,
      });
    },
  );

  it("keeps seller Away effective and records an actionable condition until current authority allows recovery", async () => {
    const f = fixture(1);
    await f.create("lst_away");
    f.setAvailable(0);
    await f.reconcile();
    f.setAvailable(1);
    await f.services.disableSellerListingAvailability(
      listingTestCommand("seller.availability", {
        status: "unavailable",
        accountId: "acc_seller",
        reasonCategory: "travel",
        availableAgainOn: null,
      }),
      context,
    );
    await f.reconcile();
    expect(await f.services.loadListingState("lst_away")).toMatchObject({
      status: "paused",
      inventoryCapacityRecoveryBlock: "seller-away",
    });
    await f.services.enableSellerListingAvailability(
      listingTestCommand("seller.availability", { status: "available", accountId: "acc_seller" }),
      context,
    );
    await f.reconcile();
    expect((await f.services.loadListingState("lst_away")).status).toBe("active");
  });

  it("records a system capacity pause for a held quantity-one Listing and restores it after release", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    let availableQuantity = 1;
    let services: ReturnType<typeof createMarketplaceListingRuntime>;
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_capacity",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                selected_options: [],
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: availableQuantity,
              },
            ],
          };
        }
        if (sql.includes("FROM marketplace_listing_pages")) {
          const state = await services.loadListingState("lst_capacity");
          return {
            rows:
              state.status === "active"
                ? [
                    {
                      listing_id: state.listingId,
                      account_id: state.accountId,
                      quantity_cap: state.quantityCap,
                    },
                  ]
                : [],
          };
        }
        return { rows: [] };
      }),
    };
    services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => ({
          accountId,
          accountType: "business",
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        }),
      } as never,
    });
    await services.createListing(
      listingTestCommand("listing.create", {
        accountId: "acc_seller" as never,
        inventoryItemId: "inv_capacity",
        priceAmount: "20.00",
        priceCurrencyCode: "USD",
        quantityCap: 1,
        listingIdOverride: "lst_capacity" as never,
      }),
      context,
    );
    await services.publishListing(
      listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: "lst_capacity" }),
      context,
    );
    const original = await services.loadListingState("lst_capacity");
    availableQuantity = 0;
    await services.reconcileInventoryCapacity("inv_capacity");
    expect(await services.loadListingState("lst_capacity")).toMatchObject({
      status: "paused",
      pauseReason: "inventory-capacity",
    });
    expect(allEvents.find((event) => event.eventType === "marketplace.listing.paused")).toMatchObject({
      performedByUserId: "usr_marketplace_system",
    });
    availableQuantity = 1;
    await services.reconcileInventoryCapacity("inv_capacity");
    expect(await services.loadListingState("lst_capacity")).toMatchObject({
      status: "active",
      pauseReason: null,
      feeLocks: original.feeLocks,
      quantityCap: 1,
      priceAmount: "20.00",
    });
    const recoveredCount = allEvents.length;
    await services.reconcileInventoryCapacity("inv_capacity");
    expect(allEvents).toHaveLength(recoveredCount);
  });
});

describe("issue-5258-marketplace-ac2 Listing Evidence description pre-check", () => {
  function createFixture() {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const putObject = vi.fn();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }
        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }
        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: {
        resolveListingTerms: vi.fn(async ({ amount, accountId }) => ({
          accountId,
          accountType: "business" as const,
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "1.00",
          sellerNetUnitAmount: "19.00",
          scheduleId: "cts_default",
          agreementId: null,
          resolvedAt: "2026-04-17T00:00:00.000Z",
        })),
      } as never,
      listingPhotoStorage: { getObject: vi.fn(), putObject },
    });
    const createParams = {
      accountId: "acc_seller" as never,
      inventoryItemId: "inv_1",
      priceAmount: "20.00",
      priceCurrencyCode: "USD",
      quantityCap: 1,
      listingIdOverride: "lst_alt" as never,
    };
    return { allEvents, putObject, services, createParams };
  }

  const upload = (altText: string) => ({
    body: new Uint8Array([1, 2, 3]),
    contentType: "image/png",
    originalFilename: "front.png",
    altText,
  });

  it("rejects an unsafe description before image work, storing and appending nothing", async () => {
    const { allEvents, putObject, services, createParams } = createFixture();

    await expect(
      services.createListing(
        listingTestCommand("listing.create", {
          ...createParams,
          listingPhotoUploads: [upload("Front javascript:alert(1)")],
        }),
        context,
      ),
    ).rejects.toMatchObject({ name: "AuthoredTextRejectedError", code: "text_unsafe_link" });
    expect(putObject).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(0);
  });

  it("rejects an unsafe replacement description before image work", async () => {
    const { allEvents, putObject, services, createParams } = createFixture();
    await services.createListing(listingTestCommand("listing.create", createParams), context);
    await services.commandHandler({
      streamId: "marketplace.listing-lst_alt",
      command: { type: "AddListingPhotos", photos: [listingPhoto] as never },
      context,
    });
    const eventCount = allEvents.length;

    await expect(
      services.replaceListingPhoto(
        { accountId: "acc_seller", listingId: "lst_alt", replacedPhotoId: "lpho_1", upload: upload("Back \u0000") },
        context,
      ),
    ).rejects.toMatchObject({ name: "AuthoredTextRejectedError", code: "text_control_character" });
    expect(putObject).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(eventCount);
  });
});

describe("inventory capacity recovery revision races", () => {
  function probeFixture(quantity: number) {
    const memory = createInMemoryEventStore();
    let available = quantity;
    let hook: { eventType: string; run: () => Promise<void> } | undefined;
    const eventStore: EventStore = {
      ...memory.eventStore,
      appendToStreams: async (inputs) => {
        const current = hook;
        if (current && inputs.some((i) => i.events.some((e) => e.eventType === current.eventType))) {
          hook = undefined;
          await current.run();
        }
        return memory.eventStore.appendToStreams!(inputs);
      },
    };
    const services = createMarketplaceListingRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM marketplace_supply_items AS item"))
            return {
              rows: [
                {
                  item_id: "inv_probe",
                  account_id: "acc_seller",
                  catalog_catalog_item_id: "cat_1",
                  product_id: "cat_1::",
                  item_title: "Probe Card",
                  selected_options: [],
                  product_measure_snapshot: productMeasureSnapshot,
                  storage_location_name: "Main",
                  ship_from_code: "CHI",
                  ship_from_address: shipFromAddress,
                  available_quantity: available,
                },
              ],
            };
          return { rows: [] };
        }),
      } as never,
      listingEvidencePolicyEvaluator: {
        evaluate: async (facts) =>
          evaluateListingEvidencePolicy(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, facts, {
            policyId: null,
            policyVersion: null,
            effectiveFrom: null,
            effectiveUntil: null,
          }),
      },
      commercialTermsResolver: {
        resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => ({
          accountId,
          accountType: "business",
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "0.50",
          sellerNetUnitAmount: "9.50",
          scheduleId: "cts_test",
          agreementId: null,
          resolvedAt: "2026-10-28T00:00:00.000Z",
        }),
      } as never,
    });
    const create = async (listingId: string) => {
      await services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_probe",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: listingId as never,
        }),
        context,
      );
      await services.publishListing(
        listingTestCommand("listing.publish", { accountId: "acc_seller", listingId }),
        context,
      );
    };
    const sellerEdit = (listingId: string) =>
      services.updateListingPurchaseLimits(
        listingTestCommand("listing.update-purchase-limits", {
          accountId: "acc_seller",
          listingId,
          purchaseLimits: { maxUnitsPerOrder: 1 },
        }),
        context,
      );
    return {
      services,
      create,
      sellerEdit,
      setAvailable: (value: number) => {
        available = value;
      },
      on: (eventType: string, run: () => Promise<void>) => {
        hook = { eventType, run };
      },
      activeTotal: async (ids: readonly string[]) =>
        (await Promise.all(ids.map((id) => services.loadListingState(id))))
          .filter((s) => s.status === "active")
          .reduce((sum, s) => sum + s.quantityCap, 0),
    };
  }

  it("PROBE-F1: a seller edit racing a shortage pause must not leave active caps above available", async () => {
    const f = probeFixture(2);
    await f.create("lst_probe_a");
    await f.create("lst_probe_b");
    f.setAvailable(1);
    // Reverse registry order pauses lst_probe_b first; the seller edits it just before that append.
    f.on("marketplace.listing.paused", () => f.sellerEdit("lst_probe_b").then(() => undefined));
    await f.services.reconcileInventoryCapacity("inv_probe");
    expect(await f.activeTotal(["lst_probe_a", "lst_probe_b"])).toBeLessThanOrEqual(1);
  });

  it("does not decide a change again when nobody knows whether it was stored", async () => {
    const f = probeFixture(1);
    f.on("marketplace.listing.published", async () => {
      f.setAvailable(0);
      throw await lostCommitAnswer();
    });
    // Deciding again would refuse the change for want of stock, although it may be stored.
    await expect(f.create("lst_probe_u")).rejects.toSatisfy(isPgCommitOutcomeUnknown);
  });

  it("PROBE-F2: a seller edit racing recovery must not strand an unblocked capacity pause with capacity available", async () => {
    const f = probeFixture(1);
    await f.create("lst_probe_r");
    f.setAvailable(0);
    await f.services.reconcileInventoryCapacity("inv_probe");
    f.setAvailable(1);
    f.on("marketplace.listing.published", () => f.sellerEdit("lst_probe_r").then(() => undefined));
    // The release callback runs exactly once; no further Inventory event follows in this scenario.
    await f.services.reconcileInventoryCapacity("inv_probe");
    const state = await f.services.loadListingState("lst_probe_r");
    expect({ status: state.status, block: state.inventoryCapacityRecoveryBlock }).not.toEqual({
      status: "paused",
      block: null,
    });
  });
});

/** Inventory's answer for a raw item the account owns, for fixtures whose subject is not Graded Item Details. */
const rawInventoryItem = { resolve: async () => recordedInventoryItem() };

type InventoryCurrentItemAnswer = Awaited<
  ReturnType<
    NonNullable<Parameters<typeof createMarketplaceListingRuntime>[0]["inventoryCurrentItemAuthority"]>["resolve"]
  >
>;

/** Inventory's current record for the item a snapshot fixture describes, so that snapshot matches it. */
function inventoryRecording(
  snapshot: Readonly<{
    catalogItemId: string;
    productId: string;
    storageLocationId: string;
    storageLocationName: string;
    shipFromCode: string;
    shipFromAddress: typeof shipFromAddress;
    totalQuantity: number;
    availableQuantity?: number;
    acquisitionCostAmount: string | null;
  }>,
  changes: Partial<NonNullable<InventoryCurrentItemAnswer>> = {},
) {
  return {
    resolve: vi.fn(
      async (): Promise<InventoryCurrentItemAnswer> => ({
        catalogItemId: snapshot.catalogItemId,
        productId: snapshot.productId,
        storageLocation: {
          storageLocationId: snapshot.storageLocationId,
          name: snapshot.storageLocationName,
          shipFromCode: snapshot.shipFromCode,
          shipFromAddress: snapshot.shipFromAddress,
          status: "active",
        },
        totalQuantity: snapshot.totalQuantity,
        availableQuantity: snapshot.availableQuantity ?? snapshot.totalQuantity,
        acquisitionCostAmount: snapshot.acquisitionCostAmount,
        acquisitionCostCurrencyCode: null,
        ...changes,
      }),
    ),
  };
}

describe("native Listing creation requires a resolved shipping measure", () => {
  function createFixture(memory = createInMemoryEventStore()) {
    let measure: typeof productMeasureSnapshot | null = null;
    const resolveListingTerms = vi.fn(async ({ amount, accountId }) => ({
      accountId,
      accountType: "business" as const,
      basisAmount: amount,
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "19.00",
      scheduleId: "cts_default",
      agreementId: null,
      resolvedAt: "2026-04-17T00:00:00.000Z",
    }));
    const putObject = vi.fn();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("INSERT INTO marketplace_supply_locations"))
          return { rows: [{ storage_location_id: "loc_1" }] };
        if (sql.includes("INSERT INTO marketplace_supply_items")) return { rows: [{ item_id: "inv_1" }] };
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: measure,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }
        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }
        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: { resolveListingTerms } as never,
      inventoryItemGradedCardAuthority: rawInventoryItem,
      inventoryCurrentItemAuthority: inventoryRecording(inventorySnapshot),
      listingPhotoStorage: { getObject: vi.fn(), putObject },
    });
    return {
      ...memory,
      services,
      resolveListingTerms,
      putObject,
      /** The supply mirror applies the measure, as it does once Catalog publishes one for the Product. */
      resolveMeasure: () => {
        measure = productMeasureSnapshot;
      },
    };
  }

  const createParams = {
    accountId: "acc_seller" as never,
    inventoryItemId: "inv_1",
    priceAmount: "20.00",
    priceCurrencyCode: "USD",
    quantityCap: 1,
  };
  const inventorySnapshot = {
    ...createParams,
    catalogItemId: "cat_1",
    productId: "cat_1::",
    selectedOptions: [],
    storageLocationId: "loc_1",
    storageLocationName: "North shelf",
    shipFromCode: "CHI",
    shipFromAddress,
    totalQuantity: 2,
    acquisitionCostAmount: null,
  };
  type Services = ReturnType<typeof createFixture>["services"];
  /** Each entry builds one request and returns the call that sends it, so a retry repeats the same attempt. */
  const creators = {
    createListing: (services: Services) => {
      const command = listingTestCommand("listing.create", createParams);
      return () => services.createListing(command, context);
    },
    createListingFromInventorySnapshot: (services: Services) => {
      const command = listingTestCommand("listing.create", inventorySnapshot);
      return () => services.createListingFromInventorySnapshot(command, context);
    },
    createBatchDraftListingFromInventorySnapshot: (services: Services) => () =>
      services.createBatchDraftListingFromInventorySnapshot(
        {
          ...inventorySnapshot,
          importBatchId: "imb_1",
          importRowId: "imr_1",
          listingIdOverride: "lst_batch_measure" as never,
        },
        context,
      ),
  };
  const createdEvents = (events: readonly StoredEvent[]) =>
    events.filter((event) => event.eventType === "marketplace.listing.created");
  const refusal = {
    name: "MarketplaceListingDomainError",
    code: "shipping-measure-missing",
    message: "Listings require a resolved shipping measure before creation.",
  };

  it.each(Object.keys(creators) as (keyof typeof creators)[])(
    "refuses %s before any fee quote or append, then creates the draft on the same attempt",
    async (creator) => {
      const { allEvents, services, resolveListingTerms, resolveMeasure } = createFixture();
      const create = creators[creator](services);

      await expect(create()).rejects.toMatchObject(refusal);
      expect(resolveListingTerms).not.toHaveBeenCalled();
      expect(allEvents).toHaveLength(0);

      resolveMeasure();
      const created = await create();
      expect(created.version).toBe(1);
      expect(createdEvents(allEvents).map((event) => event.payload)).toMatchObject([
        { listingId: created.listingId, productMeasureSnapshot },
      ]);
      await expect(services.loadListingState(created.listingId)).resolves.toMatchObject({
        status: "draft",
        productMeasureSnapshot,
      });
    },
  );

  it("refuses before any photo work, storing and appending nothing", async () => {
    const { allEvents, services, resolveListingTerms, putObject } = createFixture();

    await expect(
      services.createListing(
        listingTestCommand("listing.create", {
          ...createParams,
          listingPhotoUploads: [
            { body: new Uint8Array([1, 2, 3]), contentType: "image/png", originalFilename: "front.png", altText: null },
          ],
        }),
        context,
      ),
    ).rejects.toMatchObject(refusal);
    expect(putObject).not.toHaveBeenCalled();
    expect(resolveListingTerms).not.toHaveBeenCalled();
    expect(allEvents).toHaveLength(0);
  });

  it.each(["createListing", "createListingFromInventorySnapshot"] as const)(
    "starts no photo in %s once nobody waits for the answer",
    async (create) => {
      const { allEvents, services, resolveMeasure, putObject } = createFixture();
      resolveMeasure();
      const photos = {
        listingPhotoUploads: [
          { body: new Uint8Array([1, 2, 3]), contentType: "image/png", originalFilename: "front.png", altText: null },
        ],
        signal: AbortSignal.abort(),
      };

      await expect(
        create === "createListing"
          ? services.createListing(listingTestCommand("listing.create", { ...createParams, ...photos }), context)
          : services.createListingFromInventorySnapshot(
              listingTestCommand("listing.create", { ...inventorySnapshot, ...photos }),
              context,
            ),
      ).rejects.toMatchObject({ name: "ListingPhotosTooSlowError" });
      expect(putObject).not.toHaveBeenCalled();
      expect(createdEvents(allEvents)).toHaveLength(0);
    },
  );

  it("creates a channel-only Listing for supply without a shipping measure", async () => {
    const { allEvents, services, resolveListingTerms } = createFixture();

    const created = await services.createListing(
      listingTestCommand("listing.create", { ...createParams, publicationScope: "channel-only" as const }),
      context,
    );

    expect(created.state).toMatchObject({ publicationScope: "channel-only", productMeasureSnapshot: null });
    expect(resolveListingTerms).not.toHaveBeenCalled();
    expect(createdEvents(allEvents)).toHaveLength(1);
  });

  it("rejects publication of a stored draft that lacks a resolved shipping measure", async () => {
    const source = createFixture();
    source.resolveMeasure();
    await source.services.createListing(
      listingTestCommand("listing.create", { ...createParams, listingIdOverride: "lst_missing_measure" as never }),
      context,
    );
    const stored = createdEvents(source.allEvents)[0]!;
    // The same creation fact as it was stored before native creation required a measure.
    const { eventStore, services } = createFixture();
    await eventStore.appendToStream({
      streamId: stored.streamId,
      expectedVersion: 0,
      context,
      events: [{ eventType: stored.eventType, payload: { ...stored.payload, productMeasureSnapshot: null } }],
    });

    await expect(services.loadListingState("lst_missing_measure")).resolves.toMatchObject({
      status: "draft",
      productMeasureSnapshot: null,
    });
    await expect(
      services.publishListing(
        listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: "lst_missing_measure" }),
        context,
      ),
    ).rejects.toThrow("Listings require a resolved shipping measure before publication.");
  });
});

describe("an inventory snapshot changes only supply mirror rows its account owns", () => {
  const LOCATION_WRITE = "INSERT INTO marketplace_supply_locations";
  const ITEM_WRITE = "INSERT INTO marketplace_supply_items";
  const ITEM_OWNED = "SELECT item_id FROM marketplace_supply_items WHERE item_id = $1 AND account_id = $2";

  /** `refused` names the mirror write that finds its row under another account and so returns no row. */
  function createFixture(refused: "location" | "item" | null) {
    const memory = createInMemoryEventStore();
    const resolveListingTerms = vi.fn(async ({ amount, accountId }) => ({
      accountId,
      accountType: "business" as const,
      basisAmount: amount,
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "19.00",
      scheduleId: "cts_default",
      agreementId: null,
      resolvedAt: "2026-04-17T00:00:00.000Z",
    }));
    const statements: string[] = [];
    const db = {
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if (sql.includes(LOCATION_WRITE)) {
          return { rows: refused === "location" ? [] : [{ storage_location_id: "loc_1" }] };
        }
        if (sql.includes(ITEM_WRITE)) return { rows: refused === "item" ? [] : [{ item_id: "inv_1" }] };
        if (sql === ITEM_OWNED) return { rows: [] };
        if (sql.includes("FROM marketplace_supply_items AS item")) {
          return {
            rows: [
              {
                item_id: "inv_1",
                account_id: "acc_seller",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::",
                item_title: "Charizard",
                item_subtitle: null,
                selected_options: [],
                product_summary: null,
                product_measure_snapshot: productMeasureSnapshot,
                storage_location_name: "North shelf",
                ship_from_code: "CHI",
                ship_from_address: shipFromAddress,
                available_quantity: 2,
              },
            ],
          };
        }
        if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
          return { rows: [{ quantity_cap: "0" }] };
        }
        if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
        throw new Error(`Unexpected query in test: ${sql}`);
      }),
    };
    const services = createMarketplaceListingRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      commercialTermsResolver: { resolveListingTerms } as never,
      inventoryItemGradedCardAuthority: rawInventoryItem,
      inventoryCurrentItemAuthority: inventoryRecording(snapshot),
    });
    return { ...memory, services, resolveListingTerms, statements };
  }

  const snapshot = {
    accountId: "acc_seller" as never,
    inventoryItemId: "inv_1",
    priceAmount: "20.00",
    priceCurrencyCode: "USD",
    quantityCap: 1,
    catalogItemId: "cat_1",
    productId: "cat_1::",
    selectedOptions: [],
    storageLocationId: "loc_1",
    storageLocationName: "North shelf",
    shipFromCode: "CHI",
    shipFromAddress,
    totalQuantity: 2,
    acquisitionCostAmount: null,
  };
  type Services = ReturnType<typeof createFixture>["services"];
  const creators = {
    createListingFromInventorySnapshot: (services: Services) =>
      services.createListingFromInventorySnapshot(listingTestCommand("listing.create", snapshot), context),
    createBatchDraftListingFromInventorySnapshot: (services: Services) =>
      services.createBatchDraftListingFromInventorySnapshot(
        { ...snapshot, importBatchId: "imb_1", importRowId: "imr_1", listingIdOverride: "lst_batch_owned" as never },
        context,
      ),
  };
  const creatorNames = Object.keys(creators) as (keyof typeof creators)[];
  const notFound = {
    name: "MarketplaceListingDomainError",
    code: "inventory-item-not-found",
    message: "Inventory item not found.",
  };
  const written = (statements: readonly string[], write: string) => statements.filter((sql) => sql.includes(write));

  it.each(creatorNames)(
    "%s stops at a storage location row another account owns, before the item write, any fee quote or append",
    async (creator) => {
      const { allEvents, services, resolveListingTerms, statements } = createFixture("location");

      await expect(creators[creator](services)).rejects.toMatchObject(notFound);

      expect(written(statements, LOCATION_WRITE)).toHaveLength(1);
      expect(written(statements, ITEM_WRITE)).toHaveLength(0);
      expect(statements).toHaveLength(1);
      expect(resolveListingTerms).not.toHaveBeenCalled();
      expect(allEvents).toHaveLength(0);
    },
  );

  it.each(creatorNames)(
    "%s stops at an inventory item row another account owns, before any fee quote or append",
    async (creator) => {
      const { allEvents, services, resolveListingTerms, statements } = createFixture("item");

      await expect(creators[creator](services)).rejects.toMatchObject(notFound);

      // An item write that changes nothing asks whose row stands there before it refuses.
      expect(statements).toHaveLength(3);
      expect(statements[0]).toContain(LOCATION_WRITE);
      expect(statements[1]).toContain(ITEM_WRITE);
      expect(statements[2]).toBe(ITEM_OWNED);
      expect(resolveListingTerms).not.toHaveBeenCalled();
      expect(allEvents).toHaveLength(0);
    },
  );

  it.each(creatorNames)("%s creates the Listing when both rows belong to the account or are new", async (creator) => {
    const { allEvents, services, statements } = createFixture(null);

    await expect(creators[creator](services)).resolves.toMatchObject({ version: 1 });

    expect(allEvents.filter((event) => event.eventType === "marketplace.listing.created")).toHaveLength(1);
    // Each write changes an existing row only under the account of the snapshot, and reports whether it wrote.
    const [location] = written(statements, LOCATION_WRITE);
    const [item] = written(statements, ITEM_WRITE);
    expect(location).toMatch(
      /ON CONFLICT \(storage_location_id\) DO UPDATE SET[\s\S]+WHERE marketplace_supply_locations\.account_id = EXCLUDED\.account_id\s+RETURNING storage_location_id$/,
    );
    expect(item).toMatch(
      /ON CONFLICT \(item_id\) DO UPDATE SET[\s\S]+WHERE marketplace_supply_items\.account_id = EXCLUDED\.account_id\s+AND marketplace_supply_items\.last_stream_version < EXCLUDED\.last_stream_version\s+RETURNING item_id$/,
    );
    // No update can move a row to another account, and a quantity never moves without its version.
    for (const write of [location, item]) expect(write).not.toMatch(/^\s*account_id = /m);
    expect(item).toMatch(/DO UPDATE SET[\s\S]*last_stream_version = EXCLUDED\.last_stream_version/);
  });
});

/** The launch value keys a Certificate Number Format on the PSA Grading Company Option and none on ACE. */
const launchPsaRule = LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules.find(
  (rule) => rule.ruleId === "certificate-format-psa",
)!;
const psaOption = launchPsaRule.selector.options[0]!;
const aceOption = { dimensionId: psaOption.dimensionId, optionId: "chc_seed_grading_company_ace" };
const cgcOption = { dimensionId: psaOption.dimensionId, optionId: "chc_seed_grading_company_cgc" };

describe("a snapshot create takes Graded Item Details and the selection from Inventory, not from the request", () => {
  const LOCATION_WRITE = "INSERT INTO marketplace_supply_locations";
  const ITEM_WRITE = "INSERT INTO marketplace_supply_items";
  const psa = {
    gradingCompany: "PSA",
    grade: "10",
    certificationNumber: "12345678",
    population: null,
    conditionDescriptors: ["Gem Mint"],
  };
  const bgs = {
    gradingCompany: "BGS",
    grade: "9.5",
    certificationNumber: "87654321",
    population: null,
    conditionDescriptors: [],
  };
  type InventoryAnswer = RecordedInventoryItem | null;

  /** `inventory` is what the host port answers; the fake mirror row reads back what the item write stored. */
  function createFixture(
    inventory: "absent" | (() => Promise<InventoryAnswer>),
    current: Partial<NonNullable<InventoryCurrentItemAnswer>> = {},
    currentPort: "present" | "absent" = "present",
  ) {
    const memory = createInMemoryEventStore();
    const order: string[] = [];
    const itemWrites: unknown[] = [];
    const selectionWrites: unknown[] = [];
    const resolveListingTerms = vi.fn(async ({ amount, accountId }) => ({
      accountId,
      accountType: "business" as const,
      basisAmount: amount,
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "19.00",
      scheduleId: "cts_default",
      agreementId: null,
      resolvedAt: "2026-04-17T00:00:00.000Z",
    }));
    const evaluate = vi.fn(async (facts: Parameters<typeof evaluateListingEvidencePolicy>[1]) =>
      evaluateListingEvidencePolicy(LISTING_EVIDENCE_LAUNCH_POLICY_VALUE, facts, {
        policyId: null,
        policyVersion: null,
        effectiveFrom: null,
        effectiveUntil: null,
      }),
    );
    const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes(LOCATION_WRITE)) {
        order.push("location write");
        return { rows: [{ storage_location_id: "loc_1" }] };
      }
      if (sql.includes(ITEM_WRITE)) {
        order.push("item write");
        itemWrites.push(values[5]);
        selectionWrites.push(values[4]);
        return { rows: [{ item_id: "inv_1" }] };
      }
      if (sql.includes("FROM marketplace_supply_items AS item")) {
        const stored = itemWrites.at(-1);
        const storedSelection = selectionWrites.at(-1);
        return {
          rows: [
            {
              item_id: "inv_1",
              account_id: "acc_seller",
              catalog_catalog_item_id: "cat_1",
              product_id: "cat_1::",
              item_title: "Charizard",
              item_subtitle: null,
              selected_options: typeof storedSelection === "string" ? JSON.parse(storedSelection) : null,
              product_summary: null,
              product_measure_snapshot: productMeasureSnapshot,
              graded_card: typeof stored === "string" ? JSON.parse(stored) : null,
              storage_location_name: "North shelf",
              ship_from_code: "CHI",
              ship_from_address: shipFromAddress,
              available_quantity: 2,
            },
          ],
        };
      }
      if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
        return { rows: [{ quantity_cap: "0" }] };
      }
      if (sql.includes("FROM marketplace_catalog_items") || sql.includes("FROM marketplace_account_pages")) {
        return { rows: [] };
      }
      if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
      throw new Error(`Unexpected query in test: ${sql}`);
    });
    const resolve = vi.fn(async (_input: Readonly<{ accountId: string; inventoryItemId: string }>) => {
      order.push("inventory read");
      if (inventory === "absent") throw new Error("The absent port cannot be asked.");
      return inventory();
    });
    const currentAuthority = inventoryRecording(snapshot, current);
    const services = createMarketplaceListingRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query } as never,
      commercialTermsResolver: { resolveListingTerms } as never,
      listingEvidencePolicyEvaluator: { evaluate },
      ...(inventory === "absent"
        ? {}
        : {
            inventoryItemGradedCardAuthority: { resolve },
            ...(currentPort === "absent" ? {} : { inventoryCurrentItemAuthority: currentAuthority }),
          }),
    });
    return {
      ...memory,
      services,
      resolveListingTerms,
      evaluate,
      query,
      resolve,
      currentAuthority,
      order,
      itemWrites,
      selectionWrites,
    };
  }

  const snapshot = {
    accountId: "acc_seller" as never,
    inventoryItemId: "inv_1",
    priceAmount: "20.00",
    priceCurrencyCode: "USD",
    quantityCap: 1,
    catalogItemId: "cat_1",
    productId: "cat_1::",
    selectedOptions: [],
    storageLocationId: "loc_1",
    storageLocationName: "North shelf",
    shipFromCode: "CHI",
    shipFromAddress,
    totalQuantity: 2,
    acquisitionCostAmount: null,
  };
  const notFound = {
    name: "MarketplaceListingDomainError",
    code: "inventory-item-not-found",
    message: "Inventory item not found.",
  };
  const unavailable = { name: "Error", code: undefined, message: "Inventory graded item details are unavailable." };

  it.each([
    { label: "graded for an item Inventory holds as raw", requested: psa, recorded: null },
    { label: "raw for an item Inventory holds as graded", requested: null, recorded: psa },
    { label: "nothing for an item Inventory holds as graded", requested: undefined, recorded: psa },
    { label: "another company, grade and certificate", requested: bgs, recorded: psa },
  ])(
    "writes the details Inventory holds to the supply mirror and the Listing when the request says $label",
    async ({ requested, recorded }) => {
      const f = createFixture(async () => recordedInventoryItem({ gradedCard: recorded }));

      const created = await f.services.createListingFromInventorySnapshot(
        listingTestCommand("listing.create", {
          ...snapshot,
          ...(requested === undefined ? {} : { gradedCard: requested }),
        }),
        context,
      );

      expect(f.resolve).toHaveBeenCalledTimes(1);
      expect(f.resolve).toHaveBeenCalledWith({ accountId: "acc_seller", inventoryItemId: "inv_1" });
      // Inventory is asked before either mirror write.
      expect(f.order).toEqual(["inventory read", "location write", "item write"]);
      expect(f.itemWrites).toEqual([recorded === null ? null : JSON.stringify(recorded)]);
      const listingCreated = f.allEvents.filter((event) => event.eventType === "marketplace.listing.created");
      expect(listingCreated.map((event) => event.payload.gradedCard)).toEqual([recorded]);
      expect(created.state.gradedCard).toEqual(recorded);
      expect(f.evaluate.mock.calls.map(([facts]) => facts.gradedItem)).toEqual([recorded !== null]);
    },
  );

  const requestedSelections = (["native", "channel-only"] as const).flatMap((publicationScope) => [
    { publicationScope, label: "no selection", requested: [] },
    { publicationScope, label: "the ACE Option", requested: [aceOption] },
  ]);
  const createdSelections = (events: readonly StoredEvent[]) =>
    events
      .filter((event) => event.eventType === "marketplace.listing.created")
      .map((event) => event.payload.selectedOptions);

  it.each(requestedSelections)(
    "refuses a $publicationScope Listing whose PSA certificate breaks the launch format when the request sends $label",
    async ({ publicationScope, requested }) => {
      const f = createFixture(async () =>
        recordedInventoryItem({
          gradedCard: { ...psa, certificationNumber: "1234567" },
          selectedOptions: [psaOption],
        }),
      );

      await expect(
        f.services.createListingFromInventorySnapshot(
          listingTestCommand("listing.create", { ...snapshot, selectedOptions: requested, publicationScope }),
          context,
        ),
      ).rejects.toThrow("PSA certification numbers must use 8 to 10 digits.");

      // The mirror row holds the selection Inventory recorded, and that row is what the policy is asked about.
      expect(f.selectionWrites).toEqual([JSON.stringify([psaOption])]);
      expect(f.evaluate.mock.calls.map(([facts]) => facts.selectedOptions)).toEqual([[psaOption]]);
      expect(f.allEvents).toHaveLength(0);
    },
  );

  it.each(requestedSelections)(
    "creates a $publicationScope Listing on the selection Inventory holds when the request sends $label",
    async ({ publicationScope, requested }) => {
      const f = createFixture(async () => recordedInventoryItem({ gradedCard: psa, selectedOptions: [psaOption] }));

      const created = await f.services.createListingFromInventorySnapshot(
        listingTestCommand("listing.create", { ...snapshot, selectedOptions: requested, publicationScope }),
        context,
      );

      expect(f.selectionWrites).toEqual([JSON.stringify([psaOption])]);
      expect(f.evaluate.mock.calls.map(([facts]) => facts.selectedOptions)).toEqual([[psaOption]]);
      expect(createdSelections(f.allEvents)).toEqual([[psaOption]]);
      expect(created.state).toMatchObject({ publicationScope, selectedOptions: [psaOption], gradedCard: psa });
    },
  );

  it("writes an empty selection for an item Inventory recorded without one, whatever the request selects", async () => {
    const f = createFixture(async () => recordedInventoryItem());

    await f.services.createListingFromInventorySnapshot(
      listingTestCommand("listing.create", { ...snapshot, selectedOptions: [psaOption] }),
      context,
    );

    expect(f.selectionWrites).toEqual(["[]"]);
    expect(createdSelections(f.allEvents)).toEqual([[]]);
  });

  it.each([
    {
      label: "Inventory does not hold the item for the account",
      inventory: async () => null,
      refusal: notFound,
      asked: 1,
    },
    { label: "no Inventory authority is wired", inventory: "absent" as const, refusal: unavailable, asked: 0 },
    {
      label: "the Inventory read fails",
      inventory: async () => {
        throw new Error("inventory database password=secret");
      },
      refusal: unavailable,
      asked: 1,
    },
  ])("refuses when $label, before any supply write, fee quote or append", async ({ inventory, refusal, asked }) => {
    const f = createFixture(inventory);

    const failure: unknown = await f.services
      .createListingFromInventorySnapshot(
        listingTestCommand("listing.create", { ...snapshot, gradedCard: psa }),
        context,
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const { name, message, code } = failure as Error & { code?: string };
    expect({ name, message, code }).toEqual(refusal);
    expect(f.resolve).toHaveBeenCalledTimes(asked);
    expect(f.query).not.toHaveBeenCalled();
    expect(f.resolveListingTerms).not.toHaveBeenCalled();
    expect(f.evaluate).not.toHaveBeenCalled();
    expect(f.allEvents).toHaveLength(0);
  });

  const otherAddress = { ...shipFromAddress, line1: "9 Other St" };
  it.each([
    { label: "another Catalog Item", current: { catalogItemId: "cat_2" } },
    { label: "another Product", current: { productId: "cat_1::finish:foil" } },
    {
      label: "another storage location",
      current: {
        storageLocation: {
          storageLocationId: "loc_2",
          name: "North shelf",
          shipFromCode: "CHI",
          shipFromAddress,
          status: "active" as const,
        },
      },
    },
    {
      label: "a retired storage location",
      current: {
        storageLocation: {
          storageLocationId: "loc_1",
          name: "North shelf",
          shipFromCode: "CHI",
          shipFromAddress,
          status: "retired" as const,
        },
      },
    },
    { label: "another total quantity", current: { totalQuantity: 5, availableQuantity: 5 } },
    { label: "another available quantity", current: { availableQuantity: 1 }, request: { availableQuantity: 2 } },
  ])(
    "refuses a snapshot when Inventory records $label, before any supply write or append",
    async ({ current, request }) => {
      const f = createFixture(async () => recordedInventoryItem(), current);

      await expect(
        f.services.createListingFromInventorySnapshot(
          listingTestCommand("listing.create", { ...snapshot, ...request }),
          context,
        ),
      ).rejects.toMatchObject({ name: "MarketplaceListingRequestError", code: "inventory-snapshot-invalid" });

      expect(f.currentAuthority.resolve).toHaveBeenCalledWith(
        { accountId: "acc_seller", inventoryItemId: "inv_1" },
        context,
      );
      expect(f.query).not.toHaveBeenCalled();
      expect(f.resolveListingTerms).not.toHaveBeenCalled();
      expect(f.allEvents).toHaveLength(0);
    },
  );

  it("writes the location name, ship-from details and acquisition cost Inventory records, not the request's", async () => {
    const cost = { acquisitionCostAmount: "4.50", acquisitionCostCurrencyCode: "USD" };
    const f = createFixture(async () => recordedInventoryItem(cost), {
      storageLocation: {
        storageLocationId: "loc_1",
        name: "Back room",
        shipFromCode: "NYC",
        shipFromAddress: otherAddress,
        status: "active",
      },
      ...cost,
    });

    await f.services.createListingFromInventorySnapshot(
      listingTestCommand("listing.create", { ...snapshot, acquisitionCostAmount: "99.00" }),
      context,
    );

    const writes = (marker: string) =>
      f.query.mock.calls.filter(([sql]) => sql.includes(marker)).map(([, values]) => values);
    expect(writes(LOCATION_WRITE)).toEqual([
      ["loc_1", "acc_seller", "Back room", "NYC", JSON.stringify(parseShipFromAddressSnapshot(otherAddress))],
    ]);
    expect(writes(ITEM_WRITE).map((values) => values?.slice(6))).toEqual([["loc_1", 2, "4.50", "USD", 1]]);
  });

  it("answers a same-key retry with the Listing it created after Inventory's record has changed", async () => {
    const f = createFixture(async () => recordedInventoryItem());
    const command = listingTestCommand("listing.create", snapshot);
    const created = await f.services.createListingFromInventorySnapshot(command, context);
    const committed = f.allEvents.length;
    const queried = f.query.mock.calls.length;
    // An order now holds a unit and the location was retired; neither may turn the retry into a refusal.
    const recorded = (await f.currentAuthority.resolve())!;
    f.currentAuthority.resolve.mockResolvedValue({
      ...recorded,
      availableQuantity: 1,
      storageLocation: { ...recorded.storageLocation, status: "retired" },
    });
    f.currentAuthority.resolve.mockClear();

    const retried = await f.services.createListingFromInventorySnapshot(command, context);

    expect(retried).toMatchObject({ listingId: created.listingId, version: created.version });
    expect(f.allEvents).toHaveLength(committed);
    expect(f.currentAuthority.resolve).not.toHaveBeenCalled();
    expect(f.query.mock.calls.slice(queried).filter(([sql]) => sql.includes("INSERT INTO"))).toEqual([]);
  });

  it("keeps the snapshot create closed when only Inventory's current item port is absent", async () => {
    const f = createFixture(async () => recordedInventoryItem(), {}, "absent");

    await expect(
      f.services.createListingFromInventorySnapshot(listingTestCommand("listing.create", snapshot), context),
    ).rejects.toThrow("Inventory item details are unavailable.");

    expect(f.query).not.toHaveBeenCalled();
    expect(f.resolveListingTerms).not.toHaveBeenCalled();
    expect(f.allEvents).toHaveLength(0);
  });

  it("asks the authority the Marketplace services were given", async () => {
    const { createMarketplaceServices } = await import("../../../support/runtime-support/services");
    const resolve = vi.fn(async (_input: Readonly<{ accountId: string; inventoryItemId: string }>) => null);
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const connect = vi.fn(async (): Promise<never> => {
      throw new Error("Unexpected transaction");
    });
    const { listings } = createMarketplaceServices(
      { query, connect },
      { inventoryItemGradedCardAuthority: { resolve } },
    );

    const failure: unknown = await listings
      .createListingFromInventorySnapshot(listingTestCommand("listing.create", snapshot), context)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const { name, message, code } = failure as Error & { code?: string };
    expect({ name, message, code }).toEqual(notFound);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ accountId: "acc_seller", inventoryItemId: "inv_1" });
    // Only the attempt's receipt lookups read the database, before and after the refusal; nothing is written.
    const statements = (query.mock.calls as unknown as [string][]).map(([sql]) => sql.replace(/\s+/g, " ").trim());
    expect(statements.length).toBeGreaterThan(0);
    for (const sql of statements) expect(sql).toMatch(/^SELECT .* FROM event_store_events WHERE stream_id = \$1/);
    expect(connect).not.toHaveBeenCalled();
  });

  const importDraft = {
    ...snapshot,
    selectedOptions: [psaOption],
    importBatchId: "imb_1",
    // Another row's item: this row only added to it.
    importRowId: "imr_2",
    listingIdOverride: "lst_batch_graded" as never,
  };

  it.each([
    ["12345678", "12345678"],
    ["1234567", null],
    [null, null],
  ])(
    "gives the draft of an item its own row made the number Inventory recorded (%j) when it holds the format",
    async (certificationNumber, onDraft) => {
      const f = createFixture(async () =>
        recordedInventoryItem({
          gradedCard: { ...psa, certificationNumber: certificationNumber as never },
          selectedOptions: [psaOption],
        }),
      );
      await expect(
        f.services.createBatchDraftListingFromInventorySnapshot({ ...importDraft, importRowId: "imr_1" }, context),
      ).resolves.toMatchObject({ recordedGradedCard: { ...psa, certificationNumber: onDraft } });
      const [created] = await f.eventStore.readStream({
        streamId: `marketplace.listing-${importDraft.listingIdOverride}`,
      });
      expect(created?.payload.gradedCard).toEqual({ ...psa, certificationNumber: onDraft });
    },
  );

  it.each([
    ["1".repeat(6), false],
    ["1".repeat(7), true],
    ["1".repeat(10), true],
    ["1".repeat(13), true],
    ["1".repeat(14), false],
  ])("takes the CGC number %s from stock and from the seller by the launch format", async (number, holds) => {
    const f = createFixture(async () =>
      recordedInventoryItem({
        gradedCard: { ...psa, gradingCompany: "CGC", certificationNumber: number },
        selectedOptions: [cgcOption],
      }),
    );
    const draft = { ...importDraft, selectedOptions: [cgcOption] };
    await f.services.createBatchDraftListingFromInventorySnapshot({ ...draft, importRowId: "imr_1" }, context);
    const typed = f.services.setListingCertificationNumber(
      listingTestCommand("listing.set-certification-number", {
        listingId: draft.listingIdOverride,
        accountId: "acc_seller",
        certificationNumber: number,
      }),
      context,
    );
    if (holds) await typed;
    else await expect(typed).rejects.toThrow("CGC certification numbers must use 7 to 13 digits.");
    const [created] = await f.eventStore.readStream({ streamId: `marketplace.listing-${draft.listingIdOverride}` });
    expect(created?.payload.gradedCard).toMatchObject({ certificationNumber: holds ? number : null });
  });
  it.each([psa, null])(
    "uses Inventory grading (%j) and the import message selection on the draft",
    async (gradedCard) => {
      const f = createFixture(async () => recordedInventoryItem({ gradedCard, selectedOptions: [aceOption] }));
      const expected = gradedCard && { ...gradedCard, certificationNumber: null };
      await expect(
        f.services.createBatchDraftListingFromInventorySnapshot(importDraft, context),
      ).resolves.toMatchObject({ version: 1 });
      expect(f.resolve).toHaveBeenCalledExactlyOnceWith({ accountId: "acc_seller", inventoryItemId: "inv_1" });
      expect(f.selectionWrites).toEqual([JSON.stringify([psaOption])]);
      // The supply row is shared with the seller's own create path, so it keeps the number Inventory recorded.
      expect(f.itemWrites).toEqual([gradedCard ? JSON.stringify(gradedCard) : null]);
      expect(f.evaluate).toHaveBeenCalledWith(
        expect.objectContaining({ gradedItem: gradedCard !== null, selectedOptions: [psaOption] }),
        expect.any(String),
      );
      const [created] = await f.eventStore.readStream({
        streamId: `marketplace.listing-${importDraft.listingIdOverride}`,
      });
      expect(created).toMatchObject({
        eventType: "marketplace.listing.created",
        payload: { gradedCard: expected, selectedOptions: [psaOption] },
      });
    },
  );

  it("stops import draft creation before writing when the Inventory authority cannot be read", async () => {
    const f = createFixture(async () => {
      throw new Error("Inventory unavailable");
    });
    await expect(f.services.createBatchDraftListingFromInventorySnapshot(importDraft, context)).rejects.toThrow(
      "Inventory graded item details are unavailable.",
    );
    expect(f.query).not.toHaveBeenCalled();
    expect(f.allEvents).toHaveLength(0);
  });

  it("validates the number with active Evidence Policy formats and keeps replay idempotent", async () => {
    const f = createFixture(async () => recordedInventoryItem({ gradedCard: psa, selectedOptions: [psaOption] }));
    await f.services.createBatchDraftListingFromInventorySnapshot(importDraft, context);
    const listingId = importDraft.listingIdOverride;
    const request = (certificationNumber: string) =>
      listingTestCommand("listing.set-certification-number", {
        listingId,
        accountId: "acc_seller",
        certificationNumber,
      });
    await expect(f.services.setListingCertificationNumber(request("123"), context)).rejects.toThrow("8 to 10 digits");
    const valid = request("00123456");
    const response = await f.services.setListingCertificationNumber(valid, context);
    expect(await f.services.setListingCertificationNumber(valid, context)).toEqual(response);
    const events = await f.eventStore.readStream({ streamId: `marketplace.listing-${listingId}` });
    expect(events.map(({ eventType }) => eventType)).toEqual([
      "marketplace.listing.created",
      "marketplace.listing.certification-number-set",
    ]);
    expect(events[1]?.payload).toEqual({ certificationNumber: "00123456" });
  });

  it("answers a repeated send from its own receipt after the seller has corrected the number", async () => {
    const f = createFixture(async () => recordedInventoryItem({ gradedCard: psa, selectedOptions: [psaOption] }));
    await f.services.createBatchDraftListingFromInventorySnapshot(importDraft, context);
    const listingId = importDraft.listingIdOverride;
    const request = (certificationNumber: string) =>
      listingTestCommand("listing.set-certification-number", {
        listingId,
        accountId: "acc_seller",
        certificationNumber,
      });
    await f.services.setListingCertificationNumber(request("00123456"), context);
    const sameNumberAgain = request("00123456");
    const response = await f.services.setListingCertificationNumber(sameNumberAgain, context);
    await f.services.setListingCertificationNumber(request("00876543"), context);

    expect(await f.services.setListingCertificationNumber(sameNumberAgain, context)).toEqual(response);
    const events = await f.eventStore.readStream({ streamId: `marketplace.listing-${listingId}` });
    expect(events.map(({ payload }) => payload.certificationNumber).slice(1)).toEqual([
      "00123456",
      "00123456",
      "00876543",
    ]);
  });

  it("reads the Listing again when it changed while the formats were being resolved", async () => {
    const f = createFixture(async () => recordedInventoryItem({ gradedCard: psa, selectedOptions: [psaOption] }));
    await f.services.createBatchDraftListingFromInventorySnapshot(importDraft, context);
    const listingId = importDraft.listingIdOverride;
    const resolveFormats = f.evaluate.getMockImplementation()!;
    f.evaluate.mockClear();
    f.evaluate.mockImplementationOnce(async (facts) => {
      await f.services.updateListingPurchaseLimits(
        listingTestCommand("listing.update-purchase-limits", {
          accountId: "acc_seller",
          listingId,
          purchaseLimits: { maxUnitsPerOrder: 1 },
        }),
        context,
      );
      return resolveFormats(facts);
    });

    await expect(
      f.services.setListingCertificationNumber(
        listingTestCommand("listing.set-certification-number", {
          listingId,
          accountId: "acc_seller",
          certificationNumber: "00123456",
        }),
        context,
      ),
    ).resolves.toMatchObject({ listingId, version: 3 });
    expect(f.evaluate).toHaveBeenCalledTimes(2);
    const events = await f.eventStore.readStream({ streamId: `marketplace.listing-${listingId}` });
    expect(events.map(({ eventType }) => eventType)).toEqual([
      "marketplace.listing.created",
      "marketplace.listing.purchase-limits-updated",
      "marketplace.listing.certification-number-set",
    ]);
  });

  it("answers from the receipt without deciding again when the same send committed in the meantime", async () => {
    const f = createFixture(async () => recordedInventoryItem({ gradedCard: psa, selectedOptions: [psaOption] }));
    await f.services.createBatchDraftListingFromInventorySnapshot(importDraft, context);
    const listingId = importDraft.listingIdOverride;
    const send = listingTestCommand("listing.set-certification-number", {
      listingId,
      accountId: "acc_seller",
      certificationNumber: "00123456",
    });
    const resolveFormats = f.evaluate.getMockImplementation()!;
    f.evaluate.mockClear();
    f.evaluate.mockImplementationOnce(async (facts) => {
      await f.services.setListingCertificationNumber(send, context);
      return resolveFormats(facts);
    });

    await expect(f.services.setListingCertificationNumber(send, context)).resolves.toMatchObject({
      listingId,
      version: 2,
    });
    expect(f.evaluate).toHaveBeenCalledTimes(2);
    const events = await f.eventStore.readStream({ streamId: `marketplace.listing-${listingId}` });
    expect(events.map(({ eventType }) => eventType)).toEqual([
      "marketplace.listing.created",
      "marketplace.listing.certification-number-set",
    ]);
  });
});

describe("a created Listing takes its Certificate Number Format from the resolved Listing Evidence Policy", () => {
  const tagOption = { dimensionId: psaOption.dimensionId, optionId: "chc_seed_grading_company_tag" };
  /** A document an operator activated: the launch rules plus a format the launch value does not carry. */
  const policyWithAceFormat = {
    ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
    rules: [
      ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules,
      {
        ...launchPsaRule,
        ruleId: "certificate-format-ace",
        selector: { ...launchPsaRule.selector, options: [aceOption] },
        outcome: { ...launchPsaRule.outcome, certificateNumber: { minimumDigits: 5, maximumDigits: 5 } },
      },
    ],
  };
  type Evaluate = (
    facts: Parameters<typeof evaluateListingEvidencePolicy>[1],
  ) => Promise<ReturnType<typeof evaluateListingEvidencePolicy>>;
  const evaluateWith =
    (policy: typeof policyWithAceFormat): Evaluate =>
    async (facts) =>
      evaluateListingEvidencePolicy(policy, facts, {
        policyId: "pol_active",
        policyVersion: 2,
        effectiveFrom: null,
        effectiveUntil: null,
      });
  const unresolvable: Evaluate = async () => {
    throw new Error("policy database password=secret");
  };
  type Supply = Readonly<{
    selectedOptions: readonly Readonly<{ dimensionId: string; optionId: string }>[];
    gradedCard: Readonly<{ gradingCompany: string; grade: string; certificationNumber: string | null }> | null;
  }>;

  /** `evaluator` is the wired policy read; `null` leaves it unwired, so the compiled launch value applies. */
  function createFixture(supply: Supply, evaluator: Evaluate | null) {
    const memory = createInMemoryEventStore();
    const evaluate = vi.fn(evaluator ?? unresolvable);
    const resolveListingTerms = vi.fn(async ({ amount, accountId }) => ({
      accountId,
      accountType: "business" as const,
      basisAmount: amount,
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "19.00",
      scheduleId: "cts_default",
      agreementId: null,
      resolvedAt: "2026-04-17T00:00:00.000Z",
    }));
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM marketplace_supply_items AS item")) {
        return {
          rows: [
            {
              item_id: "inv_1",
              account_id: "acc_seller",
              catalog_catalog_item_id: "cat_1",
              product_id: "cat_1::",
              item_title: "Charizard",
              item_subtitle: null,
              selected_options: supply.selectedOptions,
              product_summary: null,
              product_measure_snapshot: productMeasureSnapshot,
              graded_card: supply.gradedCard && { ...supply.gradedCard, population: null, conditionDescriptors: [] },
              storage_location_name: "North shelf",
              ship_from_code: "CHI",
              ship_from_address: shipFromAddress,
              available_quantity: 2,
            },
          ],
        };
      }
      if (sql.includes("COALESCE(SUM(quantity_cap), 0)::text AS quantity_cap")) {
        return { rows: [{ quantity_cap: "0" }] };
      }
      if (sql.includes("FROM marketplace_catalog_items") || sql.includes("FROM marketplace_account_pages")) {
        return { rows: [] };
      }
      if (sql === LISTINGS_CREATED_FOR_ITEMS_SQL) return { rows: [] };
      throw new Error(`Unexpected query in test: ${sql}`);
    });
    const services = createMarketplaceListingRuntime({
      eventStore: memory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query } as never,
      commercialTermsResolver: { resolveListingTerms } as never,
      inventoryItemGradedCardAuthority: rawInventoryItem,
      ...(evaluator ? { listingEvidencePolicyEvaluator: { evaluate } } : {}),
    });
    const create = (publicationScope: "native" | "channel-only") =>
      services.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_1",
          priceAmount: "20.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          publicationScope,
        }),
        context,
      );
    const created = () => memory.allEvents.filter((event) => event.eventType === "marketplace.listing.created");
    return { create, created, evaluate };
  }

  const graded = (option: typeof psaOption, gradingCompany: string, certificationNumber: string | null): Supply => ({
    selectedOptions: [option],
    gradedCard: { gradingCompany, grade: "Gem Mint 10", certificationNumber },
  });
  const scopes = ["native", "channel-only"] as const;

  it.each(scopes)("refuses a %s Listing whose certificate breaks the resolved policy's format", async (scope) => {
    const f = createFixture(graded(aceOption, "ACE", "1234567"), evaluateWith(policyWithAceFormat));

    await expect(f.create(scope)).rejects.toThrow("ACE certification numbers must use 5 to 5 digits.");

    expect(f.evaluate).toHaveBeenCalledTimes(1);
    expect(f.evaluate.mock.calls[0]![0]).toMatchObject({ gradedItem: true, selectedOptions: [aceOption] });
    expect(f.created()).toHaveLength(0);
  });

  it.each(scopes)("creates a %s Listing whose certificate holds the resolved policy's format", async (scope) => {
    const f = createFixture(graded(aceOption, "ACE", "12345"), evaluateWith(policyWithAceFormat));

    const result = await f.create(scope);

    expect(f.evaluate).toHaveBeenCalledTimes(1);
    expect(f.created().map((event) => event.payload.gradedCard)).toEqual([
      {
        gradingCompany: "ACE",
        grade: "Gem Mint 10",
        certificationNumber: "12345",
        population: null,
        conditionDescriptors: [],
      },
    ]);
    // The format reaches the command only: the requirement snapshot stays native-only and keeps its shape.
    const [{ payload }] = f.created() as [StoredEvent];
    expect(JSON.stringify(payload)).not.toMatch(/certificateNumberFormats|Digits/);
    if (scope === "native") {
      expect(result.state.evidenceRequirements).toMatchObject({
        policyId: "pol_active",
        matchedRuleIds: ["graded-item-views", "certificate-format-ace"],
      });
    } else {
      expect(result.state.evidenceRequirements).toBeNull();
    }
  });

  it.each(scopes)("applies the launch value's formats to a %s Listing where no policy read is wired", async (scope) => {
    await expect(createFixture(graded(psaOption, "PSA", "1234567"), null).create(scope)).rejects.toThrow(
      "PSA certification numbers must use 8 to 10 digits.",
    );
    await expect(createFixture(graded(psaOption, "PSA", "12345678"), null).create(scope)).resolves.toMatchObject({
      state: { gradedCard: { gradingCompany: "PSA", certificationNumber: "12345678" } },
    });
  });

  it.each(scopes)("accepts any non-empty certificate on a %s Listing no format rule matches", async (scope) => {
    for (const evaluator of [null, evaluateWith(policyWithAceFormat)]) {
      await expect(createFixture(graded(tagOption, "TAG", "TAG-1"), evaluator).create(scope)).resolves.toMatchObject({
        state: { gradedCard: { gradingCompany: "TAG", grade: "Gem Mint 10", certificationNumber: "TAG-1" } },
      });
      const unnumbered = createFixture(graded(tagOption, "TAG", null), evaluator);
      if (scope === "native") {
        await expect(unnumbered.create(scope)).resolves.toMatchObject({
          state: { status: "draft", gradedCard: { gradingCompany: "TAG", certificationNumber: null } },
        });
      } else {
        await expect(unnumbered.create(scope)).rejects.toThrow("Graded cards require a certification number.");
        expect(unnumbered.created()).toHaveLength(0);
      }
    }
  });

  it.each(scopes)("rejects a %s Listing from graded supply when the policy cannot be resolved", async (scope) => {
    const f = createFixture(graded(tagOption, "TAG", "TAG-1"), unresolvable);

    const failure: unknown = await f.create(scope).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("Listing evidence requirements are unavailable.");
    expect(f.evaluate).toHaveBeenCalledTimes(1);
    expect(f.created()).toHaveLength(0);
  });

  it("creates a channel-only Listing from raw supply without reading the policy", async () => {
    const f = createFixture({ selectedOptions: [], gradedCard: null }, unresolvable);

    await expect(f.create("channel-only")).resolves.toMatchObject({
      state: { publicationScope: "channel-only", gradedCard: null, evidenceRequirements: null },
    });

    expect(f.evaluate).not.toHaveBeenCalled();
  });
});

describe("the photo addresses in a seller's own listing list", () => {
  it.each([
    { delivery: { baseUrl: "https://assets.test/photos/", allowLocal: false }, rebuilt: true },
    { delivery: { baseUrl: "http://assets.test", allowLocal: false }, rebuilt: false },
    { delivery: undefined, rebuilt: false },
  ])(
    "keeps every photo in the seller's list and gives each the address buyers get ($delivery.baseUrl)",
    async ({ delivery, rebuilt }) => {
      const listingId = "lst_high_dollar";
      const key = `marketplace/listings/${listingId}/lpho_1/thumbnail-96w-1x-abc-trim-alpha-v1-def.webp`;
      const photo = (photoId: string, storageKey: string) => ({
        ...listingPhoto,
        photoId,
        assetSet: {
          ...listingPhoto.assetSet,
          variants: [
            {
              ...listingPhoto.assetSet.variants[0],
              role: "thumbnail",
              storageKey,
              publicUrl: `https://older.test/${storageKey}`,
            },
          ],
        },
      });
      const olderKey = key.replace("/listings/", "/listings/acc_seller/");
      const evidence = [photo("lpho_1", key), photo("lpho_older", olderKey)];
      const services = createMarketplaceListingRuntime({
        eventStore: createInMemoryEventStore().eventStore,
        checkpointStore: createCheckpointStore(),
        db: { query: async <Row>() => ({ rows: [{ listing_id: listingId, evidence } as Row] }) },
        commercialTermsResolver: { resolveListingTerms: vi.fn() } as never,
        listingPhotoStorage: {
          getObject: vi.fn(),
          putObject: vi.fn(),
          ...(delivery ? { publicDelivery: delivery } : {}),
        },
      });

      const [row] = (await services.listSellerListings({ accountId: "acc_seller" })).items;

      expect(row?.evidence.map(({ photoId }) => photoId)).toEqual(["lpho_1", "lpho_older"]);
      expect(row?.evidence.map(({ assetSet }) => assetSet.variants.map(({ publicUrl }) => publicUrl))).toEqual(
        rebuilt
          ? [[`https://assets.test/photos/${key}`], []]
          : [[`https://older.test/${key}`], [`https://older.test/${olderKey}`]],
      );
    },
  );
});

import { sendListingCommandsWithFreshAttempts } from "../tests/listing-attempt-test-support";
import { inspect } from "node:util";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "@chase-sets/localization";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { RateLimitRuleResolver } from "@chase-sets/http/rate-limit";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { buildMarketplaceApi, type MarketplaceApiEnv } from "../../../api";
import { OutsideListingUnavailableError } from "../../../support/request-support/outside-listing";
import { SalesFeeExceedsPriceError } from "../../../support/request-support/commercial-terms-fee-quote";
import { createMarketplaceServices } from "../../../support/runtime-support/services";
import { initialMarketplaceListingState } from "../domain/domain";
import {
  ListingItemDetailsLoadingError,
  ListingShipFromAddressError,
  MarketplaceListingDomainError,
} from "../domain/listing-error";
import { MarketplaceListingBulkPriceUpdatePolicyError } from "../domain/bulk-price-update-policy";
import { MarketplaceEvidenceGovernanceError } from "../domain/evidence-governance";
import { MarketplaceListingGatePolicyError } from "../domain/listing-gate-policy";
import { ListingPhotosBusyError, ListingPhotosTooSlowError } from "./listing-photo-line";
import { MarketplaceListingRequestError } from "./listing-request-error";
import { createListingGatePolicyRoutes } from "./listing-gate-policy-route";
import { AuthoredTextRejectedError, authoredTextRejectionCodes } from "../../reviews/domain/authored-text-safeguard";
import { authoredTextRecoveryMessage } from "../../reviews/ui/authored-text-recovery";
import { createAccountListingRoutes, createPublicListingRoutes } from "./route";
import {
  createMarketplaceListingRuntime,
  MarketplaceListingEvidenceIncompleteError,
  MarketplaceSalesFeeQuoteStaleError,
  type MarketplaceListingServices,
} from "./runtime";

const actor = {
  sessionId: "ses_test",
  tenantId: "tnt_test",
  userId: "usr_seller",
  accountId: "acc_seller",
  membershipId: "mbr_test",
  roleKey: "owner",
  permissions: ["listings.view", "listings.manage"],
};

function buildApp(
  services: Partial<MarketplaceListingServices>,
  options: {
    actor?: MarketplaceApiEnv["Variables"]["actor"];
    policies?: Partial<PolicyRuntime>;
    resolver?: RateLimitRuleResolver;
  } = {},
) {
  const app = sendListingCommandsWithFreshAttempts(new Hono<MarketplaceApiEnv>());
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set("actor", options.actor === undefined ? actor : options.actor);
    c.set("context", {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
    });
    await next();
  });
  app.route("/account", createAccountListingRoutes(services as MarketplaceListingServices, options.resolver));
  app.route("/", createPublicListingRoutes(services as MarketplaceListingServices, options.resolver));
  app.route("/listing-gate-policy", createListingGatePolicyRoutes((options.policies ?? {}) as PolicyRuntime));
  return app;
}

afterEach(() => vi.restoreAllMocks());

const createBody = { inventoryItemId: "inv_1", priceAmount: "10.00", priceCurrencyCode: "USD", quantityCap: 1 };
const readiness = { coverage: { complete: false } } as never;
const quote = { basis_amount: "10.00", fee_quote_fingerprint: "current" } as never;
const table = [
  ["unknown-field", "/account/listings", "createListing", 400, "listing_request_unknown_field", "unknownField"],
  [
    "price-currency-invalid",
    "/account/listings",
    "createListing",
    400,
    "listing_price_currency_invalid",
    "priceCurrencyInvalid",
  ],
  [
    "availability-reason-invalid",
    "/account/listing-availability/disable",
    "disableSellerListingAvailability",
    400,
    "listing_availability_reason_invalid",
    "availabilityReasonInvalid",
  ],
  [
    "away-window-reason-required",
    "/account/listing-availability/away-window",
    "scheduleSellerAwayWindow",
    400,
    "away_window_reason_required",
    "awayWindowReasonRequired",
  ],
  [
    "away-window-instant-required",
    "/account/listing-availability/away-window",
    "scheduleSellerAwayWindow",
    400,
    "away_window_instant_required",
    "awayWindowInstantRequired",
  ],
  [
    "order-capacity-invalid",
    "/account/order-capacity",
    "setSellerOrderCapacity",
    400,
    "order_capacity_invalid",
    "orderCapacityInvalid",
  ],
  [
    "photo-multipart-required",
    "/account/listings/lst_1/photos",
    "addListingPhotos",
    400,
    "listing_photo_multipart_required",
    "photoMultipartRequired",
  ],
  [
    "photo-replacement-required",
    "/account/listings/lst_1/photos/lpho_1/replace",
    "replaceListingPhoto",
    400,
    "listing_photo_replacement_required",
    "photoReplacementRequired",
  ],
  ["id-invalid", "/account/listings", "createListing", 400, "listing_request_id_invalid", "idInvalid"],
  [
    "inventory-snapshot-invalid",
    "/account/listings",
    "createListing",
    400,
    "listing_inventory_snapshot_invalid",
    "inventorySnapshotInvalid",
  ],
  ["listing-not-found", "/account/listings", "createListing", 404, "listing_not_found", "listingNotFound"],
  [
    "inventory-item-not-found",
    "/account/listings",
    "createListing",
    400,
    "inventory_item_not_found",
    "inventoryItemNotFound",
  ],
  [
    "shipping-measure-missing",
    "/account/listings",
    "createListing",
    409,
    "listing_shipping_measure_missing",
    "shippingMeasureMissing",
  ],
  [
    "ship-from-address-missing",
    "/account/listings",
    "createListing",
    409,
    "listing_ship_from_address_missing",
    "shipFromAddressMissing",
  ],
  [
    "quantity-exceeds-stock",
    "/account/listings/lst_1/publish",
    "publishListing",
    400,
    "listing_quantity_exceeds_stock",
    "quantityExceedsStock",
  ],
  ["quantity-sold", "/account/listings/lst_1/publish", "publishListing", 409, "listing_quantity_sold", "quantitySold"],
  [
    "listed-elsewhere",
    "/account/listings/lst_1/publish",
    "publishListing",
    409,
    "listing_listed_elsewhere",
    "listedElsewhere",
  ],
  [
    "item-details-loading",
    "/account/listings/lst_1/publish",
    "publishListing",
    409,
    "listing_item_details_loading",
    "itemDetailsLoading",
  ],
  [
    "command-rejected",
    "/account/listings/lst_1/pause",
    "pauseListing",
    400,
    "listing_command_rejected",
    "commandRejected",
  ],
  [
    "bulk-price-update-invalid",
    "/account/listings/prices/bulk",
    "applyBulkListingPriceUpdates",
    400,
    "bulk_price_update_invalid",
    "bulkPriceUpdateInvalid",
  ],
  ["evidence-invalid", "/account/listings", "createListing", 400, "listing_evidence_invalid", "evidenceInvalid"],
  [
    "outside-listing-unavailable",
    "/account/listings/lst_1/publish",
    "publishListing",
    503,
    "listing_outside_check_unavailable",
    "outsideListingUnavailable",
  ],
  ["photos-busy", "/account/listings", "createListing", 503, "listing_photos_busy", "photosBusy"],
  ["photos-too-slow", "/account/listings", "createListing", 503, "listing_photos_too_slow", "photosTooSlow"],
  [
    "listing-gate-policy-invalid",
    "/listing-gate-policy",
    "createListing",
    400,
    "listing_gate_policy_invalid",
    "gate.invalid",
  ],
  [
    "evidence-incomplete",
    "/account/listings/lst_1/publish",
    "publishListing",
    409,
    "listing_evidence_incomplete",
    "evidenceIncomplete",
  ],
  [
    "price-below-fee",
    "/account/listings/preview",
    "previewListingTerms",
    400,
    "listing_price_below_fee",
    "priceBelowFee",
  ],
  ["changed-meanwhile", "/account/listings/lst_1/pause", "pauseListing", 409, "listing_changed", "changedMeanwhile"],
  [
    "fee-quote-stale",
    "/account/listings/lst_1/quantity-cap",
    "updateListingQuantityCap",
    409,
    "fee_quote_stale",
    "feeQuoteStale",
  ],
] as const;

function tableError(code: (typeof table)[number][0]): Error {
  switch (code) {
    case "listing-not-found":
    case "inventory-item-not-found":
    case "shipping-measure-missing":
    case "quantity-exceeds-stock":
    case "quantity-sold":
    case "listed-elsewhere":
    case "command-rejected":
      return new MarketplaceListingDomainError(code, "postgres password=secret");
    case "ship-from-address-missing":
      return new ListingShipFromAddressError("postgres password=secret");
    case "item-details-loading":
      return new ListingItemDetailsLoadingError();
    case "bulk-price-update-invalid":
      return new MarketplaceListingBulkPriceUpdatePolicyError("postgres password=secret");
    case "evidence-invalid":
      return new MarketplaceEvidenceGovernanceError("postgres password=secret", "too-many-evidence");
    case "outside-listing-unavailable":
      return new OutsideListingUnavailableError();
    case "photos-busy":
      return new ListingPhotosBusyError();
    case "photos-too-slow":
      return new ListingPhotosTooSlowError();
    case "listing-gate-policy-invalid":
      return new MarketplaceListingGatePolicyError("postgres password=secret");
    case "evidence-incomplete":
      return new MarketplaceListingEvidenceIncompleteError(readiness);
    case "price-below-fee":
      return new SalesFeeExceedsPriceError();
    case "changed-meanwhile":
      return createEventStoreError("concurrency_conflict", "postgres password=secret");
    case "fee-quote-stale":
      return new MarketplaceSalesFeeQuoteStaleError(quote);
    default:
      return new MarketplaceListingRequestError(code, "postgres password=secret");
  }
}

function jsonRequest(body: unknown = createBody): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

describe("safe Listing errors", () => {
  it.each([
    ["/account/listings", "createListing"],
    ["/account/listings/preview", "previewListingTerms"],
    ["/account/listings/lst_1/price", "updateListingPrice"],
    ["/account/listings/lst_1/quantity-cap", "updateListingQuantityCap"],
    ["/terms/public-standard/listing-preview", "previewPublicStandardListingTerms"],
  ])("says at %s that the sales fee is more than the price", async (path, service) => {
    const app = buildApp({ [service]: async () => Promise.reject(new SalesFeeExceedsPriceError()) });
    const body = path.endsWith("/price") ? { priceAmount: "0.01", priceCurrencyCode: "USD" } : createBody;
    const response = await app.request(path, jsonRequest(body));
    expect([response.status, (await response.json()).error.code]).toEqual([400, "listing_price_below_fee"]);
  });

  it.each(["publish", "quantity-cap"])(
    "says at %s that the item sells elsewhere, or that nobody can tell",
    async (path) => {
      for (const [error, status, code] of [
        [tableError("listed-elsewhere"), 409, "listing_listed_elsewhere"],
        [tableError("outside-listing-unavailable"), 503, "listing_outside_check_unavailable"],
      ] as const) {
        const refuse = async () => Promise.reject(error);
        const app = buildApp({ publishListing: refuse, updateListingQuantityCap: refuse });
        const response = await app.request(`/account/listings/lst_1/${path}`, jsonRequest({ quantityCap: 2 }));
        expect([response.status, (await response.json()).error.code]).toEqual([status, code]);
      }
    },
  );

  it("redacts bulk price outcome messages without changing row outcomes or successful writes", async () => {
    const response = await buildApp({
      applyBulkListingPriceUpdates: vi.fn<MarketplaceListingServices["applyBulkListingPriceUpdates"]>(async () => [
        { listingId: "lst_1", outcome: "applied", version: 2 },
        { listingId: "lst_2", outcome: "error", version: 0, message: "postgres password=secret" },
        { listingId: "lst_3", outcome: "conflict", version: 1, message: "nested-secret-body" },
      ]),
    }).request("/account/listings/prices/bulk", jsonRequest({ updates: [] }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [
        { listingId: "lst_1", outcome: "applied", version: 2 },
        {
          listingId: "lst_2",
          outcome: "error",
          version: 0,
          message: t("marketplace.features.listings.api.route.request.failed"),
        },
        {
          listingId: "lst_3",
          outcome: "conflict",
          version: 1,
          message: t("marketplace.features.listings.api.route.request.failed"),
        },
      ],
      total: 3,
      count: 3,
    });
  });
  it.each([
    ["/account/listings", { ...createBody, unexpectedSecret: true }, "listing_request_unknown_field"],
    ["/account/listings", { ...createBody, priceCurrencyCode: "secret" }, "listing_price_currency_invalid"],
    ["/account/listing-availability/disable", { reasonCategory: "secret" }, "listing_availability_reason_invalid"],
    ["/account/listing-availability/away-window", { startsAt: "2026-10-01T00:00:00Z" }, "away_window_reason_required"],
    ["/account/listing-availability/away-window", { reasonCategory: "travel" }, "away_window_instant_required"],
    ["/account/order-capacity", { maxOpenOrders: 0 }, "order_capacity_invalid"],
    ["/account/order-capacity", { maxOpenOrders: 2_147_483_648 }, "order_capacity_invalid"],
    ["/account/listings/lst_1/photos", {}, "listing_photo_multipart_required"],
    ["/account/listings/lst_1/photos/lpho_1/replace", new FormData(), "listing_photo_replacement_required"],
  ] as const)(
    "preserves typed Listing conflict responses and closes request validation: %s %s",
    async (path, input, code) => {
      const app = buildApp({});
      const response = await app.request(
        path,
        input instanceof FormData ? { method: "POST", body: input } : jsonRequest(input),
      );
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe(code);
      expect(JSON.stringify(body)).not.toMatch(/unexpectedSecret|secret|Expected '/);
    },
  );

  it.each([
    ["/account/listings", "listSellerListings"],
    ["/account/listing-availability", "getSellerListingAvailability"],
    ["/products/prod_1/listings", "listItemListings"],
    ["/products/prod_1/market-summary", "getMarketSummaryForItem"],
  ] as const)("redacts service failures on Listing/settings and public reads: %s", async (path, service) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("postgres password=secret"), { body: "nested-secret-body" }));
    const response = await buildApp({
      [service]: call,
      getSellerListingStatusCounts: vi.fn(async () => ({}) as never),
    }).request(path);
    expect(call).toHaveBeenCalledOnce();
    expect(response.status).toBe(500);
    expect(inspect([await response.json(), log.mock.calls], { depth: null })).not.toMatch(
      /password=secret|nested-secret-body/,
    );
  });

  it.each([
    new MarketplaceListingRequestError("unlisted" as never, "secret"),
    new MarketplaceListingRequestError("inventory-snapshot-invalid", "secret"),
    new MarketplaceEvidenceGovernanceError("secret", "unlisted" as never),
  ])("rejects an unlisted or endpoint-ineligible typed code: %s", async (error) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await buildApp({ pauseListing: vi.fn().mockRejectedValue(error) }).request(
      "/account/listings/lst_1/pause",
      { method: "POST" },
    );
    expect(response.status).toBe(500);
    expect((await response.json()).error.code).toBe("internal_error");
  });

  it("distinguishes real commandHandler rejection from an identical plain persistence failure through buildMarketplaceApi", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const {
      publicationScope: _publicationScope,
      nativeVisibility: _nativeVisibility,
      nativeFeeState: _nativeFeeState,
      ...historicalListingState
    } = initialMarketplaceListingState;
    for (const plain of [false, true]) {
      const { eventStore } = createInMemoryEventStore();
      const context = {
        tenantId: "tnt_test" as never,
        audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
      };
      await eventStore.appendToStream({
        streamId: "marketplace.listing-lst_1",
        expectedVersion: "no_stream",
        context,
        events: [
          {
            eventType: "marketplace.listing.created",
            payload: { ...historicalListingState, listingId: "lst_1", accountId: "acc_seller" },
          },
          ...(plain ? [{ eventType: "marketplace.listing.published", payload: {} }] : []),
        ],
      });
      const append = vi.spyOn(eventStore, "appendToStream");
      if (plain) append.mockRejectedValue(new Error("Only active listings can be paused."));
      const db = {
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
        connect: async () => {
          throw new Error("Unexpected transaction");
        },
      };
      const services = createMarketplaceServices(db);
      const listings = createMarketplaceListingRuntime({
        db,
        eventStore,
        commercialTermsResolver: services.commercialTermsResolver,
        checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
      });
      const app = sendListingCommandsWithFreshAttempts(new Hono<MarketplaceApiEnv>());
      app.onError(errorHandler);
      app.use("*", async (c, next) => {
        c.set("actor", actor);
        c.set("context", context);
        await next();
      });
      app.route("/api/marketplace", buildMarketplaceApi({ ...services, listings }));
      const response = await app.request("/api/marketplace/account/listings/lst_1/pause", { method: "POST" });
      expect(response.status).toBe(plain ? 500 : 400);
      expect((await response.json()).error.code).toBe(plain ? "internal_error" : "listing_command_rejected");
      expect(append).toHaveBeenCalledTimes(plain ? 1 : 0);
    }
    expect(inspect(log.mock.calls, { depth: null })).not.toContain("Only active listings can be paused.");
  });

  it.each([
    ["/account/listings", "createListing"],
    ["/guest/listing-draft-intents", "createAnonymousListingDraftIntent"],
    ["/terms/public-standard/listing-preview", "previewPublicStandardListingTerms"],
    ["/account/listing-availability/enable", "enableSellerListingAvailability"],
  ] as const)("fails adjacent typed families closed at %s", async (path, service) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const call = vi.fn().mockRejectedValue(new MarketplaceListingGatePolicyError("postgres password=secret"));
    const init = jsonRequest(path.startsWith("/guest") ? { priceCurrencyCode: "USD" } : createBody);
    init.headers = { ...init.headers, "x-marketplace-anonymous-listing-draft-id": "anon_test" };
    const response = await buildApp({ [service]: call }).request(path, init);
    expect(call).toHaveBeenCalledOnce();
    expect(response.status).toBe(500);
    expect(inspect([await response.json(), log.mock.calls], { depth: null })).not.toContain("password=secret");
  });
  it.each(table)(
    "maps closed table row %s to its endpoint, status, public code and localized copy",
    async (code, path, service, status, publicCode, copy) => {
      const failure = tableError(code);
      const reject = vi.fn().mockRejectedValue(failure);
      const app = buildApp(
        { [service]: reject },
        {
          actor: code === "listing-gate-policy-invalid" ? { ...actor, permissions: ["platform-policy.manage"] } : actor,
          policies: { createPolicyDocument: reject },
        },
      );
      let init = jsonRequest({
        ...createBody,
        maxOpenOrders: 1,
        reasonCategory: "travel",
        startsAt: "2026-10-01T00:00:00Z",
      });
      if (code.startsWith("photo-")) {
        const form = new FormData();
        form.set("listingPhoto", new File(["photo"], "photo.png", { type: "image/png" }));
        init = { method: "POST", body: form };
      }
      if (path === "/account/listings") init = jsonRequest();
      if (code === "bulk-price-update-invalid") init = jsonRequest({ updates: [] });
      const response = await app.request(path, init);
      const body = await response.json();
      expect(reject).toHaveBeenCalledOnce();
      expect(response.status).toBe(status);
      const key =
        copy === "gate.invalid"
          ? "marketplace.features.listings.api.listingGatePolicyRoute.error.invalid"
          : `marketplace.features.listings.api.route.error.${copy}`;
      expect(body.error.code).toBe(publicCode);
      expect(body.error.message).toBe(t(key));
      expect(body.error.message).not.toBe(key);
      expect(JSON.stringify(body)).not.toContain("password=secret");
      if (code === "evidence-incomplete") expect(body.error.currentEvidenceReadiness).toEqual(readiness);
      if (code === "fee-quote-stale") expect(body.error.currentQuote).toEqual(quote);
    },
  );

  it.each([
    "/account/listings?limit=ten",
    "/account/listings?offset=1.5",
    "/account/listings?offset=1e19",
    "/account/listing-inventory?limit=ten",
    "/account/listings/fee-lock-report?limit=2.5",
    "/account/listings/lst_1/evidence-coverage?now=tomorrow",
    "/account/listings/lst_1/evidence-coverage?now=2026-12-01",
  ])("refuses %s before it reads anything", async (path) => {
    const call = vi.fn();
    const response = await buildApp({
      listSellerListings: call,
      getSellerListingStatusCounts: call,
      listSellerInventoryItemSupply: call,
      listSellerListingFeeLockReport: call,
      getListingEvidenceCoverage: call,
    }).request(path);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: "invalid_query", message: t("marketplace.features.listings.api.route.error.queryInvalid") },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it("still reads a page, a limit out of range and a moment with its time zone", async () => {
    const listSellerListings = vi.fn(async () => ({ items: [], total: 0 }));
    const getListingEvidenceCoverage = vi.fn(async () => ({}) as never);
    const app = buildApp({
      listSellerListings,
      getSellerListingStatusCounts: vi.fn(async () => ({}) as never),
      getListingEvidenceCoverage,
    });
    expect((await app.request("/account/listings?limit=9999&offset=50")).status).toBe(200);
    expect((await app.request("/account/listings")).status).toBe(200);
    expect(listSellerListings.mock.calls).toMatchObject([[{ limit: 9999, offset: 50 }], [{ limit: 50, offset: 0 }]]);
    for (const now of ["2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00-06:00"])
      expect(
        (await app.request(`/account/listings/lst_1/evidence-coverage?now=${encodeURIComponent(now)}`)).status,
      ).toBe(200);
    expect((await app.request("/account/listings/lst_1/evidence-coverage")).status).toBe(200);
    expect(getListingEvidenceCoverage.mock.calls).toMatchObject([
      [{ now: "2026-12-01T00:00:00.000Z" }],
      [{ now: "2026-12-01T00:00:00-06:00" }],
      [{ now: undefined }],
    ]);
  });

  it("asks for a full photo line to be tried again on every endpoint that works on photos", async () => {
    const busy = vi.fn().mockRejectedValue(new ListingPhotosBusyError());
    const app = buildApp({
      createListing: busy,
      addListingPhotos: busy,
      replaceListingPhoto: busy,
      getListingPhotoJpeg: busy,
    });
    const photo = (field: string) => {
      const form = new FormData();
      form.set(field, new File(["photo"], "photo.png", { type: "image/png" }));
      return { method: "POST", body: form };
    };
    const listing = "/account/listings/lst_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    for (const [path, init] of [
      ["/account/listings", jsonRequest()],
      [`${listing}/photos`, photo("evidence")],
      [`${listing}/photos/lpho_01ARZ3NDEKTSV4RRFFQ69G5FAW/replace`, photo("listingPhoto")],
      [`${listing}/photos/lpho_01ARZ3NDEKTSV4RRFFQ69G5FAW/jpeg`, undefined],
    ] as const) {
      const response = await app.request(path, init);
      expect(response.status, path).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("60");
      expect(await response.json()).toEqual({
        error: {
          code: "listing_photos_busy",
          message: "Too many photos are being processed right now. Try again in a minute.",
        },
      });
    }
    expect(busy).toHaveBeenCalledTimes(4);
  });

  it("says so when photos took too long on every endpoint that takes them", async () => {
    const slow = vi.fn().mockRejectedValue(new ListingPhotosTooSlowError());
    const app = buildApp({ createListing: slow, addListingPhotos: slow, replaceListingPhoto: slow });
    const listing = "/account/listings/lst_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    for (const [path, field] of [
      ["/account/listings", null],
      [`${listing}/photos`, "evidence"],
      [`${listing}/photos/lpho_01ARZ3NDEKTSV4RRFFQ69G5FAW/replace`, "listingPhoto"],
    ] as const) {
      const form = new FormData();
      if (field) form.set(field, new File(["photo"], "photo.png", { type: "image/png" }));
      const response = await app.request(path, field ? { method: "POST", body: form } : jsonRequest());
      expect(response.status, path).toBe(503);
      expect(await response.json()).toEqual({
        error: {
          code: "listing_photos_too_slow",
          message:
            "The photos took too long to process. Try again in a minute. If you added several, add fewer at once.",
        },
      });
    }
    expect(slow).toHaveBeenCalledTimes(3);
  });

  it.each(["Listing not found.", "Inventory item not found."])(
    "redacts a plain create failure even when its message is %s",
    async (message) => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const response = await buildApp({ createListing: vi.fn().mockRejectedValue(new Error(message)) }).request(
        "/account/listings",
        jsonRequest(),
      );
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error.code).toBe("internal_error");
      expect(inspect([body, log.mock.calls], { depth: null })).not.toContain(message);
    },
  );

  it.each(["/account/listings", "/account/listings/evidence-readiness/preview"])(
    "closes malformed inventoryItemId at %s before services",
    async (path) => {
      const call = vi.fn();
      const response = await buildApp({ createListing: call, previewListingEvidenceReadiness: call }).request(
        path,
        jsonRequest({ ...createBody, inventoryItemId: "secret" }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "listing_request_id_invalid",
          message: t("marketplace.features.listings.api.route.error.idInvalid"),
        },
      });
      expect(call).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["nothing after its prefix", "lst_"],
    ["a space", "lst_not valid"],
    ["a slash", "lst_1/2"],
    ["too many characters", `lst_${"a".repeat(1021)}`],
  ])(
    "refuses to name a new listing by an id with %s, which staff could not take off sale",
    async (_case, listingIdOverride) => {
      const call = vi.fn();
      const response = await buildApp({ createListing: call }).request(
        "/account/listings",
        jsonRequest({ ...createBody, idempotencyKey: "listing_http_attempt_0001", listingIdOverride }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "listing_request_id_invalid",
          message: t("marketplace.features.listings.api.route.error.idInvalid"),
        },
      });
      expect(call).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a space", "inv_a b"],
    ["a slash", "inv_1/2"],
    ["too many characters", `inv_${"a".repeat(1021)}`],
  ])("refuses a new listing of an inventory item whose ID has %s", async (_case, inventoryItemId) => {
    const call = vi.fn();
    const response = await buildApp({ createListing: call }).request(
      "/account/listings",
      jsonRequest({ ...createBody, idempotencyKey: "listing_http_attempt_0001", inventoryItemId }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "listing_request_id_invalid",
        message: t("marketplace.features.listings.api.route.error.idInvalid"),
      },
    });
    expect(call).not.toHaveBeenCalled();
  });

  it("refuses a batch that names a listing by an ID with a space", async () => {
    const call = vi.fn();
    const response = await buildApp({ applyListingBatch: call }).request(
      "/account/listings/batch",
      jsonRequest({ batchId: "listing_http_batch_00001", family: "listing.pause", listingIds: ["lst_1", "lst_a b"] }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "listing_request_id_invalid" } });
    expect(call).not.toHaveBeenCalled();
  });

  it("rejects malformed JPEG IDs before resolver or I/O and preserves the not_found body", async () => {
    const io = vi.fn(async () => null);
    const resolver = vi.fn<RateLimitRuleResolver>(async (_surface, defaults) => defaults);
    const app = buildApp({ getListingPhotoJpeg: io }, { resolver });
    for (const path of [
      "/account/listings/secret/photos/lpho_secret/jpeg",
      "/account/listings/lst_01ARZ3NDEKTSV4RRFFQ69G5FAV/photos/secret/jpeg",
    ]) {
      const response = await app.request(path);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "listing_request_id_invalid",
          message: t("marketplace.features.listings.api.route.error.idInvalid"),
        },
      });
    }
    expect(resolver).not.toHaveBeenCalled();
    expect(io).not.toHaveBeenCalled();
    const missing = await app.request(
      "/account/listings/lst_01ARZ3NDEKTSV4RRFFQ69G5FAV/photos/lpho_01ARZ3NDEKTSV4RRFFQ69G5FAW/jpeg",
    );
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "not_found", message: "Listing not found." } });
  });

  it("closes malformed snapshots without parser details or service calls", async () => {
    const call = vi.fn();
    const app = buildApp({ createListing: call, createListingFromInventorySnapshot: call });
    const address = {
      name: "Seller",
      line1: "1 Main",
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
    };
    for (const inventorySnapshot of [
      { shipFromAddress: { name: "secret" } },
      { shipFromAddress: address, gradedCard: { gradingCompany: "secret", grade: {} } },
    ]) {
      const response = await app.request("/account/listings", jsonRequest({ ...createBody, inventorySnapshot }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "listing_inventory_snapshot_invalid",
          message: t("marketplace.features.listings.api.route.error.inventorySnapshotInvalid"),
        },
      });
    }
    expect(call).not.toHaveBeenCalled();
  });

  it.each([null, { ...actor, permissions: [] }])(
    "keeps Listing authorization ahead of safe error mapping: %s",
    async (unauthorized) => {
      const call = vi.fn().mockRejectedValue(new Error("secret"));
      const app = buildApp(
        { createListing: call, getListingPhotoJpeg: call },
        { actor: unauthorized, policies: { createPolicyDocument: call } },
      );
      for (const path of ["/account/listings", "/listing-gate-policy"]) {
        const response = await app.request(path, jsonRequest());
        expect(response.status).toBe(unauthorized === null ? 401 : 403);
      }
      expect((await app.request("/account/listings/secret/photos/secret/jpeg")).status).toBe(
        unauthorized === null ? 401 : 403,
      );
      expect(call).not.toHaveBeenCalled();
    },
  );
  it.each([
    [new MarketplaceListingDomainError("command-rejected", "Listing is withdrawn."), 400, "listing_command_rejected"],
    [new Error("Listing is withdrawn."), 500, "internal_error"],
    [new MarketplaceListingDomainError("unlisted" as never, "Listing is withdrawn."), 500, "internal_error"],
  ] as const)(
    "maps known Listing errors without message classification and fails adjacent unknowns closed: %s",
    async (error, status, code) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const app = buildApp({ pauseListing: vi.fn().mockRejectedValue(error) });
      const response = await app.request("/account/listings/lst_1/pause", { method: "POST" });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code } });
    },
  );

  it("redacts unknown Listing failures through the real error boundary", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const failure of [
      Object.assign(new Error("postgres password=secret"), { body: { nested: "nested-secret-body" } }),
      { message: "postgres password=secret", body: { nested: "nested-secret-body" } },
      Object.assign(new Error("postgres password=secret"), { name: "UnknownDomainError" }),
      Object.assign(new Error("postgres password=secret"), { name: "TypedIdBoundaryDomainError" }),
    ]) {
      log.mockClear();
      const app = buildApp({ pauseListing: vi.fn().mockRejectedValue(failure) });
      const response = await app.request("/account/listings/lst_1/pause", { method: "POST" });
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body).toMatchObject({ error: { code: "internal_error" } });
      expect(inspect([body, log.mock.calls], { depth: null })).not.toMatch(/password=secret|nested-secret-body/);
      expect(log).toHaveBeenCalled();
    }
  });
});

describe("issue-5258-marketplace-ac2 Listing route closed description codes", () => {
  function photoForm(field: "evidence" | "listingPhoto", fields: Readonly<Record<string, string>> = {}) {
    const form = new FormData();
    form.set(field, new File(["photo"], "photo.png", { type: "image/png" }));
    form.set("listingPhotoAltText", "SECRET-MARKER-7281 javascript:alert(1)");
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    return { method: "POST", body: form } satisfies RequestInit;
  }

  const endpoints = [
    [
      "/account/listings",
      "createListing",
      () => photoForm("evidence", { ...createBody, inventoryItemId: "inv_1", quantityCap: "1" }),
    ],
    ["/account/listings/lst_1/photos", "addListingPhotos", () => photoForm("evidence")],
    [
      "/account/listings/lst_1/photos/lpho_1/classify",
      "classifyListingPhoto",
      () => jsonRequest({ altText: "SECRET-MARKER-7281 javascript:alert(1)" }),
    ],
    ["/account/listings/lst_1/photos/lpho_1/replace", "replaceListingPhoto", () => photoForm("listingPhoto")],
  ] as const;

  it.each(
    endpoints.flatMap(([path, service, init]) =>
      authoredTextRejectionCodes.map((code) => [path, service, code, init] as const),
    ),
  )("maps %s %s rejection to closed code %s with shared recovery copy", async (path, service, code, init) => {
    const reject = vi.fn().mockRejectedValue(new AuthoredTextRejectedError("listing-evidence-alt-text", code));
    const response = await buildApp({ [service]: reject }).request(path, init());
    const body = await response.json();

    expect(reject).toHaveBeenCalledOnce();
    expect(response.status).toBe(400);
    expect(body).toEqual({ error: { code, message: authoredTextRecoveryMessage(code) } });
    expect(JSON.stringify(body)).not.toContain("SECRET-MARKER-7281");
  });

  it("keeps a description rejection closed on an endpoint that authors no description", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reject = vi
      .fn()
      .mockRejectedValue(new AuthoredTextRejectedError("listing-evidence-alt-text", "text_unsafe_link"));
    const response = await buildApp({ pauseListing: reject }).request("/account/listings/lst_1/pause", {
      method: "POST",
    });

    expect(response.status).toBe(500);
    expect((await response.json()).error.code).toBe("internal_error");
  });
});

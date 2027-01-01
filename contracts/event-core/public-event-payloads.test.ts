import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createPassthroughDomainEventCodec } from "./codec";
import { orderGroupFactRegistry, type OrderGroupEventPayloads, type OrderGroupFactType } from "../order-groups/index";
import type { InventoryItemId } from "../primitives/typed-ids";
import {
  accountEnforcementReasonCodes,
  accountEnforcementReversalReasonCodes,
  collectionsSavedListReportReasons,
  inventoryHoldPurposes,
  inventoryHoldReleaseReasons,
  inventoryOfflineSaleChannels,
  inventoryRestockDecisionOutcomes,
  marketplaceListingEnforcementSources,
  parseMarketplaceListingAutoUnlistedPayload,
  parseMarketplaceListingCreatedPayload,
  parseMarketplaceListingOperatorUnlistedPayload,
  parseCollectionsSavedListReportSubmittedPayload,
  parsePlatformOperationsListingRemovalDirectedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type {
  CatalogEventPayloads,
  ChannelOrderFulfillmentAcceptedInPartsPayload,
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentStatusChangedPayload,
  ChannelsEventPayloads,
  AuthSessionStartedPayload,
  ChaseSetsEventPayloads,
  CheckoutSellListConfirmedPayload,
  CheckoutSessionCancelledPayload,
  CollectionsEventPayloads,
  CollectionsSavedListReportSubmittedPayload,
  EmptyEventPayload,
  FulfillmentShipmentCancelledPayload,
  FulfillmentShipmentCreatedPayload,
  FulfillmentShipmentDeliveredPayload,
  FulfillmentShipmentDispatchedPayload,
  FulfillmentShipmentLabelAttachedPayload,
  FulfillmentShipmentLabelRefundStatusRecordedPayload,
  FulfillmentShipmentPackagePreparedPayload,
  FulfillmentShipmentPackingStartedPayload,
  IdentityAccountClosedPayload,
  IdentityAccountReactivatedPayload,
  IdentityAccountSuspendedPayload,
  IdentityFounderNumberClaimedPayload,
  InventoryHoldPlacedPayload,
  InventoryChannelStockAllocationSetPayload,
  InventoryExternalChannelSaleCancelledPayload,
  InventoryExternalChannelSaleRecordedPayload,
  InventoryItemCreatedPayload,
  InventoryItemAdjustedPayload,
  InventoryItemOfflineSaleRecordedPayload,
  MarketplaceAutomaticListingEnforcementData,
  MarketplaceListingAutoUnlistedEnforcedPayload,
  MarketplaceListingAutoUnlistedLegacyPayload,
  MarketplaceListingAutoUnlistedPayload,
  MarketplaceListingCreatedPayload,
  MarketplaceListingOperatorUnlistedPayload,
  MarketplaceListingPriceUpdatedPayload,
  MarketplaceListingPublishedPayload,
  MarketplaceOfferAcceptedPayload,
  MarketplaceReviewSubmittedPayload,
  MarketplaceOfferLifecyclePayload,
  MarketplaceOperatorListingEnforcementData,
  MarketplaceSalesFeeLineSnapshotPayload,
  OrderingOrderCancelledPayload,
  OrderingOrderCreatedPayload,
  PaymentCapturedPayload,
  PaymentRefundedPayload,
  PaymentRefundFailedPayload,
  PaymentRefundIssuedPayload,
  PaymentRefundRequestedPayload,
  PlatformFeedbackSubmittedPayload,
  PlatformOperationsReportedContentActionRecordedPayload,
  PlatformOperationsRiskAlertActionRecordedPayload,
  SettlementSupportHoldReleasedPayload,
  PayoutCompletedPayload,
  SupportRequestResolvedPayload,
  WaitlistSignupRecordedPayload,
  WaitlistAddressReservedPayload,
  WaitlistEmailsResumedPayload,
  WaitlistEmailsStoppedPayload,
  WaitlistReferralCodeIssuedPayload,
  WaitlistReferralCodeReservedPayload,
  WaitlistReferralLinkProvisionedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { CollectionsEventPayloads as DeepCollectionsEventPayloads } from "./public-event-payloads/collections";
import type { AuthEventPayloads } from "./public-event-payloads/auth";
import type { CheckoutEventPayloads } from "./public-event-payloads/checkout";
import type { FulfillmentEventPayloads } from "./public-event-payloads/fulfillment";
import type { IdentityEventPayloads } from "./public-event-payloads/identity";
import type { DiscoveryEventPayloads } from "./public-event-payloads/discovery";
import type { InventoryEventPayloads } from "./public-event-payloads/inventory";
import type { MarketplaceEventPayloads } from "./public-event-payloads/marketplace";
import type { OrderingEventPayloads } from "./public-event-payloads/ordering";
import type { PaymentsEventPayloads } from "./public-event-payloads/payments";
import type {
  PlatformOperationsEventPayloads,
  PlatformOperationsListingRemovalDirectedPayload,
  SupportRequestPlatformCoverageEventPayloads,
} from "./public-event-payloads/platform-operations";
import type { PublicPresenceEventPayloads } from "./public-event-payloads/public-presence";
import type { SettlementEventPayloads } from "./public-event-payloads/settlement";

describe("public accepted Offer and Order source facts", () => {
  it("decodes historical Orders and lets a consumer read the Offer source of a fill", () => {
    const codec = createPassthroughDomainEventCodec<{
      type: "ordering.order.created";
      data: ChaseSetsEventPayloads["ordering.order.created"];
    }>();
    const readOfferId = (data: OrderingOrderCreatedPayload) =>
      data.sourceType === "offer-acceptance" ? (data.sourceReferenceId ?? null) : null;
    const historical = { orderId: "ord_historical", reservationRequests: [] };
    const fill = { ...historical, sourceType: "offer-acceptance", sourceReferenceId: "off_fill" };
    const decode = (payload: OrderingOrderCreatedPayload) =>
      codec.decode({ eventType: "ordering.order.created", payload }).data;

    expect(decode(historical)).toEqual(historical);
    expect(readOfferId(decode(historical))).toBeNull();
    expect(readOfferId(decode(fill))).toBe("off_fill");
    expect(decode({ ...fill, sourceType: "cart-checkout", sourceReferenceId: null }).sourceReferenceId).toBeNull();
    expectTypeOf<OrderingOrderCreatedPayload["sourceType"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<OrderingOrderCreatedPayload["sourceReferenceId"]>().toEqualTypeOf<string | null | undefined>();
  });

  it("decodes Offer acceptances with and without an Inventory Item version", () => {
    const codec = createPassthroughDomainEventCodec<{
      type: "marketplace.offer.accepted";
      data: ChaseSetsEventPayloads["marketplace.offer.accepted"];
    }>();
    const payload = {
      offerId: "off_fill",
      buyerAccountId: "acc_buyer" as MarketplaceOfferAcceptedPayload["buyerAccountId"],
      sellerAccountId: "acc_seller" as MarketplaceOfferAcceptedPayload["sellerAccountId"],
      listingId: "lst_fill",
      inventoryItemId: "inv_fill",
      listingVersion: 1,
      catalogItemId: "cat_card",
      productId: "cat_card::",
      itemTitle: "Card",
      itemSubtitle: null,
      selectedOptions: [],
      productSummary: null,
      priceAmount: "10.00",
      priceCurrencyCode: "USD",
      marketplaceSalesFeePercentageBps: 0,
      marketplaceSalesFeeFixedAmount: "1.00",
      marketplaceSalesFeeCapAmount: null,
      marketplaceSalesFeeUnitAmount: "1.00",
      sellerNetUnitAmount: "9.00",
      shippingAllowancePercentageBps: 500,
      shippingDestinationSnapshot: {
        name: "Synthetic buyer",
        company: null,
        line1: "1 Main Street",
        line2: null,
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "US",
        phone: null,
        email: null,
      },
      termsScheduleId: null,
      termsAgreementId: null,
      termsResolvedAt: "2026-10-05T00:00:00.000Z",
      feeQuoteFingerprint: "sha256:synthetic-fee",
      listingEvidencePolicyId: null,
      listingEvidencePolicyVersion: null,
      listingEvidencePolicyHash: "sha256:synthetic-policy",
      listingEvidenceSnapshot: {
        schemaVersion: 1,
        policyHash: "sha256:synthetic-policy",
        snapshotHash: "sha256:synthetic-evidence",
        createdAt: "2026-10-05T00:00:00.000Z",
        evidence: [],
      },
      quantityRequested: 1,
      acceptanceBatchId: null,
      acceptanceBatchSize: null,
      acceptedAt: "2026-10-05T00:00:00.000Z",
    } satisfies MarketplaceOfferAcceptedPayload;
    const decode = (payload: MarketplaceOfferAcceptedPayload) =>
      codec.decode({ eventType: "marketplace.offer.accepted", payload }).data;
    expect(decode(payload)).toEqual(payload);
    expect(decode(payload).inventoryItemVersion).toBeUndefined();
    expect(decode({ ...payload, inventoryItemVersion: 3 }).inventoryItemVersion).toBe(3);
    expectTypeOf<MarketplaceOfferAcceptedPayload["inventoryItemVersion"]>().toEqualTypeOf<number | undefined>();
  });
});

describe("native CSAT source payloads", () => {
  it("exports compatible publication history, native review fields and an optional adjustment request key", () => {
    expectTypeOf<
      ChaseSetsEventPayloads["marketplace.listing.published"]
    >().toEqualTypeOf<MarketplaceListingPublishedPayload>();
    expectTypeOf<
      ChaseSetsEventPayloads["marketplace.review.submitted"]
    >().toEqualTypeOf<MarketplaceReviewSubmittedPayload>();
    expectTypeOf<ChaseSetsEventPayloads["inventory.item.adjusted"]>().toEqualTypeOf<InventoryItemAdjustedPayload>();
    expectTypeOf<MarketplaceListingPublishedPayload["publishedAt"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<InventoryItemAdjustedPayload["requestIdempotencyKey"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<MarketplaceReviewSubmittedPayload["authorRole"]>().toEqualTypeOf<"buyer" | "seller">();
    expect({} satisfies MarketplaceListingPublishedPayload).toEqual({});
  });
  it("keeps historical capture classification optional and exports native payout and Support fields", () => {
    expectTypeOf<PaymentCapturedPayload["sourceContext"]>().toEqualTypeOf<string | null | undefined>();
    expectTypeOf<ChaseSetsEventPayloads["settlement.payout.completed"]>().toEqualTypeOf<PayoutCompletedPayload>();
    expectTypeOf<
      ChaseSetsEventPayloads["support.support-request.resolved"]
    >().toEqualTypeOf<SupportRequestResolvedPayload>();
    expectTypeOf<SupportRequestResolvedPayload["resolution"]["resolvedAt"]>().toEqualTypeOf<string>();
    expectTypeOf<ChaseSetsEventPayloads["support.support-request.return-decided"]["outcome"]>().toEqualTypeOf<
      "full" | "part" | "none"
    >();
    expectTypeOf<ChaseSetsEventPayloads["support.support-request.return-decided"]["refundAmount"]>().toEqualTypeOf<
      string | null
    >();
  });
});

describe("versioned channel-only Listing creation payload", () => {
  const payload = {
    schemaVersion: 2,
    publicationScope: "channel-only",
    nativeVisibility: "disabled",
    nativeFeeState: "not-enrolled",
    listingId: "lst_channel",
    accountId: "acc_seller",
    inventoryItemId: "inv_card",
    catalogItemId: "cat_card",
    productId: "cat_card::",
    itemLanguageCode: null,
    itemTitle: "Card",
    itemSubtitle: null,
    selectedOptions: [],
    productSummary: null,
    productMeasureSnapshot: null,
    gradedCard: null,
    storageLocationName: null,
    shipFromCode: "US",
    shipFromAddress: {
      name: "Seller",
      company: null,
      line1: "1 Main",
      line2: null,
      city: "Austin",
      state: "TX",
      postalCode: "78701",
      country: "US",
      phone: null,
      email: null,
    },
    priceAmount: "10.00",
    priceCurrencyCode: "USD",
    marketplaceSalesFeeUnitAmount: null,
    sellerNetUnitAmount: null,
    shippingAllowancePercentageBps: 0,
    termsScheduleId: null,
    termsAgreementId: null,
    termsResolvedAt: null,
    feeQuoteFingerprint: null,
    feeLocks: [],
    quantityCap: 3,
    purchaseLimits: { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null },
    evidenceRequirements: null,
    evidence: [],
  };
  it("reads schema 2 before a writer needs it", () =>
    expect(parseMarketplaceListingCreatedPayload(payload)).toBe(payload));
  it("reads closed nested shipping measures, graded details, address verification and evidence", () => {
    const asset = {
      role: "source",
      width: 600,
      height: 840,
      density: null,
      mediaType: "image/webp",
      storageKey: "listing/source.webp",
      publicUrl: "https://assets.test/source.webp",
      byteSize: 1234,
      generatedAt: "2026-01-01T00:00:00.000Z",
    };
    const nested = {
      ...payload,
      shipFromAddress: {
        ...payload.shipFromAddress,
        verification: {
          status: "verified",
          source: "test",
          checkedAt: "2026-01-01T00:00:00.000Z",
          suggestedAddress: payload.shipFromAddress,
          messages: ["Verified"],
        },
      },
      productMeasureSnapshot: {
        catalogItemId: "cat_card",
        productId: "cat_card::",
        selectedOptions: [],
        measureVersion: "pm_1",
        unitLengthInches: 3.5,
        unitWidthInches: 2.5,
        unitHeightInches: 0.01,
        unitWeightOunces: 0.1,
        physicalFlags: ["bendable"],
        stackBehavior: "stackable-thickness",
        source: "profile",
        confidence: "measured",
      },
      gradedCard: {
        gradingCompany: "PSA",
        grade: "10",
        certificationNumber: null,
        population: { populationAtGrade: 1, populationHigher: 0, source: null, asOf: null },
        conditionDescriptors: [],
      },
      evidence: [
        {
          photoId: "lpho_1",
          originalFilename: null,
          altText: "Front",
          slotId: null,
          viewKind: null,
          status: "active",
          sortOrder: 0,
          capturedAt: null,
          uploadedAt: asset.generatedAt,
          assetRevision: "rev_1",
          replacesPhotoId: null,
          assetSet: { kind: "listing-photo", sourceHash: "hash_1", source: asset, variants: [] },
        },
      ],
    };
    expect(parseMarketplaceListingCreatedPayload(nested)).toBe(nested);
    for (const poison of [
      { ...nested, productMeasureSnapshot: { ...nested.productMeasureSnapshot, guessed: true } },
      { ...nested, productMeasureSnapshot: { ...nested.productMeasureSnapshot, unitWeightOunces: NaN } },
      {
        ...nested,
        gradedCard: { ...nested.gradedCard, population: { ...nested.gradedCard.population, guessed: true } },
      },
      {
        ...nested,
        shipFromAddress: {
          ...nested.shipFromAddress,
          verification: { ...nested.shipFromAddress.verification, status: { guessed: true } },
        },
      },
      {
        ...nested,
        evidence: [
          { ...nested.evidence[0], assetSet: { ...nested.evidence[0]!.assetSet, source: { ...asset, guessed: true } } },
        ],
      },
    ])
      expect(() => parseMarketplaceListingCreatedPayload(poison)).toThrow();
  });
  it("leaves prior-schema events byte-identical", () => {
    const {
      schemaVersion: _version,
      publicationScope: _scope,
      nativeVisibility: _visibility,
      nativeFeeState: _fees,
      ...legacy
    } = payload;
    expect(parseMarketplaceListingCreatedPayload(legacy)).toBe(legacy);
    expect(JSON.stringify(parseMarketplaceListingCreatedPayload(legacy))).toBe(JSON.stringify(legacy));
  });
  it.each([
    { ...payload, schemaVersion: 3 },
    { ...payload, nativeVisibility: "enabled" },
    { ...payload, publicationScope: undefined },
    { ...payload, termsAgreementId: "native-terms" },
    { ...payload, feeLocks: [{}] },
    { ...payload, guessed: true },
    { ...payload, priceCurrencyCode: "ZZZ" },
    { ...payload, priceAmount: "10" },
    { ...payload, priceAmount: 10 },
    { ...payload, priceCurrencyCode: undefined },
    { ...payload, quantityCap: Number.MAX_SAFE_INTEGER + 1 },
    { ...payload, quantityCap: Infinity },
    { ...payload, purchaseLimits: { ...payload.purchaseLimits, guessed: 1 } },
    { ...payload, purchaseLimits: { ...payload.purchaseLimits, maxUnitsPerOrder: NaN } },
    { ...payload, shipFromAddress: { ...payload.shipFromAddress, guessed: true } },
    { ...payload, selectedOptions: [{ dimensionId: "form", optionId: "raw", guessed: true }] },
    { ...payload, productMeasureSnapshot: { unitWeightOunces: Infinity } },
  ])("refuses partial, poisoned, recursively open or unsafe schema 2 facts: %j", (poisoned) => {
    expect(() => parseMarketplaceListingCreatedPayload(poisoned)).toThrow();
  });
});

const modernSuspendedPayload: IdentityAccountSuspendedPayload = {
  enforcement: {
    version: 1,
    enforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FAV",
    reason: "policy-violation",
    reference: null,
  },
};
const legacySuspendedPayload: IdentityAccountSuspendedPayload = {};
const missingSuspendedVersion: IdentityAccountSuspendedPayload = {
  // @ts-expect-error a partial modern payload is corrupt rather than legacy.
  enforcement: {
    enforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FAV",
    reason: "policy-violation",
    reference: null,
  },
};
const missingReactivatedVersion: IdentityAccountReactivatedPayload = {
  // @ts-expect-error every modern reactivation payload requires the version discriminator.
  enforcement: {
    enforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FAW",
    reason: "appeal-upheld",
    reference: null,
  },
};
const missingClosedVersion: IdentityAccountClosedPayload = {
  // @ts-expect-error every modern closure payload requires the version discriminator.
  enforcement: {
    enforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FAX",
    reason: "operator-other",
    reference: null,
  },
};

const enforcedAutoUnlistedPayload: MarketplaceListingAutoUnlistedEnforcedPayload = {
  reportId: "rpt_01ARYZ6S41TSV4RRFFQ69G5FAV",
  reportCount: 3,
  threshold: 3,
  autoUnlistedAt: "2026-10-06T12:00:00.000Z",
  listingEnforcement: {
    version: 1,
    listingEnforcementActionId: "lea_01ARYZ6S41TSV4RRFFQ69G5FAV",
    accountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAV",
    source: "automatic-report-threshold",
    sourceActionId: "rpt_01ARYZ6S41TSV4RRFFQ69G5FAV",
    occurredAt: "2026-10-06T12:00:00.000Z",
  },
};
const legacyAutoUnlistedPayload: MarketplaceListingAutoUnlistedPayload = {
  reportId: "rpt_legacy",
  reportCount: 3,
  threshold: 3,
  autoUnlistedAt: "2026-07-01T00:00:00.000Z",
};
const operatorUnlistedPayload: MarketplaceListingOperatorUnlistedPayload = {
  listingEnforcement: {
    version: 1,
    listingEnforcementActionId: "lea_01ARYZ6S41TSV4RRFFQ69G5FAW",
    accountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAV",
    source: "operator-unlist",
    sourceActionId: "rca_01ARYZ6S41TSV4RRFFQ69G5FAV",
    occurredAt: "2026-10-06T07:30:00.000-05:00",
  },
};
const missingOperatorVersion: MarketplaceListingOperatorUnlistedPayload = {
  // @ts-expect-error a partial listing enforcement record is corrupt.
  listingEnforcement: {
    listingEnforcementActionId: "lea_01ARYZ6S41TSV4RRFFQ69G5FAW",
    accountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAV",
    source: "operator-unlist",
    sourceActionId: "rca_01ARYZ6S41TSV4RRFFQ69G5FAV",
    occurredAt: "2026-10-06T07:30:00.000-05:00",
  },
};

const shardDirectory = path.join(import.meta.dirname, "public-event-payloads");
const aggregateFileName = "index.ts";

const validCollectionsSavedListReport = {
  reportId: "report_opaque",
  targetType: "saved-list",
  targetId: "saved-list_opaque",
  targetOwnerAccountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAV",
  reporterKind: "account",
  reporterKey: "acc_01ARYZ6S41TSV4RRFFQ69G5FAW",
  reporterAccountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAW",
  reason: "spam",
  submittedAt: "2026-10-06T07:30:00.123456789-05:00",
} as const satisfies CollectionsSavedListReportSubmittedPayload;

const validVisitorCollectionsSavedListReport = {
  ...validCollectionsSavedListReport,
  reporterKind: "visitor",
  reporterKey: "A23456789012345678901234567890123456789012_",
  reporterAccountId: null,
} as const satisfies CollectionsSavedListReportSubmittedPayload;

// @ts-expect-error visitor reports never carry an account identity.
const invalidVisitorReporterArm: CollectionsSavedListReportSubmittedPayload = {
  ...validVisitorCollectionsSavedListReport,
  reporterAccountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAW",
};
void invalidVisitorReporterArm;

// @ts-expect-error account reports must use an account reporter key.
const invalidAccountReporterKey: CollectionsSavedListReportSubmittedPayload = {
  ...validCollectionsSavedListReport,
  reporterKey: validVisitorCollectionsSavedListReport.reporterKey,
};
void invalidAccountReporterKey;

// @ts-expect-error account reports must carry an account identity.
const invalidAccountReporterId: CollectionsSavedListReportSubmittedPayload = {
  ...validCollectionsSavedListReport,
  reporterAccountId: null,
};
void invalidAccountReporterId;

describe("Collections Saved List report-submitted payload", () => {
  it("publishes one exact payload identity through the aggregate and deep specifier", () => {
    expect(collectionsSavedListReportReasons).toEqual(["spam", "prohibited-content", "harassment", "other"]);
    expectTypeOf<
      CollectionsEventPayloads["collections.saved-list.report-submitted"]
    >().toEqualTypeOf<CollectionsSavedListReportSubmittedPayload>();
    expectTypeOf<DeepCollectionsEventPayloads>().toEqualTypeOf<CollectionsEventPayloads>();
    expectTypeOf<
      ChaseSetsEventPayloads["collections.saved-list.report-submitted"]
    >().toEqualTypeOf<CollectionsSavedListReportSubmittedPayload>();
  });

  it("accepts account and visitor rows and preserves no input values in errors", () => {
    const withSecret = { ...validVisitorCollectionsSavedListReport, capabilitySecret: "SECRET_SENTINEL" };
    expect(() => parseCollectionsSavedListReportSubmittedPayload(withSecret)).toThrowError(
      expect.not.objectContaining({ message: expect.stringContaining("SECRET_SENTINEL") }),
    );
    const badDigest = { ...validVisitorCollectionsSavedListReport, reporterKey: "DIGEST_SENTINEL" };
    expect(() => parseCollectionsSavedListReportSubmittedPayload(badDigest)).toThrowError(
      expect.not.objectContaining({ message: expect.stringContaining("DIGEST_SENTINEL") }),
    );
  });

  it.each(
    collectionsSavedListReportReasons.flatMap((reason) => [
      { ...validCollectionsSavedListReport, reason },
      { ...validVisitorCollectionsSavedListReport, reason },
    ]),
  )("accepts every valid %s row", (row) => {
    expect(parseCollectionsSavedListReportSubmittedPayload(row)).toEqual(row);
  });

  it("accepts named Accounts as owner and reporter", () => {
    const row = {
      ...validCollectionsSavedListReport,
      targetOwnerAccountId: "acc_seed_demo_account",
      reporterKey: "acc_platform_admin",
      reporterAccountId: "acc_platform_admin",
    };
    expect(parseCollectionsSavedListReportSubmittedPayload(row)).toEqual(row);
  });

  it.each<readonly [string, unknown, string]>([
    [
      "impossible owner",
      { ...validCollectionsSavedListReport, targetOwnerAccountId: "acc_1 2" },
      "targetOwnerAccountId must be",
    ],
    ["null", null, "must be an object"],
    ["array", [validCollectionsSavedListReport], "must be an object"],
    ["missing key", Object.fromEntries(Object.entries(validCollectionsSavedListReport).slice(1)), "missing key"],
    ["unknown key", { ...validCollectionsSavedListReport, capabilitySecret: "SECRET_SENTINEL" }, "unknown key"],
    ["padded id", { ...validCollectionsSavedListReport, targetId: " saved-list_opaque" }, "IDs must be"],
    ["wrong target", { ...validCollectionsSavedListReport, targetType: "list" }, "targetType must be"],
    ["wrong reason", { ...validCollectionsSavedListReport, reason: "other-reason" }, "reason is invalid"],
    [
      "wrong reporter kind",
      { ...validVisitorCollectionsSavedListReport, reporterKind: "admin" },
      "reporterKind must be",
    ],
    [
      "timezone-free",
      { ...validCollectionsSavedListReport, submittedAt: "2026-10-06T07:30:00" },
      "submittedAt must be",
    ],
    ["non-string reportId", { ...validCollectionsSavedListReport, reportId: 123 }, "IDs must be"],
    ["non-string targetId", { ...validCollectionsSavedListReport, targetId: ["saved-list_opaque"] }, "IDs must be"],
    [
      "account mismatch",
      { ...validCollectionsSavedListReport, reporterKey: "acc_01ARYZ6S41TSV4RRFFQ69G5FAV" },
      "account reporter must match",
    ],
    [
      "visitor account",
      { ...validVisitorCollectionsSavedListReport, reporterAccountId: "acc_01ARYZ6S41TSV4RRFFQ69G5FAW" },
      "visitor reporter must use",
    ],
    [
      "visitor digest",
      { ...validVisitorCollectionsSavedListReport, reporterKey: "short" },
      "visitor reporter must use",
    ],
    ["lowercase t", { ...validCollectionsSavedListReport, submittedAt: "2026-10-06t07:30:00Z" }, "submittedAt must be"],
    [
      "space separator",
      { ...validCollectionsSavedListReport, submittedAt: "2026-10-06 07:30:00Z" },
      "submittedAt must be",
    ],
    ["leap second", { ...validCollectionsSavedListReport, submittedAt: "2026-10-06T07:30:60Z" }, "submittedAt must be"],
    [
      "too many fraction digits",
      { ...validCollectionsSavedListReport, submittedAt: "2026-10-06T07:30:00.1234567890Z" },
      "submittedAt must be",
    ],
    [
      "impossible calendar",
      { ...validCollectionsSavedListReport, submittedAt: "2026-02-30T07:30:00Z" },
      "submittedAt must be",
    ],
  ])("rejects %s", (_label, value, message) => {
    expect(() => parseCollectionsSavedListReportSubmittedPayload(value)).toThrowError(
      expect.objectContaining({ message: expect.stringContaining(message) }),
    );
  });
});

describe("Order Group post-Fulfillment-shard registration", () => {
  it("registers each exact payload type in the owning shard and aggregate", () => {
    expectTypeOf<Pick<ChaseSetsEventPayloads, OrderGroupFactType>>().toEqualTypeOf<OrderGroupEventPayloads>();
    expectTypeOf<Pick<OrderingEventPayloads, Extract<OrderGroupFactType, `ordering.${string}`>>>().toEqualTypeOf<
      Pick<OrderGroupEventPayloads, Extract<OrderGroupFactType, `ordering.${string}`>>
    >();
    expectTypeOf<Pick<FulfillmentEventPayloads, Extract<OrderGroupFactType, `fulfillment.${string}`>>>().toEqualTypeOf<
      Pick<OrderGroupEventPayloads, Extract<OrderGroupFactType, `fulfillment.${string}`>>
    >();
  });

  it("censuses every landed shard for collisions and rejects parallel namespaces", () => {
    const registrations = listShardModules(shardDirectory).flatMap((file) =>
      [...readFileSync(path.join(shardDirectory, file), "utf8").matchAll(/^\s*"([^"]+)":/gm)].map((match) => ({
        type: match[1],
        file,
      })),
    );
    const groupRegistrations = registrations.filter(
      ({ type }) => type.includes("order-group.") || type.includes("shipment-group."),
    );
    expect(groupRegistrations).toHaveLength(9);
    expect(groupRegistrations.map(({ type }) => type).sort()).toEqual(Object.keys(orderGroupFactRegistry).sort());
    for (const { type, publisher, consumers } of Object.values(orderGroupFactRegistry)) {
      expect(registrations.filter((entry) => entry.type === type)).toEqual([{ type, file: `${publisher}.ts` }]);
      expect(consumers.length).toBeGreaterThan(0);
      expect(new Set(consumers).size).toBe(consumers.length);
    }
  });

  it("uses the canonical package codecs for registered public payloads", () => {
    expectTypeOf<
      import("@chase-sets/event-core/public-event-payloads").OrderGroupEventPayloads
    >().toEqualTypeOf<OrderGroupEventPayloads>();
    for (const { type, codec } of Object.values(orderGroupFactRegistry)) {
      expect(() => codec.decode({ eventType: type, payload: {} })).toThrow();
      expect(() => codec.decode({ eventType: `${type}.v1`, payload: {} })).toThrow();
    }
  });

  it("rejects each closed-schema discriminator for the public aggregate payload", () => {
    const formed = orderGroupFactRegistry["ordering.order-group.formed"];
    const payload: ChaseSetsEventPayloads["ordering.order-group.formed"] = {
      contractVersion: "order-group-admission/v1",
      requestId: "request-1",
      sourceGeneration: 0,
      draftKey: "draft-1",
      anchorShipmentId: "shp_01ARYZ6S41TSV4RRFFQ69G5FAV",
      anchorOrderId: "ord_01ARYZ6S41TSV4RRFFQ69G5FAV",
      proposedMemberOrderId: "ord_01ARYZ6S41TSV4RRFFQ69G5FAW",
      groupId: "ogr_01ARYZ6S41TSV4RRFFQ69G5FAV",
      quoteFingerprint: "quote-1",
      memberOrderIds: ["ord_01ARYZ6S41TSV4RRFFQ69G5FAV", "ord_01ARYZ6S41TSV4RRFFQ69G5FAW"],
      formedAt: "2026-10-03T20:00:00Z",
      anchorOrderVersion: 4,
      stagedMemberOrderVersion: 1,
    };
    expect(formed.codec.encode(formed.codec.decode({ eventType: formed.type, payload }))).toEqual({
      eventType: formed.type,
      payload,
    });
    const { quoteFingerprint: omitted, ...missing } = payload;
    expect(omitted).toBe("quote-1");
    const invalid = {
      missing,
      extra: { ...payload, buyerEmail: "private" },
      malformed: { ...payload, groupId: "ogr_not-a-ulid" },
      cardinality: { ...payload, memberOrderIds: [payload.anchorOrderId] },
      version: { ...payload, contractVersion: "order-group-admission/v0" },
      nestedExtra: {
        ...payload,
        memberOrderIds: [{ id: payload.anchorOrderId, extra: true }, payload.proposedMemberOrderId],
      },
      dateOnly: { ...payload, formedAt: "2026-10-03" },
      outOfRange: { ...payload, anchorOrderVersion: Number.MAX_SAFE_INTEGER + 1 },
    };
    for (const [discriminator, candidate] of Object.entries(invalid)) {
      expect(() => formed.codec.decode({ eventType: formed.type, payload: candidate }), discriminator).toThrow();
    }
    const { memberOrderIds: members, stagedMemberOrderVersion: staged, formedAt, ...identity } = payload;
    expect(members).toHaveLength(2);
    expect(staged).toBe(1);
    const aborted = orderGroupFactRegistry["ordering.order-group.admission-aborted"];
    expect(() =>
      aborted.codec.decode({
        eventType: aborted.type,
        payload: { ...identity, abortedAt: formedAt, reason: "staging-failed" },
      }),
    ).toThrow();
  });
});

describe("marketplace listing enforcement payloads", () => {
  const automatic = enforcedAutoUnlistedPayload.listingEnforcement;
  const operator = operatorUnlistedPayload.listingEnforcement;
  const auto = (overrides: Readonly<Record<string, unknown>>) => ({ ...enforcedAutoUnlistedPayload, ...overrides });
  const autoEnforcement = (overrides: Readonly<Record<string, unknown>>) =>
    auto({ listingEnforcement: { ...automatic, ...overrides } });
  const operatorEnforcement = (overrides: Readonly<Record<string, unknown>>) => ({
    listingEnforcement: { ...operator, ...overrides },
  });
  const without = (value: Readonly<Record<string, unknown>>, key: string) =>
    Object.fromEntries(Object.entries(value).filter(([candidate]) => candidate !== key));

  it("types each source with its own typed ULID and keeps the operator payload closed", () => {
    expectTypeOf<MarketplaceAutomaticListingEnforcementData["sourceActionId"]>().toEqualTypeOf<`rpt_${string}`>();
    expectTypeOf<MarketplaceOperatorListingEnforcementData["sourceActionId"]>().toEqualTypeOf<`rca_${string}`>();
    expectTypeOf<
      MarketplaceOperatorListingEnforcementData["listingEnforcementActionId"]
    >().toEqualTypeOf<`lea_${string}`>();
    expectTypeOf(
      parseMarketplaceListingAutoUnlistedPayload,
    ).returns.toEqualTypeOf<MarketplaceListingAutoUnlistedPayload>();
    expect(missingOperatorVersion).toHaveProperty("listingEnforcement");
  });

  it("round-trips modern payloads and returns historical automatic payloads unchanged", () => {
    expect(parseMarketplaceListingAutoUnlistedPayload(enforcedAutoUnlistedPayload)).toEqual(
      enforcedAutoUnlistedPayload,
    );
    expect(parseMarketplaceListingOperatorUnlistedPayload(operatorUnlistedPayload)).toEqual(operatorUnlistedPayload);
    expect(parseMarketplaceListingAutoUnlistedPayload(legacyAutoUnlistedPayload)).toBe(legacyAutoUnlistedPayload);
  });

  it.each<readonly [string, unknown]>([
    ...["reportId", "reportCount", "threshold", "autoUnlistedAt"].map(
      (key) => [`missing ${key}`, without(enforcedAutoUnlistedPayload, key)] as const,
    ),
    ...Object.keys(automatic).map(
      (key) => [`missing nested ${key}`, auto({ listingEnforcement: without(automatic, key) })] as const,
    ),
    ["an extra field", auto({ note: "free text" })],
    ["an extra nested field", autoEnforcement({ reason: "spam" })],
    ["null enrichment", auto({ listingEnforcement: null })],
    ["array enrichment", auto({ listingEnforcement: [automatic] })],
    ["an unknown version", autoEnforcement({ version: 2 })],
    ["a string version", autoEnforcement({ version: "1" })],
    ["the operator source", autoEnforcement({ source: "operator-unlist", sourceActionId: operator.sourceActionId })],
    ["an unknown source", autoEnforcement({ source: "manual" })],
    ["a source differing from the report", autoEnforcement({ sourceActionId: "rpt_01ARYZ6S41TSV4RRFFQ69G5FAW" })],
    ["a time differing from the removal", autoEnforcement({ occurredAt: "2026-10-06T12:00:01.000Z" })],
    [
      "an account enforcement identity",
      autoEnforcement({ listingEnforcementActionId: "enf_01ARYZ6S41TSV4RRFFQ69G5FAV" }),
    ],
    ["a lowercase identity", autoEnforcement({ listingEnforcementActionId: "lea_01aryz6s41tsv4rrffq69g5fav" })],
    ["an empty owner", autoEnforcement({ accountId: "" })],
    ["a padded owner", autoEnforcement({ accountId: " acc_01ARYZ6S41TSV4RRFFQ69G5FAV" })],
    [
      "a non-canonical report",
      auto({ reportId: "rpt_1", listingEnforcement: { ...automatic, sourceActionId: "rpt_1" } }),
    ],
    ["a below-threshold count", auto({ reportCount: 2 })],
    ["a zero threshold", auto({ reportCount: 0, threshold: 0 })],
    ["a fractional count", auto({ reportCount: 3.5 })],
    [
      "a date-only time",
      auto({ autoUnlistedAt: "2026-10-06", listingEnforcement: { ...automatic, occurredAt: "2026-10-06" } }),
    ],
    [
      "a zoneless time",
      auto({
        autoUnlistedAt: "2026-10-06T12:00:00",
        listingEnforcement: { ...automatic, occurredAt: "2026-10-06T12:00:00" },
      }),
    ],
    [
      "an impossible calendar day",
      auto({
        autoUnlistedAt: "2026-02-30T12:00:00Z",
        listingEnforcement: { ...automatic, occurredAt: "2026-02-30T12:00:00Z" },
      }),
    ],
  ])("rejects an automatic payload with %s", (_case, payload) => {
    expect(() => parseMarketplaceListingAutoUnlistedPayload(payload)).toThrow();
  });

  it.each<readonly [string, unknown]>([
    ["an empty payload", {}],
    ["an extra field", { ...operatorUnlistedPayload, reportId: automatic.sourceActionId }],
    ...Object.keys(operator).map(
      (key) => [`missing nested ${key}`, { listingEnforcement: without(operator, key) }] as const,
    ),
    ["an extra nested field", operatorEnforcement({ note: "free text" })],
    ["an unknown version", operatorEnforcement({ version: 0 })],
    ["the automatic source", { listingEnforcement: automatic }],
    ["a report prefix under the operator source", operatorEnforcement({ sourceActionId: automatic.sourceActionId })],
    ["an operator source id under the automatic source", operatorEnforcement({ source: "automatic-report-threshold" })],
    ["an out-of-range hour", operatorEnforcement({ occurredAt: "2026-10-06T24:00:00Z" })],
    ["an out-of-range offset", operatorEnforcement({ occurredAt: "2026-10-06T07:30:00+24:00" })],
    ["a date-only time", operatorEnforcement({ occurredAt: "2026-10-06" })],
  ])("rejects an operator payload with %s", (_case, payload) => {
    expect(() => parseMarketplaceListingOperatorUnlistedPayload(payload)).toThrow();
  });
});

function listShardModules(directory: string): readonly string[] {
  return readdirSync(directory)
    .filter((entry) => entry.endsWith(".ts") && entry !== aggregateFileName)
    .sort();
}

function listAggregateReExports(aggregateSource: string): readonly string[] {
  return [...aggregateSource.matchAll(/^export \* from "\.\/([\w-]+)";$/gm)].map((match) => `${match[1]}.ts`).sort();
}

/**
 * The shard directory and the aggregate's re-export list must be the same set. An
 * unwired module is a context map silently missing from `ChaseSetsEventPayloads`; a
 * dangling re-export is a module that no longer exists.
 */
function partitionShardModules(moduleFileNames: readonly string[], reExportedFileNames: readonly string[]) {
  const reExported = new Set(reExportedFileNames);
  const present = new Set(moduleFileNames);

  return {
    unwiredModules: moduleFileNames.filter((fileName) => !reExported.has(fileName)),
    danglingReExports: reExportedFileNames.filter((fileName) => !present.has(fileName)),
  };
}

describe("marketplace Offer lifecycle payloads", () => {
  it("registers paused, resumed and withdrawn on one closed buyer lifecycle payload", () => {
    expectTypeOf<
      ChaseSetsEventPayloads["marketplace.offer.paused"]
    >().toEqualTypeOf<MarketplaceOfferLifecyclePayload>();
    expectTypeOf<
      ChaseSetsEventPayloads["marketplace.offer.resumed"]
    >().toEqualTypeOf<MarketplaceOfferLifecyclePayload>();
    expectTypeOf<
      ChaseSetsEventPayloads["marketplace.offer.withdrawn"]
    >().toEqualTypeOf<MarketplaceOfferLifecyclePayload>();
    expectTypeOf<keyof MarketplaceOfferLifecyclePayload>().toEqualTypeOf<"offerId" | "buyerAccountId" | "at">();
  });
});

describe("Listing Removal Directive contract", () => {
  const directive = {
    actionId: "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    listingId: "lst_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    operatorUserId: null,
    directedAt: "2026-10-06T09:00:00.000-05:00",
  };
  it("accepts exactly four fields and preserves timezone instants and a nullable actor", () => {
    expect(parsePlatformOperationsListingRemovalDirectedPayload(directive)).toEqual(directive);
    expect(
      parsePlatformOperationsListingRemovalDirectedPayload({
        ...directive,
        operatorUserId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        directedAt: "2026-10-06T14:00:00.000Z",
      }),
    ).toMatchObject({ operatorUserId: "usr_01ARZ3NDEKTSV4RRFFQ69G5FAV", directedAt: "2026-10-06T14:00:00.000Z" });
  });
  it.each([
    ["a listing the Create Listing page named", { listingId: "lst_f46cffe263134fbdaa36159b52f24c09" }],
    ["a listing a Sell List confirmation named", { listingId: "lst_slc_chk_01_sll-2" }],
    ["the bootstrap platform admin", { operatorUserId: "usr_platform_admin" }],
  ])("accepts %s", (_case, ids) => {
    expect(parsePlatformOperationsListingRemovalDirectedPayload({ ...directive, ...ids })).toEqual({
      ...directive,
      ...ids,
    });
  });
  it.each([
    null,
    [],
    {},
    { ...directive, actionId: "rca_1" },
    { ...directive, actionId: "rca_f46cffe263134fbdaa36159b52f24c09" },
    { ...directive, listingId: "rev_01ARZ3NDEKTSV4RRFFQ69G5FAV" },
    { ...directive, listingId: "lst_" },
    { ...directive, listingId: "lst_1 " },
    { ...directive, listingId: "lst_1/2" },
    { ...directive, operatorUserId: "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV" },
    { ...directive, operatorUserId: "usr_" },
    { ...directive, operatorUserId: "usr_a b" },
    { ...directive, operatorUserId: undefined },
    { ...directive, extra: true },
    { ...directive, directedAt: "2026-02-30T12:00:00Z" },
    { ...directive, directedAt: "2026-10-06" },
    { ...directive, directedAt: "2026-10-06T12:00:00" },
    { ...directive, directedAt: "2026-10-06T24:00:00Z" },
    { ...directive, directedAt: "2026-10-06T12:00:00+00:60" },
  ])("rejects malformed or open payload %j", (value) => {
    expect(() => parsePlatformOperationsListingRemovalDirectedPayload(value)).toThrow();
  });
});

describe("public event payload shard partition", () => {
  it("channel-order-observation-callers: registers accepted and PII-free status facts in the Channels shard", () => {
    expectTypeOf<ChaseSetsEventPayloads["channels.order-fulfillment-observation.accepted"]>().toEqualTypeOf<
      ChannelOrderFulfillmentAcceptedPayload | ChannelOrderFulfillmentAcceptedInPartsPayload
    >();
    // A consumer that only knows whole orders must find no lines on the event that completes the parts.
    expectTypeOf<
      Extract<keyof ChannelOrderFulfillmentAcceptedInPartsPayload, "lines" | "shipTo">
    >().toEqualTypeOf<never>();
    // It would take a missing status for a cancellation.
    expectTypeOf<ChannelOrderFulfillmentAcceptedInPartsPayload["status"]>().toEqualTypeOf<
      ChannelOrderFulfillmentAcceptedPayload["status"]
    >();
    expectTypeOf<
      ChaseSetsEventPayloads["channels.order-fulfillment-observation.status-changed"]
    >().toEqualTypeOf<ChannelOrderFulfillmentStatusChangedPayload>();
    expectTypeOf<
      Extract<keyof ChannelOrderFulfillmentStatusChangedPayload, "shipTo" | "lines" | "productAmount">
    >().toEqualTypeOf<never>();
  });
  const moduleFileNames = listShardModules(shardDirectory);
  const reExportedFileNames = listAggregateReExports(
    readFileSync(path.join(shardDirectory, aggregateFileName), "utf8"),
  );

  it("re-exports every shard module from the aggregate and nothing that is missing", () => {
    expect(moduleFileNames.length).toBeGreaterThan(0);
    expect(partitionShardModules(moduleFileNames, reExportedFileNames)).toEqual({
      unwiredModules: [],
      danglingReExports: [],
    });
  });

  it("fails when a module in the shard directory is not wired into the aggregate", () => {
    const withOrphan = [...moduleFileNames, "orphaned-context.ts"].sort();

    expect(partitionShardModules(withOrphan, reExportedFileNames)).toEqual({
      unwiredModules: ["orphaned-context.ts"],
      danglingReExports: [],
    });
  });

  it("fails when the aggregate re-exports a module that does not exist", () => {
    const withDangling = [...reExportedFileNames, "removed-context.ts"].sort();

    expect(partitionShardModules(moduleFileNames, withDangling)).toEqual({
      unwiredModules: [],
      danglingReExports: ["removed-context.ts"],
    });
  });
});

describe("public event payload runtime value exports", () => {
  it("exports the closed account enforcement reason vocabularies", () => {
    expect(accountEnforcementReasonCodes).toEqual([
      "policy-violation",
      "fulfillment-failure",
      "payment-risk",
      "identity-verification",
      "seller-requested",
      "operator-other",
    ]);
    expect(accountEnforcementReversalReasonCodes).toEqual([
      "appeal-upheld",
      "issue-resolved",
      "operator-error",
      "operator-other",
    ]);
    expect([
      modernSuspendedPayload,
      legacySuspendedPayload,
      missingSuspendedVersion,
      missingReactivatedVersion,
      missingClosedVersion,
    ]).toHaveLength(5);
  });

  it("exports the closed listing enforcement source vocabulary", () => {
    expect(marketplaceListingEnforcementSources).toEqual(["operator-unlist", "automatic-report-threshold"]);
  });

  it("exports the inventory hold purposes unchanged through the aggregate", () => {
    expect(inventoryHoldPurposes).toEqual(["order", "manual", "checkout", "pos", "channel", "transfer"]);
  });

  it("exports the inventory hold release reasons unchanged through the aggregate", () => {
    expect(inventoryHoldReleaseReasons).toEqual([
      "order-cancelled",
      "checkout-cancelled",
      "checkout-expired",
      "payment-deadline",
      "hold-collision",
      "manual",
      "superseded",
    ]);
  });

  it("exports the inventory restock decision outcomes unchanged through the aggregate", () => {
    expect(inventoryRestockDecisionOutcomes).toEqual(["restocked", "written-off"]);
  });

  it("exports the closed Inventory offline-sale channels", () => {
    expect(inventoryOfflineSaleChannels).toEqual(["in-store", "card-show", "other"]);
  });
});

/** Mutual-assignability identity: assignable-in-both-directions is not enough to catch a narrowed union. */
type IsExactly<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false;

/**
 * Compile-time oracle for the intersection and the cross-registration, enforced by
 * `pnpm run test:typecheck`. Indexing `ChaseSetsEventPayloads` with a real stream key
 * fails to compile if that context's map was dropped from the intersection, and
 * `IsExactly` fails if the payload behind the key drifted from the shard declaration.
 */
const aggregateTypeIdentity = {
  "auth.session.started": true satisfies IsExactly<
    ChaseSetsEventPayloads["auth.session.started"],
    AuthSessionStartedPayload
  >,
  "auth.session.revoked": true satisfies IsExactly<ChaseSetsEventPayloads["auth.session.revoked"], EmptyEventPayload>,
  "identity.founders-cohort.founder-number-claimed": true satisfies IsExactly<
    ChaseSetsEventPayloads["identity.founders-cohort.founder-number-claimed"],
    IdentityFounderNumberClaimedPayload
  >,
  "identity.account.suspended": true satisfies IsExactly<
    ChaseSetsEventPayloads["identity.account.suspended"],
    IdentityAccountSuspendedPayload
  >,
  "identity.account.reactivated": true satisfies IsExactly<
    ChaseSetsEventPayloads["identity.account.reactivated"],
    IdentityAccountReactivatedPayload
  >,
  "identity.account.closed": true satisfies IsExactly<
    ChaseSetsEventPayloads["identity.account.closed"],
    IdentityAccountClosedPayload
  >,
  "marketplace.listing.auto-unlisted": true satisfies IsExactly<
    ChaseSetsEventPayloads["marketplace.listing.auto-unlisted"],
    MarketplaceListingAutoUnlistedLegacyPayload | MarketplaceListingAutoUnlistedEnforcedPayload
  >,
  "marketplace.listing.operator-unlisted": true satisfies IsExactly<
    ChaseSetsEventPayloads["marketplace.listing.operator-unlisted"],
    MarketplaceListingOperatorUnlistedPayload
  >,
  "checkout.session.cancelled": true satisfies IsExactly<
    ChaseSetsEventPayloads["checkout.session.cancelled"],
    CheckoutSessionCancelledPayload
  >,
  "checkout.sell-list.checkout-confirmed": true satisfies IsExactly<
    ChaseSetsEventPayloads["checkout.sell-list.checkout-confirmed"],
    CheckoutSellListConfirmedPayload
  >,
  "inventory.hold.placed": true satisfies IsExactly<
    ChaseSetsEventPayloads["inventory.hold.placed"],
    InventoryHoldPlacedPayload
  >,
  "inventory.item.created": true satisfies IsExactly<
    ChaseSetsEventPayloads["inventory.item.created"],
    InventoryItemCreatedPayload
  >,
  "inventory.item.offline-sale-recorded": true satisfies IsExactly<
    ChaseSetsEventPayloads["inventory.item.offline-sale-recorded"],
    InventoryItemOfflineSaleRecordedPayload
  >,
  "inventory.external-channel-sale.recorded": true satisfies IsExactly<
    ChaseSetsEventPayloads["inventory.external-channel-sale.recorded"],
    InventoryExternalChannelSaleRecordedPayload
  >,
  "inventory.external-channel-sale.cancelled": true satisfies IsExactly<
    ChaseSetsEventPayloads["inventory.external-channel-sale.cancelled"],
    InventoryExternalChannelSaleCancelledPayload
  >,
  "inventory.channel-stock-allocation.set": true satisfies IsExactly<
    ChaseSetsEventPayloads["inventory.channel-stock-allocation.set"],
    InventoryChannelStockAllocationSetPayload
  >,
  "ordering.order.created": true satisfies IsExactly<
    ChaseSetsEventPayloads["ordering.order.created"],
    OrderingOrderCreatedPayload
  >,
  "ordering.order.cancelled": true satisfies IsExactly<
    ChaseSetsEventPayloads["ordering.order.cancelled"],
    OrderingOrderCancelledPayload
  >,
  "marketplace.listing.created": true satisfies IsExactly<
    ChaseSetsEventPayloads["marketplace.listing.created"],
    MarketplaceListingCreatedPayload
  >,
  "marketplace.listing.price-updated": true satisfies IsExactly<
    ChaseSetsEventPayloads["marketplace.listing.price-updated"],
    MarketplaceListingPriceUpdatedPayload
  >,
  "marketplace.listing.published": true satisfies IsExactly<
    ChaseSetsEventPayloads["marketplace.listing.published"],
    MarketplaceListingPublishedPayload
  >,
  "payments.payment-captured": true satisfies IsExactly<
    ChaseSetsEventPayloads["payments.payment-captured"],
    PaymentCapturedPayload
  >,
  "fulfillment.shipment.created": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.created"],
    FulfillmentShipmentCreatedPayload
  >,
  "fulfillment.shipment.packing-started": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.packing-started"],
    FulfillmentShipmentPackingStartedPayload
  >,
  "fulfillment.shipment.package-prepared": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.package-prepared"],
    FulfillmentShipmentPackagePreparedPayload
  >,
  "fulfillment.shipment.label-attached": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.label-attached"],
    FulfillmentShipmentLabelAttachedPayload
  >,
  "fulfillment.shipment.label-refund-status-recorded": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.label-refund-status-recorded"],
    FulfillmentShipmentLabelRefundStatusRecordedPayload
  >,
  "fulfillment.shipment.dispatched": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.dispatched"],
    FulfillmentShipmentDispatchedPayload
  >,
  "fulfillment.shipment.delivered": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.delivered"],
    FulfillmentShipmentDeliveredPayload
  >,
  "fulfillment.shipment.cancelled": true satisfies IsExactly<
    ChaseSetsEventPayloads["fulfillment.shipment.cancelled"],
    FulfillmentShipmentCancelledPayload
  >,
  "payments.payment-refunded": true satisfies IsExactly<
    ChaseSetsEventPayloads["payments.payment-refunded"],
    PaymentRefundedPayload
  >,
  "payments.refund-requested": true satisfies IsExactly<
    ChaseSetsEventPayloads["payments.refund-requested"],
    PaymentRefundRequestedPayload
  >,
  "payments.refund-issued": true satisfies IsExactly<
    ChaseSetsEventPayloads["payments.refund-issued"],
    PaymentRefundIssuedPayload
  >,
  "payments.refund-failed": true satisfies IsExactly<
    ChaseSetsEventPayloads["payments.refund-failed"],
    PaymentRefundFailedPayload
  >,
  "settlement.support-hold.released.v1": true satisfies IsExactly<
    ChaseSetsEventPayloads["settlement.support-hold.released.v1"],
    SettlementSupportHoldReleasedPayload
  >,
  "support.support-request.remedy-authorized.v1": true satisfies IsExactly<
    ChaseSetsEventPayloads["support.support-request.remedy-authorized.v1"],
    SupportRequestPlatformCoverageEventPayloads["support.support-request.remedy-authorized.v1"]
  >,
  "public-presence.waitlist-signup.recorded": true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-signup.recorded"],
    WaitlistSignupRecordedPayload
  >,
  "experience.platform-feedback.submitted": true satisfies IsExactly<
    ChaseSetsEventPayloads["experience.platform-feedback.submitted"],
    PlatformFeedbackSubmittedPayload
  >,
} as const;

type IndependentlyComposedPublicEventKeys =
  | keyof CatalogEventPayloads
  | keyof ChannelsEventPayloads
  | keyof AuthEventPayloads
  | keyof IdentityEventPayloads
  | keyof DiscoveryEventPayloads
  | keyof CheckoutEventPayloads
  | keyof CollectionsEventPayloads
  | keyof FulfillmentEventPayloads
  | keyof InventoryEventPayloads
  | keyof OrderingEventPayloads
  | keyof MarketplaceEventPayloads
  | keyof PaymentsEventPayloads
  | keyof SettlementEventPayloads
  | keyof SupportRequestPlatformCoverageEventPayloads
  | keyof PublicPresenceEventPayloads
  | keyof PlatformOperationsEventPayloads;

const aggregateTypeIdentityCoversEveryRegisteredEvent = true satisfies IsExactly<
  IndependentlyComposedPublicEventKeys,
  keyof ChaseSetsEventPayloads
>;

const inventoryItemCreatedAcquisitionCurrencyContract = {
  currentCurrency: true satisfies IsExactly<
    NonNullable<InventoryItemCreatedPayload["acquisitionCostCurrencyCode"]>,
    string
  >,
  retainedCurrency: true satisfies IsExactly<
    InventoryItemCreatedPayload["acquisitionCostCurrencyCode"],
    string | null | undefined
  >,
} as const;

const marketplaceListingPriceCurrencyContract = {
  createdCurrentCurrency: true satisfies IsExactly<
    NonNullable<MarketplaceListingCreatedPayload["priceCurrencyCode"]>,
    string
  >,
  createdLegacyCurrency: true satisfies IsExactly<
    MarketplaceListingCreatedPayload["priceCurrencyCode"],
    string | null | undefined
  >,
  updatedCurrentCurrency: true satisfies IsExactly<
    NonNullable<MarketplaceListingPriceUpdatedPayload["priceCurrencyCode"]>,
    string
  >,
  updatedLegacyCurrency: true satisfies IsExactly<
    MarketplaceListingPriceUpdatedPayload["priceCurrencyCode"],
    string | null | undefined
  >,
} as const;

const externalChannelSaleLineMoneyContract = {
  shippingCollectedAmount: "4.50",
  channelFeeAmount: "1.25",
} as const satisfies Pick<InventoryExternalChannelSaleRecordedPayload, "shippingCollectedAmount" | "channelFeeAmount">;

const historicalFulfillmentShipmentDispatchedPayload = {
  shipmentId: "shp_01ARYZ6S41TSV4RRFFQ69G5FAV",
  dispatchedAt: "2026-04-01T00:00:00.000Z",
} as const satisfies FulfillmentShipmentDispatchedPayload;

const partiallyEnrichedFulfillmentShipmentDispatchedPayload = {
  shipmentId: "shp_01ARYZ6S41TSV4RRFFQ69G5FAV",
  orderId: "ord_01ARYZ6S41TSV4RRFFQ69G5FAV",
  dispatchedAt: "2026-04-01T00:00:00.000Z",
  // @ts-expect-error dispatch routing enrichment is all-or-nothing.
} as const satisfies FulfillmentShipmentDispatchedPayload;

const publicPresenceReferralTypeIdentity = {
  addressReserved: true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-address.reserved"],
    WaitlistAddressReservedPayload
  >,
  emailsStopped: true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-emails.stopped"],
    WaitlistEmailsStoppedPayload
  >,
  emailsResumed: true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-emails.resumed"],
    WaitlistEmailsResumedPayload
  >,
  reserved: true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-referral-code.reserved"],
    WaitlistReferralCodeReservedPayload
  >,
  issued: true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-referral-code.issued"],
    WaitlistReferralCodeIssuedPayload
  >,
  provisioned: true satisfies IsExactly<
    ChaseSetsEventPayloads["public-presence.waitlist-referral-link.provisioned"],
    WaitlistReferralLinkProvisionedPayload
  >,
} as const;

/**
 * The two Platform-Operations-owned action-recorded facts are registered inside
 * `MarketplaceEventPayloads` under their own `platform-operations.*` stream keys. The
 * types are Platform Operations' to own; the membership is the published contract and
 * must not migrate to a `platform-operations` map.
 */
const preservedCrossRegistration = {
  "platform operations registers listing-removal-directed": true satisfies IsExactly<
    PlatformOperationsEventPayloads["platform-operations.reported-content.listing-removal-directed"],
    PlatformOperationsListingRemovalDirectedPayload
  >,
  "marketplace registers listing-removal-directed": true satisfies IsExactly<
    MarketplaceEventPayloads["platform-operations.reported-content.listing-removal-directed"],
    PlatformOperationsListingRemovalDirectedPayload
  >,
  "aggregate resolves listing-removal-directed": true satisfies IsExactly<
    ChaseSetsEventPayloads["platform-operations.reported-content.listing-removal-directed"],
    PlatformOperationsListingRemovalDirectedPayload
  >,
  "marketplace map owns reported-content.action-recorded": true satisfies IsExactly<
    MarketplaceEventPayloads["platform-operations.reported-content.action-recorded"],
    PlatformOperationsReportedContentActionRecordedPayload
  >,
  "marketplace map owns risk-alert.action-recorded": true satisfies IsExactly<
    MarketplaceEventPayloads["platform-operations.risk-alert.action-recorded"],
    PlatformOperationsRiskAlertActionRecordedPayload
  >,
  "aggregate resolves reported-content.action-recorded": true satisfies IsExactly<
    ChaseSetsEventPayloads["platform-operations.reported-content.action-recorded"],
    PlatformOperationsReportedContentActionRecordedPayload
  >,
  "aggregate resolves risk-alert.action-recorded": true satisfies IsExactly<
    ChaseSetsEventPayloads["platform-operations.risk-alert.action-recorded"],
    PlatformOperationsRiskAlertActionRecordedPayload
  >,
} as const;

const enrichedOrderingCancelledPayload = {
  orderId: "ord_1",
  cancelledAt: "2026-03-31T00:00:00.000Z",
  reason: "buyer-cancelled",
  buyerEmail: "jane@example.com",
  buyerAccountId: "acc_buyer",
  statusBeforeCancellation: "pending-payment",
  reservationRequests: [],
} as const satisfies OrderingOrderCancelledPayload;

const historicalOrderingCancelledPayload = {
  orderId: "ord_1",
  cancelledAt: "2026-03-31T00:00:00.000Z",
  reason: "buyer-cancelled",
  buyerEmail: "jane@example.com",
  reservationRequests: [],
} as const satisfies OrderingOrderCancelledPayload;

const syntheticFutureOrderingCancelledPayload = {
  orderId: "ord_synthetic_future",
  cancelledAt: "2036-03-31T00:00:00.000Z",
  reason: "synthetic-future-reason",
  buyerEmail: null,
  buyerAccountId: "acc_synthetic_future",
  statusBeforeCancellation: "synthetic-future-status",
  reservationRequests: [],
} as const satisfies OrderingOrderCancelledPayload;

const explicitNullOrderingCancelledPayload = {
  orderId: "ord_explicit_null",
  cancelledAt: "2026-03-31T00:00:00.000Z",
  reason: null,
  buyerEmail: null,
  buyerAccountId: null,
  statusBeforeCancellation: null,
  reservationRequests: [],
} as const satisfies OrderingOrderCancelledPayload;

/**
 * The marketplace-owned fee-line snapshot is embedded by Ordering. One declaration must
 * back both shards, or a future edit could fork the fee line silently.
 */
const sharedFeeLineIdentity = {
  "ordering embeds the marketplace fee line": true satisfies IsExactly<
    NonNullable<
      NonNullable<OrderingOrderCreatedPayload["commercialTermsSnapshot"]>["marketplaceSalesFeeLines"]
    >[number],
    MarketplaceSalesFeeLineSnapshotPayload
  >,
} as const;

describe("public event payload aggregate composition", () => {
  it("keeps every context map in the ChaseSetsEventPayloads intersection", () => {
    expect(Object.values(aggregateTypeIdentity).every(Boolean)).toBe(true);
    expect(aggregateTypeIdentityCoversEveryRegisteredEvent).toBe(true);
    expect(Object.values(inventoryItemCreatedAcquisitionCurrencyContract).every(Boolean)).toBe(true);
  });

  it("publishes the persisted Inventory stock authority claim payload", () => {
    expectTypeOf<ChaseSetsEventPayloads["inventory.item.stock-authority-claimed"]>().toEqualTypeOf<
      Readonly<{
        itemId: InventoryItemId;
        authorityRef: string;
        operation: "hold-placement" | "stock-reduction";
        quantity: number;
      }>
    >();
  });

  it("publishes optional External Channel Sale line money on the existing v1 payload", () => {
    expect(externalChannelSaleLineMoneyContract).toEqual({
      shippingCollectedAmount: "4.50",
      channelFeeAmount: "1.25",
    });
  });

  it("preserves the historical optionality of the unversioned dispatch fact", () => {
    expect(historicalFulfillmentShipmentDispatchedPayload).toEqual({
      shipmentId: "shp_01ARYZ6S41TSV4RRFFQ69G5FAV",
      dispatchedAt: "2026-04-01T00:00:00.000Z",
    });
    expect(partiallyEnrichedFulfillmentShipmentDispatchedPayload).toHaveProperty("orderId");
  });

  it("public cancelled payload remains optional, open, and nullable", () => {
    type IncorrectCancelledPayload = Readonly<{
      orderId: string;
      cancelledAt: string;
      reason?: string | null;
      buyerEmail?: string | null;
      buyerAccountId?: string;
      statusBeforeCancellation?: "pending-reservation" | "pending-payment" | "ready-for-fulfillment";
      reservationRequests: readonly unknown[];
    }>;

    const invalidEnriched: IncorrectCancelledPayload = enrichedOrderingCancelledPayload;
    const invalidHistorical: IncorrectCancelledPayload = historicalOrderingCancelledPayload;
    // @ts-expect-error the intentionally closed decoder rejects a synthetic future status.
    const invalidFuture: IncorrectCancelledPayload = syntheticFutureOrderingCancelledPayload;
    // @ts-expect-error the intentionally non-nullable decoder rejects explicit nulls.
    const invalidNull: IncorrectCancelledPayload = explicitNullOrderingCancelledPayload;

    expect(enrichedOrderingCancelledPayload).toEqual({
      orderId: "ord_1",
      cancelledAt: "2026-03-31T00:00:00.000Z",
      reason: "buyer-cancelled",
      buyerEmail: "jane@example.com",
      buyerAccountId: "acc_buyer",
      statusBeforeCancellation: "pending-payment",
      reservationRequests: [],
    });
    expect(historicalOrderingCancelledPayload).toEqual({
      orderId: "ord_1",
      cancelledAt: "2026-03-31T00:00:00.000Z",
      reason: "buyer-cancelled",
      buyerEmail: "jane@example.com",
      reservationRequests: [],
    });
    expect(syntheticFutureOrderingCancelledPayload).toEqual({
      orderId: "ord_synthetic_future",
      cancelledAt: "2036-03-31T00:00:00.000Z",
      reason: "synthetic-future-reason",
      buyerEmail: null,
      buyerAccountId: "acc_synthetic_future",
      statusBeforeCancellation: "synthetic-future-status",
      reservationRequests: [],
    });
    expect(explicitNullOrderingCancelledPayload).toEqual({
      orderId: "ord_explicit_null",
      cancelledAt: "2026-03-31T00:00:00.000Z",
      reason: null,
      buyerEmail: null,
      buyerAccountId: null,
      statusBeforeCancellation: null,
      reservationRequests: [],
    });
    expect([invalidEnriched, invalidHistorical, invalidFuture, invalidNull]).toHaveLength(4);
  });

  it("keeps the Public Presence referral authority payloads in the aggregate", () => {
    expect(Object.values(publicPresenceReferralTypeIdentity).every(Boolean)).toBe(true);
  });

  it("keeps the platform-operations facts cross-registered in the marketplace map", () => {
    expect(Object.values(preservedCrossRegistration).every(Boolean)).toBe(true);
  });

  it("keeps ordering and marketplace on one fee-line declaration", () => {
    expect(Object.values(sharedFeeLineIdentity).every(Boolean)).toBe(true);
  });
});

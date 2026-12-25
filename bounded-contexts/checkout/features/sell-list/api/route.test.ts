import * as marketplaceRequest from "@chase-sets/marketplace/server";
import { SellListHandoffInterruptedError } from "./marketplace-handoff";
import { SellListPreparationRefusedError, staleReviewPlanError } from "./handoff-contracts";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { CheckoutApiEnv } from "../../../api";
import { CheckoutDomainError } from "../../../support/runtime-support/common";
import type { SellListConfirmationSummary, SellListSellerConfirmationEvidence } from "../domain/domain";
import type { SellListReadinessSnapshot } from "../domain/readiness";
import type { CheckoutObservabilityTelemetry } from "../../sessions/api/checkout-observability-telemetry";
import type { CheckoutSellListConfirmationRow } from "../read-model/queries";
import { createAccountSellListRoutes, createGuestSellListRoutes } from "./route";
import type { CheckoutSellListServices } from "./runtime";
import { checkoutOwnerRuntimeFixture, choices, fixtureLine } from "./owner-read.fixture";
import { createCheckoutApiClient } from "../../../client";

const readySellerReadiness: SellListReadinessSnapshot["sellerReadiness"] = {
  status: "ready",
  evidenceRevision: "slr_seller_evidence",
  payout: "ready",
  shipFrom: "ready",
  label: "ready",
  listingEvidence: "ready",
  risk: "ready",
  provider: "ready",
  freshness: "ready",
  outcomes: [
    { dimension: "ship-from", status: "ready", reason: "ready" },
    { dimension: "payout", status: "ready", reason: "ready" },
    { dimension: "label", status: "ready", reason: "ready" },
    { dimension: "listing-evidence", status: "ready", reason: "ready" },
    { dimension: "risk", status: "ready", reason: "ready" },
    { dimension: "provider", status: "ready", reason: "ready" },
    { dimension: "freshness", status: "ready", reason: "ready" },
  ],
};

function buildApp(
  options: Readonly<{
    actor: CheckoutApiEnv["Variables"]["actor"];
    services: CheckoutSellListServices;
    checkoutObservabilityTelemetry?: CheckoutObservabilityTelemetry;
  }>,
) {
  const app = new Hono<CheckoutApiEnv>();

  app.use("*", async (c, next) => {
    c.set("actor", options.actor);
    c.set(
      "context",
      options.actor
        ? {
            tenantId: "tnt_identity" as never,
            audit: {
              performedByUserId: options.actor.userId as never,
              forAccountId: options.actor.accountId as never,
            },
          }
        : null,
    );
    await next();
  });

  app.route("/account", createAccountSellListRoutes(options.services, options.checkoutObservabilityTelemetry));
  app.route("/guest", createGuestSellListRoutes(options.services));

  return app;
}

function createServices(): CheckoutSellListServices {
  return {
    addLine: vi.fn(async () => ({ lineId: "sll_1" as never, version: 1, status: "added" })),
    removeLine: vi.fn(async () => ({ lineId: "sll_1" as never, version: 2 })),
    confirmSellListCheckout: vi.fn<CheckoutSellListServices["confirmSellListCheckout"]>(async () => ({
      sellerAccountId: "acc_seller" as never,
      version: 3,
      status: "confirmed",
      confirmation: confirmationRow(),
      completedLineIds: ["sll_1" as never],
      sourceReceipts: [],
    })),
    getLatestConfirmation: vi.fn(async () => null),
    getConfirmation: vi.fn(async () => null),
    getPayoutReadiness: vi.fn(async () => ({
      account_id: "acc_seller",
      status: "ready",
      missing_requirements: [],
      updated_at: "2026-05-30T00:00:00.000Z",
    })),
    mergeSellListIntoAccount: vi.fn(async () => ({ mergedLineCount: 1 })),
    createReadinessSnapshot: vi.fn(async () => ({
      schemaVersion: "checkout.sell-list-readiness.v1",
      source: "sell-list",
      sourceRevision: "slr_source",
      snapshotId: "slr_ready",
      status: "ready",
      lineCount: 1,
      includedLineIds: ["sll_1"],
      unresolvedLineIds: [],
      lineOutcomes: [{ lineId: "sll_1", outcome: "checkout", reason: "ready", action: "selected-offer" }],
      sellerReadiness: readySellerReadiness,
      customerSafeFacts: ["Ready for seller checkout."],
    })),
    estimateGuestSale: vi.fn(async () => ({ payoutAmount: null, lines: [] })),
    listLines: vi.fn(async () => []),
    projectors: [],
  } as unknown as CheckoutSellListServices;
}

function confirmationRow(): CheckoutSellListConfirmationRow {
  return {
    seller_account_id: "acc_seller",
    confirmation_id: "slc_1",
    confirmed_at: "2026-05-30T00:00:00.000Z",
    readiness_evidence: {
      schemaVersion: "checkout.sell-list-readiness.v1",
      snapshotId: "slr_ready",
      sourceRevision: "slr_source",
      includedLineIds: ["sll_1"],
    },
    seller_evidence: sellerEvidence(),
    handoff_summary: handoffSummary(),
  };
}

function sellerEvidence(): SellListSellerConfirmationEvidence {
  return {
    shipFrom: {
      status: "ready",
      addressId: "adr_seller",
      country: "US",
      region: "KS",
      postalCode: "67202",
    },
    payout: {
      status: "ready",
      method: "saved-payout",
      readinessStatus: "ready",
      lastCheckedAt: "2026-05-30T00:00:00.000Z",
    },
    label: {
      status: "ready",
      preference: "prepaid-label",
    },
    risk: { status: "clear" },
    provider: { status: "ready" },
    freshness: { status: "current" },
  };
}

function handoffSummary(): SellListConfirmationSummary {
  return {
    acceptedOfferCount: 1,
    publishedListingCount: 0,
    skippedLineCount: 0,
    skippedReasons: [],
    lineOutcomes: [
      {
        lineId: "sll_1",
        itemTitle: "Charizard",
        status: "completed",
        action: "accepted-offer",
        quantity: 1,
        remainingQuantity: 0,
        detail: "Accepted reviewed offer.",
        references: { offerIds: ["off_1"] },
      },
    ],
    sideEffects: {
      sale: "handoff-recorded",
      label: "pending-downstream",
      payout: "pending-downstream",
      settlement: "pending-downstream",
      notification: "pending-downstream",
      accountHistory: "pending-downstream",
    },
  };
}

function sellerActor(): CheckoutApiEnv["Variables"]["actor"] {
  return {
    sessionId: "ses_1",
    tenantId: "tnt_identity",
    userId: "usr_seller",
    accountId: "acc_seller",
    membershipId: "mbr_seller",
    roleKey: "owner",
    permissions: ["listings.view", "offers.view"],
  };
}

function guestCheckoutActor(): CheckoutApiEnv["Variables"]["actor"] {
  return {
    sessionId: "guest:tok_1",
    tenantId: "tnt_identity",
    userId: "usr_guest_checkout",
    accountId: "acc_guest",
    membershipId: "guest:tok_1",
    roleKey: "guest-buyer",
    permissions: ["guest-checkout.manage"],
  };
}

describe("checkout sell list routes", () => {
  it("keeps an unknown write failure recoverable instead of claiming a validation refusal", async () => {
    const services = createServices();
    vi.mocked(services.addLine).mockRejectedValue(new Error("synthetic acknowledgement loss"));
    const response = await buildApp({ actor: sellerActor(), services }).request("/account/sell-list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ attemptId: "sell-list-route-synthetic" }),
    });
    expect(response.status).toBe(500);
  });

  it("maps a changed confirmation payload to 409, without falling back to the projection", async () => {
    const services = createServices();
    vi.mocked(services.confirmSellListCheckout).mockRejectedValue(
      new CheckoutDomainError("Sell List confirmation changed.", "checkout_confirmation_changed"),
    );
    const response = await buildApp({ actor: sellerActor(), services }).request("/account/sell-list/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        confirmationId: "slc_synthetic",
        readinessSnapshotId: "slr_ready",
        readinessSourceRevision: "slr_source",
        completedLineIds: ["sll_1"],
        sellerEvidence: sellerEvidence(),
        handoffSummary: handoffSummary(),
      }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "checkout_confirmation_changed" } });
    expect(services.getConfirmation).not.toHaveBeenCalled();
  });
  it.each(["manual", "saved"] as const)(
    "AC2 composes account readiness with %s choices, never a posted owner/status",
    async (kind) => {
      const f = checkoutOwnerRuntimeFixture();
      const app = buildApp({ actor: sellerActor(), services: f.services });
      const response = await app.request("/account/sell-list/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-sell-list-id": "anon_foreign" },
        body: JSON.stringify({
          ...choices,
          shipFrom: kind === "saved" ? { addressId: "adr_fixture" } : choices.shipFrom,
          sellerAccountId: "acc_foreign",
          sellerEvidence: sellerEvidence(),
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        readiness: {
          sellerReadiness: { status: "ready" },
          ownerReads: { owner: { kind: "account", accountId: "acc_seller" } },
        },
      });
    },
  );

  it("AC2 composes anonymous readiness only from its trusted header and full manual choice", async () => {
    const f = checkoutOwnerRuntimeFixture("anon_trusted");
    const app = buildApp({ actor: null, services: f.services });
    const response = await app.request("/guest/sell-list/readiness", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-checkout-anonymous-sell-list-id": "anon_trusted" },
      body: JSON.stringify({ ...choices, sellerAccountId: "acc_foreign", sellerEvidence: sellerEvidence() }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      readiness: {
        sellerReadiness: { status: "ready" },
        ownerReads: { owner: { kind: "anonymous", anonymousSellListId: "anon_trusted" } },
      },
    });
  });

  it("returns only typed refusal reasons when signed-in preparation is blocked", async () => {
    const services = createServices();
    vi.mocked(services.createReadinessSnapshot).mockRejectedValue(
      new SellListPreparationRefusedError(["risk-hold", "label-not-ready"]),
    );
    const app = buildApp({ actor: sellerActor(), services });
    const response = await app.request("/account/sell-list/readiness", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...choices,
        confirmationId: "slc_synthetic",
        entryReadinessSnapshotId: "slr_entry",
        entryReadinessSourceRevision: "slr_source",
        sellerEvidence: sellerEvidence(),
      }),
    });

    expect(services.createReadinessSnapshot).toHaveBeenCalledWith(
      {
        ...choices,
        sellerAccountId: "acc_seller",
        decisions: { lineActions: [], lineOutcomes: [] },
        confirmationId: "slc_synthetic",
        entryReadinessSnapshotId: "slr_entry",
        entryReadinessSourceRevision: "slr_source",
      },
      expect.anything(),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: {
        code: "checkout_seller_not_ready",
        message: "Sell List readiness must be resolved before handoff.",
        reasons: ["risk-hold", "label-not-ready"],
      },
    });
  });
  it("counts sell list item quantities instead of raw lines", async () => {
    const services = createServices();
    vi.mocked(services.listLines).mockResolvedValue([
      { line_id: "sll_1", quantity: 2 },
      { line_id: "sll_2", quantity: 3 },
    ] as never);
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(new Request("http://checkout.test/account/sell-list"));

    await expect(response.json()).resolves.toMatchObject({
      count: 5,
    });
  });

  it("returns the latest Sell List confirmation with the list summary", async () => {
    const services = createServices();
    vi.mocked(services.getLatestConfirmation).mockResolvedValue(confirmationRow());
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(new Request("http://checkout.test/account/sell-list"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      latestConfirmation: {
        confirmation_id: "slc_1",
        handoff_summary: { acceptedOfferCount: 1 },
      },
    });
  });

  it("returns Checkout-owned payout readiness for the signed-in seller", async () => {
    const services = createServices();
    vi.mocked(services.getPayoutReadiness).mockResolvedValue({
      account_id: "acc_seller",
      status: "restricted",
      missing_requirements: ["external_account"],
      updated_at: "2026-05-30T00:00:00.000Z",
    });
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(new Request("http://checkout.test/account/sell-list/payout-readiness"));

    expect(response.status).toBe(200);
    expect(services.getPayoutReadiness).toHaveBeenCalledWith("acc_seller");
    await expect(response.json()).resolves.toEqual({
      account_id: "acc_seller",
      status: "restricted",
      missing_requirements: ["external_account"],
      updated_at: "2026-05-30T00:00:00.000Z",
    });
  });

  it("adds product-level seller intent to the Checkout-owned Sell List", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lineType: "product",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          itemSubtitle: "Base Set 4/102 Holo Rare",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Form: Raw",
          quantity: 2,
          fallbackMode: "create-listing",
          minimumListingPriceAmount: "399.00",
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      id: "sll_1",
      version: 1,
      status: "added",
    });
    expect(services.addLine).toHaveBeenCalledWith(
      expect.objectContaining({
        sellerAccountId: "acc_seller",
        lineType: "product",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form=raw",
        quantity: 2,
        fallbackMode: "create-listing",
        minimumListingPriceAmount: "399.00",
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_seller",
          performedByUserId: "usr_seller",
        }),
      }),
    );
  });

  it("adds a selected offer line to the Checkout-owned Sell List", async () => {
    const services = createServices();
    vi.mocked(services.addLine).mockResolvedValue({
      lineId: "sll_offer" as never,
      version: 4,
      status: "merged",
      attempt: {
        schemaVersion: 1,
        kind: "sell-list-line",
        fingerprint: "a".repeat(64),
        actorBinding: { kind: "account", digest: "b".repeat(64) },
        target: "sell-list",
        requestHash: "c".repeat(64),
        ownerStatus: "committed",
        vector: [
          {
            index: 0,
            command: "add",
            lineId: "sll_offer",
            status: "merged",
            version: 4,
            outcome: "succeeded",
            message: null,
          },
        ],
      },
    });
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lineType: "selected-offer",
          offerId: "off_charizard",
          buyerAccountId: "acc_buyer",
          buyerDisplayName: "Ash Ketchum",
          offerPriceAmount: "350.00",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      id: "sll_offer",
      version: 4,
      status: "merged",
    });
    expect(services.addLine).toHaveBeenCalledWith(
      expect.objectContaining({
        sellerAccountId: "acc_seller",
        lineType: "selected-offer",
        offerId: "off_charizard",
        buyerAccountId: "acc_buyer",
        buyerDisplayName: "Ash Ketchum",
        offerPriceAmount: "350.00",
      }),
      expect.any(Object),
    );
  });

  it("tells an omitted Sell List quantity from a posted zero", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });
    const post = (body: Readonly<Record<string, unknown>>) =>
      app.fetch(
        new Request("http://checkout.test/account/sell-list", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lineType: "selected-offer", offerId: "off_1", listingId: "lst_1", ...body }),
        }),
      );

    await post({});
    await post({ quantity: null });
    await post({ quantity: 0 });
    await post({ quantity: "2" });

    expect(vi.mocked(services.addLine).mock.calls.map(([line]) => line.quantity)).toEqual([null, null, 0, 2]);
  });

  it("creates a signed-in Sell List readiness snapshot with pre-checkout sale action decisions", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lineActions: [{ lineId: "sll_1", action: "smart-match" }],
          lineOutcomes: [{ lineId: "sll_2", outcome: "keep-in-list" }],
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      readiness: { snapshotId: "slr_ready", status: "ready" },
    });
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith(
      {
        sellerAccountId: "acc_seller",
        decisions: {
          lineActions: [{ lineId: "sll_1", action: "smart-match" }],
          lineOutcomes: [{ lineId: "sll_2", outcome: "keep-in-list" }],
        },
      },
      expect.objectContaining({ audit: expect.objectContaining({ forAccountId: "acc_seller" }) }),
    );
  });

  it("removes a Sell List line", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/sll_1/remove", {
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      id: "sll_1",
      version: 2,
      status: "removed",
    });
    expect(services.removeLine).toHaveBeenCalledWith(
      expect.objectContaining({
        sellerAccountId: "acc_seller",
        lineId: "sll_1",
      }),
      expect.any(Object),
    );
  });

  it("looks up a Sell List confirmation by confirmation id", async () => {
    const services = createServices();
    vi.mocked(services.getConfirmation).mockResolvedValue(confirmationRow());
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(new Request("http://checkout.test/account/sell-list/confirmations/slc_1"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      confirmation_id: "slc_1",
      handoff_summary: { acceptedOfferCount: 1 },
    });
    expect(services.getConfirmation).toHaveBeenCalledWith("acc_seller", "slc_1");
  });

  it("emits support-safe seller confirmation activity without raw identifiers", async () => {
    const services = createServices();
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    vi.mocked(services.getConfirmation).mockResolvedValue(confirmationRow());
    const app = buildApp({ actor: sellerActor(), services, checkoutObservabilityTelemetry });

    const response = await app.fetch(new Request("http://checkout.test/account/sell-list/confirmations/slc_1"));

    expect(response.status).toBe(200);
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.sell.confirmation_activity_recorded",
        telemetryClass: "confirmation",
        alertClass: "support-alert",
        operatorSignalRequired: true,
        entrySource: "sell-list-readiness",
        actorMode: "signed-in",
        scenarioState: "pending-downstream",
        visibleState: "seller-confirmation-visible",
        sideEffectStatus: "pending-downstream",
        readinessContract: "checkout.sell-list-readiness.v1",
        readinessSnapshotState: "recorded",
        sourceRevisionState: "recorded",
        supportReferencePresent: true,
        providerCategory: "marketplace",
        downstreamStatus: "handoff-recorded-pending-downstream",
        capabilityDecision: "enabled",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("slc_1");
    expect(emitted).not.toContain("acc_seller");
    expect(emitted).not.toContain("sll_1");
    expect(emitted).not.toContain("off_1");
    expect(emitted).not.toContain("adr_seller");
  });

  it("records Sell List confirmation for a seller account", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmationId: "slc_1",
          readinessSnapshotId: "slr_ready",
          readinessSourceRevision: "slr_source",
          readinessDecisions: {
            lineActions: [{ lineId: "sll_1", action: "selected-offer" }],
          },
          completedLineIds: ["sll_1"],
          sellerEvidence: sellerEvidence(),
          handoffSummary: handoffSummary(),
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: "acc_seller",
      confirmationId: "slc_1",
      version: 3,
      status: "confirmed",
      completedLineIds: ["sll_1"],
      confirmation: { confirmation_id: "slc_1" },
    });
    expect(services.confirmSellListCheckout).toHaveBeenCalledWith(
      {
        sellerAccountId: "acc_seller",
        confirmationId: "slc_1",
        readinessSnapshotId: "slr_ready",
        readinessSourceRevision: "slr_source",
        readinessDecisions: { lineActions: [{ lineId: "sll_1", action: "selected-offer" }], lineOutcomes: [] },
      },
      expect.any(Object),
      expect.objectContaining({ acceptOfferMatch: expect.any(Function) }),
    );
  });

  it("rejects Sell List confirmation without readiness, seller, and reviewed sale details", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmationId: "slc_1" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "validation_failed",
        message: "Sell List confirmation requires current readiness, seller, and reviewed sale details.",
      },
    });
    expect(services.confirmSellListCheckout).not.toHaveBeenCalled();
  });

  it("posted handoff results cannot change the API-observed confirmation", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });
    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmationId: "slc_1",
          readinessSnapshotId: "slr_ready",
          readinessSourceRevision: "slr_source",
          handoffSummary: { acceptedOfferCount: 999 },
          completedLineIds: ["sll_attacker"],
          remainingLineQuantities: [{ lineId: "sll_1", quantity: 999 }],
        }),
      }),
    );
    expect(response.status).toBe(200);
    const input = vi.mocked(services.confirmSellListCheckout).mock.calls[0]![0];
    for (const field of ["handoffSummary", "completedLineIds", "remainingLineQuantities"])
      expect(input).not.toHaveProperty(field);
    await expect(response.json()).resolves.toMatchObject({
      confirmation: { handoff_summary: { acceptedOfferCount: 1 } },
      completedLineIds: ["sll_1"],
    });
  });

  it("confirm forwards the request-bound Marketplace port", async () => {
    const services = createServices();
    const request = new Request("http://checkout.test/account/sell-list/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json", cookie: "synthetic_session=value" },
      body: JSON.stringify({
        confirmationId: "slc_1",
        readinessSnapshotId: "slr_ready",
        readinessSourceRevision: "slr_source",
      }),
    });
    const port = marketplaceRequest.createMarketplaceRequestApiClient(request);
    const factory = vi.spyOn(marketplaceRequest, "createMarketplaceRequestApiClient").mockReturnValue(port);
    try {
      const response = await buildApp({ actor: sellerActor(), services }).fetch(request);
      expect(response.status).toBe(200);
      expect(factory).toHaveBeenCalledExactlyOnceWith(request);
      expect(vi.mocked(services.confirmSellListCheckout).mock.calls[0]![2]).toBe(port);
    } finally {
      factory.mockRestore();
    }
  });

  it("confirm transports partial handoff and re-review recovery", async () => {
    const services = createServices();
    vi.mocked(services.confirmSellListCheckout).mockRejectedValueOnce(
      new SellListHandoffInterruptedError(staleReviewPlanError("Charizard"), [
        { lineId: "sll_1", status: "ambiguous", detail: "Refresh reviewed terms." },
        { lineId: "sll_2", status: "not-attempted", detail: "Not attempted." },
      ]),
    );
    const response = await buildApp({ actor: sellerActor(), services }).fetch(
      new Request("http://checkout.test/account/sell-list/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmationId: "slc_1",
          readinessSnapshotId: "slr_ready",
          readinessSourceRevision: "slr_source",
        }),
      }),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "checkout_handoff_interrupted",
        recovery: { kind: "readiness-stale" },
        lines: [
          { lineId: "sll_1", status: "ambiguous" },
          { lineId: "sll_2", status: "not-attempted" },
        ],
      },
    });
  });

  it("does not expose removed Sell List old endpoints", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/executions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(404);
  });

  it("blocks guest checkout actors from seller Sell List review", async () => {
    const services = createServices();
    const app = buildApp({ actor: guestCheckoutActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lineType: "product",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "authorization_forbidden",
        message: "Sell List review requires a seller account.",
      },
    });
    expect(services.addLine).not.toHaveBeenCalled();
  });

  it("adds signed-out seller intent to an anonymous Sell List owner", async () => {
    const services = createServices();
    const app = buildApp({ actor: null, services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-sell-list-id": "anon_sell_1",
        },
        body: JSON.stringify({
          lineType: "product",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.addLine).toHaveBeenCalledWith(
      expect.objectContaining({
        sellerAccountId: "anon_sell_1",
        lineType: "product",
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_anonymous_sell_list",
          performedByUserId: "usr_anonymous_sell_list",
        }),
      }),
    );
  });

  it("adds signed-out selected offer intent to an anonymous Sell List owner", async () => {
    const services = createServices();
    const app = buildApp({ actor: null, services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-sell-list-id": "anon_sell_1",
        },
        body: JSON.stringify({
          lineType: "selected-offer",
          offerId: "off_1",
          buyerAccountId: null,
          buyerDisplayName: "Collector123",
          offerPriceAmount: "40.00",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Raw",
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.addLine).toHaveBeenCalledWith(
      expect.objectContaining({
        sellerAccountId: "anon_sell_1",
        lineType: "selected-offer",
        offerId: "off_1",
        buyerAccountId: null,
        buyerDisplayName: "Collector123",
      }),
      expect.anything(),
    );
  });

  it("blocks new anonymous Sell List lines after the guest line limit", async () => {
    const services = createServices();
    vi.mocked(services.addLine).mockRejectedValue(
      new CheckoutDomainError(
        "This device has 50 Sell List lines saved. Remove an item before adding another.",
        "anonymous_sell_list_limit_exceeded",
      ),
    );
    vi.mocked(services.listLines).mockResolvedValue(
      Array.from({ length: 50 }, (_, index) => ({
        line_id: `sll_${index}`,
        line_type: "selected-offer",
        offer_id: `off_${index}`,
      })) as never,
    );
    const app = buildApp({ actor: null, services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-sell-list-id": "anon_sell_1",
        },
        body: JSON.stringify({
          lineType: "selected-offer",
          offerId: "off_new",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "anonymous_sell_list_limit_exceeded",
        message: "This device has 50 Sell List lines saved. Remove an item before adding another.",
      },
    });
    expect(services.addLine).toHaveBeenCalledWith(expect.objectContaining({ newLineLimit: 50 }), expect.anything());
  });

  it("rate limits repeated anonymous Sell List capture requests", async () => {
    const services = createServices();
    const app = buildApp({ actor: null, services });

    let response = new Response(null, { status: 500 });
    for (let index = 0; index < 31; index += 1) {
      response = await app.fetch(
        new Request("http://checkout.test/guest/sell-list", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-sell-list-id": "anon_sell_rate_limited",
            "x-forwarded-for": "203.0.113.111",
          },
          body: JSON.stringify({
            lineType: "product",
            catalogItemId: `cat_rate_${index}`,
            productId: `cat_rate_${index}::form=raw`,
            itemTitle: "Rate limited card",
            quantity: 1,
          }),
        }),
      );
    }

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBeTruthy();
    await expect(response.json()).resolves.toMatchObject({
      error: {
        code: "anonymous_request_rate_limited",
      },
    });
    expect(services.addLine).toHaveBeenCalledTimes(30);
  });

  it("creates a guest Sell List readiness snapshot from the anonymous owner", async () => {
    const services = createServices();
    const app = buildApp({ actor: null, services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list/readiness", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-sell-list-id": "anon_sell_1",
        },
        body: JSON.stringify({
          lineOutcomes: [{ lineId: "sll_waiting", outcome: "keep-in-list" }],
          sellerEvidence: sellerEvidence(),
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
      sellerAccountId: "anon_sell_1",
      decisions: {
        lineActions: [],
        lineOutcomes: [{ lineId: "sll_waiting", outcome: "keep-in-list" }],
      },
    });
  });

  it("merges anonymous Sell List lines into a signed-in account", async () => {
    const services = createServices();
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list/merge-to-account", {
        method: "POST",
        headers: {
          "x-checkout-anonymous-sell-list-id": "anon_sell_1",
        },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ mergedLineCount: 1 });
    expect(services.mergeSellListIntoAccount).toHaveBeenCalledWith(
      {
        sourceOwnerId: "anon_sell_1",
        targetAccountId: "acc_seller",
      },
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_seller",
        }),
      }),
    );
  });

  it("returns a stored merge receipt when anonymous Sell List merge is idempotent", async () => {
    const services = createServices();
    vi.mocked(services.mergeSellListIntoAccount).mockResolvedValue({
      mergedLineCount: 1,
      commandReceipt: {
        mode: "eventual",
        commitPosition: "77",
        commitEventIds: ["evt_checkout_sell_list_merged"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "77",
            eventIds: ["evt_checkout_sell_list_merged"],
          },
        ],
      },
    });
    const app = buildApp({ actor: sellerActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list/merge-to-account", {
        method: "POST",
        headers: {
          "x-checkout-anonymous-sell-list-id": "anon_sell_1",
        },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      mergedLineCount: 1,
      commandReceipt: {
        mode: "eventual",
        commitPosition: "77",
        commitEventIds: ["evt_checkout_sell_list_merged"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "77",
            eventIds: ["evt_checkout_sell_list_merged"],
          },
        ],
      },
    });
  });
});

describe("API-owned Sell List review readiness", () => {
  it("returns the authenticated API-built plan and decisions", async () => {
    const f = checkoutOwnerRuntimeFixture();
    const app = buildApp({ actor: sellerActor(), services: f.services });
    const response = await app.fetch(
      new Request("http://checkout.test/account/sell-list/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sellerAccountId: "acc_foreign",
          selections: {
            lines: [
              {
                lineId: "sll_fixture",
                selectedOfferFeeQuoteFingerprint: "quote",
              },
            ],
          },
        }),
      }),
    );
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({
      reviewPlan: {
        version: 1,
        lines: [
          {
            lineId: "sll_fixture",
            selectedOffer: { offerId: "off_fixture", listingId: "lst_fixture", feeQuoteFingerprint: "quote" },
          },
        ],
      },
      decisions: { lineActions: [{ lineId: "sll_fixture", action: "selected-offer" }], lineOutcomes: [] },
      readiness: { status: "ready" },
    });
    const load = await app.fetch(
      new Request("http://checkout.test/account/sell-list/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          readinessSnapshotId: result.readiness.snapshotId,
          readinessSourceRevision: result.readiness.sourceRevision,
          reviewPlan: { lines: [] },
          lineActions: [],
        }),
      }),
    );
    expect(load.status).toBe(200);
    expect(await load.json()).toEqual(result);
    const foreign = buildApp({ actor: { ...sellerActor()!, accountId: "acc_foreign" as never }, services: f.services });
    const refused = await foreign.fetch(
      new Request("http://checkout.test/account/sell-list/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          readinessSnapshotId: result.readiness.snapshotId,
          readinessSourceRevision: result.readiness.sourceRevision,
        }),
      }),
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: "checkout_readiness_stale" } });
  });

  it("requires authentication for selections and rejects malformed selections", async () => {
    const f = checkoutOwnerRuntimeFixture();
    for (const actor of [null, sellerActor()]) {
      const app = buildApp({ actor, services: f.services });
      const response = await app.fetch(
        new Request("http://checkout.test/account/sell-list/readiness", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selections: { lines: "invalid" } }),
        }),
      );
      expect(response.status).toBe(actor ? 400 : 401);
    }
    expect(f.memory.allEvents).toHaveLength(0);
  });

  it("answers guest readiness with the sale's estimate and no kept review", async () => {
    const services = createServices();
    const app = buildApp({ actor: null, services });
    const response = await app.fetch(
      new Request("http://checkout.test/guest/sell-list/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-sell-list-id": "anon_sell_1" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(200);
    expect(Object.keys(await response.json())).toEqual(["readiness", "saleEstimate"]);
    expect(services.estimateGuestSale).toHaveBeenCalledWith("anon_sell_1", ["sll_1"]);
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
      sellerAccountId: "anon_sell_1",
      decisions: { lineActions: [], lineOutcomes: [] },
    });
  });
});

describe("Sell List composite HTTP reads", () => {
  it("serializes account decimal answers and enforces account access", async () => {
    const f = checkoutOwnerRuntimeFixture();
    f.setLines([{ ...fixtureLine, quantity: 2 }]);
    const app = buildApp({ actor: sellerActor(), services: f.services });
    const response = await app.request("/account/sell-list/composite-review");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      screen: {
        selectedOfferGross: "20.00",
        expectedSellerPayout: "20.00",
        estimatedSalesFees: "0.00",
        futureListingGross: "0.00",
        canContinue: true,
      },
    });
    expect(
      (await buildApp({ actor: null, services: f.services }).request("/account/sell-list/composite-review")).status,
    ).toBe(401);
  });

  it("uses only the anonymous header for the guest composite client and returns an empty envelope without it", async () => {
    const f = checkoutOwnerRuntimeFixture("anon_fixture");
    const loadGuestCompositeReview = vi.spyOn(f.services, "loadGuestCompositeReview");
    const app = buildApp({ actor: sellerActor(), services: f.services });
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => app.fetch(new Request(input, init)));
    const client = createCheckoutApiClient({ baseUrl: "http://checkout.test", fetch });
    const guest = await client.getGuestSellListCompositeReview("anon_fixture");
    expect(loadGuestCompositeReview).toHaveBeenCalledWith("anon_fixture");
    expect(guest).toMatchObject({
      inventoryItems: [],
      productOfferReviews: [],
      screen: {
        payoutReadiness: null,
        payoutIsReady: true,
        canContinue: false,
        selectedOfferGross: "10.00",
        expectedSellerPayout: "10.00",
      },
    });
    const empty = await client.getGuestSellListCompositeReview(null);
    expect(loadGuestCompositeReview).toHaveBeenLastCalledWith(null);
    expect(empty.screen).toMatchObject({
      lineCount: 0,
      canContinue: false,
      selectedOfferGross: "0.00",
      expectedSellerPayout: "0.00",
    });
  });
});

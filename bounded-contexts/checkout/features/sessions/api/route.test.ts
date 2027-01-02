import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import { ZERO_GLOBAL_POSITION, type AppendToStreamInput, type GlobalPosition } from "@chase-sets/event-core/storage";
import { createCheckoutCartRuntime, type CheckoutCartServices } from "../../cart/api/runtime";
import { cartAttemptDriver } from "../../../tests/cart-attempt-driver";
import type { CheckoutCartLineRow } from "../../cart/read-model/queries";
import { evolveCheckoutCart, initialCheckoutCartState, type CheckoutCartEvent } from "../../cart/domain/domain";
import { createCartReadinessSnapshot } from "../../cart/domain/readiness";
import { evolveCheckoutSession, initialCheckoutSessionState, type CheckoutSessionEvent } from "../domain/domain";
import { createCheckoutSessionRuntime } from "../api/runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  resolveAgentOAuthScopedPermissions,
  resolveRolePermissions,
  type AgentOAuthScope,
} from "@chase-sets/auth-context";
import type { CheckoutApiEnv } from "../../../api";
import type { CheckoutSessionServices } from "./runtime";

const {
  mockCreateCheckoutInventoryReservations,
  mockCreateCheckoutOrdersThroughOrdering,
  mockCreateCheckoutPaymentThroughPayments,
  mockPreviewCheckoutFulfillmentThroughOrdering,
  mockPreviewBuyNowCheckoutSupplyThroughOrdering,
  mockSubmitPurchaseIntentThroughMarketplace,
  mockReleaseCheckoutInventoryReservations,
  mockFindCheckoutOrdersThroughOrdering,
  mockReadCheckoutPaymentStart,
  mockReadGuestContactAuthority,
  mockRequiresBoundGuestContact,
} = vi.hoisted(() => ({
  mockReleaseCheckoutInventoryReservations: vi.fn(),
  mockFindCheckoutOrdersThroughOrdering: vi.fn(),
  mockReadCheckoutPaymentStart: vi.fn(),
  mockReadGuestContactAuthority: vi.fn(),
  mockRequiresBoundGuestContact: vi.fn(),
  mockCreateCheckoutInventoryReservations: vi.fn(),
  mockCreateCheckoutOrdersThroughOrdering: vi.fn(),
  mockCreateCheckoutPaymentThroughPayments: vi.fn(),
  mockPreviewCheckoutFulfillmentThroughOrdering: vi.fn(),
  mockPreviewBuyNowCheckoutSupplyThroughOrdering: vi.fn(),
  mockSubmitPurchaseIntentThroughMarketplace: vi.fn(),
}));

vi.mock("../../../support/request-support/checkout-confirmation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../support/request-support/checkout-confirmation")>()),
  createCheckoutInventoryReservations: mockCreateCheckoutInventoryReservations,
  findUnrecordedCheckoutHolds: async () => [],
  createCheckoutOrdersThroughOrdering: mockCreateCheckoutOrdersThroughOrdering,
  createCheckoutPaymentThroughPayments: mockCreateCheckoutPaymentThroughPayments,
  previewCheckoutFulfillmentThroughOrdering: mockPreviewCheckoutFulfillmentThroughOrdering,
  previewBuyNowCheckoutSupplyThroughOrdering: mockPreviewBuyNowCheckoutSupplyThroughOrdering,
  submitPurchaseIntentThroughMarketplace: mockSubmitPurchaseIntentThroughMarketplace,
  releaseCheckoutInventoryReservations: mockReleaseCheckoutInventoryReservations,
  findCheckoutOrdersThroughOrdering: mockFindCheckoutOrdersThroughOrdering,
  readCheckoutPaymentStartThroughPayments: mockReadCheckoutPaymentStart,
  readGuestContactAuthorityThroughAuth: mockReadGuestContactAuthority,
  requiresBoundGuestContact: mockRequiresBoundGuestContact,
  normalizeRequestedBalanceCreditAmount: (value: unknown) =>
    value === null || value === undefined ? null : String(value),
}));

import { createAccountCheckoutSessionRoutes } from "./route";

/** Lines of one copy that the orders hold in full. */
const whole = (...lineKeys: string[]) => lineKeys.map((lineKey) => ({ lineKey, quantity: 1 }));

const BOUND_GUEST_CONTACT = { state: "bound", contactEmail: "guest@example.com", contactName: "Guest Buyer" } as const;

// Every case runs with the real guest predicate and a bound guest contact unless it says otherwise.
beforeEach(async () => {
  const actual = await vi.importActual<typeof import("../../../support/request-support/checkout-confirmation")>(
    "../../../support/request-support/checkout-confirmation",
  );
  mockRequiresBoundGuestContact.mockReset().mockImplementation(actual.requiresBoundGuestContact);
  mockReadGuestContactAuthority.mockReset().mockResolvedValue(BOUND_GUEST_CONTACT);
  mockFindCheckoutOrdersThroughOrdering.mockReset().mockResolvedValue({ orderIds: [] });
  mockReadCheckoutPaymentStart.mockReset().mockResolvedValue({ state: "not-started" });
});
import { createAccountCartRoutes } from "../../cart/api/route";
import { CheckoutDomainError } from "../../../support/runtime-support/common";
import { CheckoutCommandAttemptRefusal } from "../../command-attempts/api/cart-attempt";
import { CheckoutEntryAttemptConflict } from "../../command-attempts/api/entry-attempt";
import { SellListPreparationRefusedError } from "../../sell-list/api/handoff-contracts";
import { OrderCartCleanupError } from "./session-cleanup";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { lostCommitAnswer } from "@chase-sets/platform-runtime/commit-outcome-test-support";
import type { CheckoutSessionRow } from "../read-model/queries";
import type { CheckoutObservabilityTelemetry } from "./checkout-observability-telemetry";

type TestActorOverrides = Partial<NonNullable<CheckoutApiEnv["Variables"]["actor"]>>;

function createAccountUserTestActor(
  overrides: TestActorOverrides = {},
): NonNullable<CheckoutApiEnv["Variables"]["actor"]> {
  return {
    sessionId: "ses_test",
    tenantId: "tnt_identity" as never,
    userId: "usr_test" as never,
    accountId: "acc_test" as never,
    membershipId: "mbr_test" as never,
    roleKey: "owner",
    permissions: ["accounts.view", "accounts.manage"],
    ...overrides,
  };
}

function useMockReset(...mocks: ReadonlyArray<{ mockReset: () => void }>) {
  afterEach(() => {
    for (const mock of mocks) {
      mock.mockReset();
    }
  });
}

function createTestApp<TEnv extends CheckoutApiEnv>(
  options: Readonly<{
    actor: TEnv["Variables"]["actor"];
    routes: (app: Hono<TEnv>) => void;
  }>,
) {
  const app = new Hono<TEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", options.actor as never);
    c.set(
      "context",
      options.actor
        ? ({
            tenantId: options.actor.tenantId,
            audit: {
              performedByUserId: options.actor.userId,
              forAccountId: options.actor.accountId,
            },
          } as never)
        : null,
    );
    await next();
  });
  options.routes(app);
  return app;
}

const shippingAddress = {
  name: "Jane Smith",
  line1: "100 Market Street",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
} as const;

const orderingWriteResult = {
  orderIds: ["ord_1"],
  commandReceipt: {
    mode: "eventual",
    commitPosition: "42",
    commitEventIds: ["evt_order_created"],
    commitPositions: [
      {
        sourceContextName: "ordering",
        maxGlobalPosition: "42",
        eventIds: ["evt_order_created"],
      },
    ],
  },
} as const;

const orderingApiWriteResult = {
  orderIds: ["ord_1"],
  commitPosition: "42",
  commitEventIds: ["evt_order_created"],
  commitPositions: [
    {
      sourceContextName: "ordering",
      maxGlobalPosition: "42",
      eventIds: ["evt_order_created"],
    },
  ],
} as const;

function createGuestBuyerActor(): CheckoutApiEnv["Variables"]["actor"] {
  return createAccountUserTestActor({
    sessionId: "guest:tok_1",
    userId: "usr_guest_checkout",
    accountId: "acc_guest",
    membershipId: "guest:tok_1",
    roleKey: "guest-buyer",
    permissions: ["guest-checkout.manage"],
  }) as NonNullable<CheckoutApiEnv["Variables"]["actor"]>;
}

function createBuyerActor(overrides: TestActorOverrides = {}): NonNullable<CheckoutApiEnv["Variables"]["actor"]> {
  return createAccountUserTestActor({
    sessionId: "ses_1",
    userId: "usr_1",
    accountId: "acc_buyer",
    membershipId: "mbr_1",
    permissions: ["orders.view", "orders.manage"],
    ...overrides,
  }) as NonNullable<CheckoutApiEnv["Variables"]["actor"]>;
}

function checkoutAgent(...scopes: readonly AgentOAuthScope[]): TestActorOverrides {
  return {
    permissions: resolveAgentOAuthScopedPermissions(scopes, resolveRolePermissions("owner")),
    agentGrant: { grantId: "agt_1", scopes } as never,
  } as TestActorOverrides;
}

/** What Auth says it withheld from a buyer refused for `code`: orders.manage, for an unverified email. */
function withheldFor(code: string) {
  return code === "email_verification_required"
    ? { withheldPermissions: [{ permission: "orders.manage", reason: "email_verification_required" as const }] }
    : {};
}

function buildApp(
  services: CheckoutSessionServices,
  actor: CheckoutApiEnv["Variables"]["actor"] = createBuyerActor(),
  checkoutObservabilityTelemetry?: CheckoutObservabilityTelemetry,
) {
  return createTestApp<CheckoutApiEnv>({
    actor,
    routes: (app) => {
      app.route("/account", createAccountCheckoutSessionRoutes(services, checkoutObservabilityTelemetry));
    },
  });
}

/** Caller-created entry keys, shaped like the Checkout start loader's minted keys. */
const ENTRY_ATTEMPT_KEY = "chkentry_01JENTRYATTEMPTKEY00001";
const SECOND_ENTRY_ATTEMPT_KEY = "chkentry_01JENTRYATTEMPTKEY00002";

function createSession(overrides: Partial<CheckoutSessionRow> = {}): CheckoutSessionRow {
  return {
    session_id: "chk_1",
    buyer_account_id: "acc_buyer",
    source_type: "cart",
    optimization_goal: "lowest-total",
    fulfillment_preview_revision: null,
    fulfillment_preview_snapshot: null,
    shipping_option: "standard",
    shipping_address_id: null,
    lines: [
      {
        listingId: null,
        cartLineId: "cli_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Charizard",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
      },
    ],
    shipping_address: shippingAddress,
    checkout_reservations: [],
    order_ids: [],
    order_write_commit_positions: [],
    payment_id: null,
    submitted_offer_id: null,
    handoff_expires_at: null,
    created_at: "2026-04-29T00:00:00.000Z",
    updated_at: "2026-04-29T00:00:00.000Z",
    ...overrides,
  };
}

function createPaymentResult(paymentId: string, position = "84", eventId = `evt_${paymentId}`) {
  return {
    payment_id: paymentId,
    commandReceipt: {
      mode: "eventual",
      commitPosition: position,
      commitEventIds: [eventId],
      commitPositions: [
        {
          sourceContextName: "payments",
          maxGlobalPosition: position,
          eventIds: [eventId],
        },
      ],
    },
  };
}

function readyBuyNowSupplyPreview() {
  return {
    revision: "buy_now_supply_ready",
    readyLineKeys: ["lst_1:0"],
    unavailableLineKeys: [],
    sellerGroups: [],
    totals: {
      itemSubtotalAmount: "0.00",
      shippingAmount: "0.00",
      salesTaxAmount: "0.00",
      totalAmount: "0.00",
      packageCount: 0,
    },
    unavailableLines: [],
    materialChangeReasons: [],
  };
}

function createServices(overrides: Partial<CheckoutSessionServices> = {}): CheckoutSessionServices {
  const mutationResult = (sessionId: string) => ({ sessionId, session: createSession({ session_id: sessionId }) });

  return {
    commandHandler: vi.fn() as never,
    createFromCart: vi.fn(async () => ({ sessionId: "chk_cart" as never })),
    createBuyNow: vi.fn(async () => ({ sessionId: "chk_buy_now" as never })),
    createOfferIntent: vi.fn(async () => ({ sessionId: "chk_offer" as never })),
    resolveEntryAttempt: vi.fn(async () => null),
    lookupEntryAttempt: vi.fn(async () => {
      throw new Error("The session route never looks up an entry attempt.");
    }),
    getConfirmationBinding: vi.fn(async () => ({ orderHash: null, paymentHash: null })),
    selectOptimizationGoal: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    recordFulfillmentPreview: vi.fn<CheckoutSessionServices["recordFulfillmentPreview"]>(async (params) => ({
      sessionId: params.sessionId,
      session: createSession({
        session_id: params.sessionId,
        fulfillment_preview_revision: params.fulfillmentPreviewRevision,
        fulfillment_preview_snapshot: params.fulfillmentPreviewSnapshot ?? null,
      }),
    })),
    selectShippingOption: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    describeCatalogLine: vi.fn(async () => ({ itemTitle: "Charizard", itemSubtitle: null, productSummary: null })),
    firstPreviewShippingAddress: vi.fn(async () => null),
    verifyShippingAddress: vi.fn(async (address) => ({ status: "accepted", shippingAddress: address }) as const),
    setShippingAddress: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    selectAuthenticityCheckOptIn: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    assertReadyForOrderCreation: vi.fn(async ({ sessionId }) => createSession({ session_id: sessionId })),
    recordCheckoutReservations: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    recordOrdersCreated: vi.fn<CheckoutSessionServices["recordOrdersCreated"]>(async ({ sessionId, orderIds }) => ({
      sessionId,
      session: createSession({ session_id: sessionId, order_ids: [...orderIds] }),
    })),
    resumeOrderCartCleanup: vi.fn<CheckoutSessionServices["resumeOrderCartCleanup"]>(
      async ({ sessionId, accountId }) => ({
        sessionId,
        session:
          (await (overrides.getSession ?? (async () => createSession()))(sessionId, accountId)) ?? createSession(),
      }),
    ),
    recordPaymentStarted: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    recordOfferSubmitted: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    cancelSession: vi.fn(async ({ sessionId }) => mutationResult(sessionId)),
    readSessionForCancellation: vi.fn(async ({ sessionId }) => ({
      status: "cancellable" as const,
      session: createSession({ session_id: sessionId }),
    })),
    getSession: vi.fn(async () => createSession()),
    getLastRecordedQuote: vi.fn(async () => null),
    getPaymentSummary: vi.fn(async () => null),
    getPaymentConfirmation: vi.fn(async () => null),
    listSavedPaymentInstruments: vi.fn(async () => []),
    projectors: [],
    ...overrides,
  };
}

function expectNoCheckoutConfirmSideEffects(services: CheckoutSessionServices) {
  expect(services.getSession).not.toHaveBeenCalled();
  expect(services.setShippingAddress).not.toHaveBeenCalled();
  expect(services.assertReadyForOrderCreation).not.toHaveBeenCalled();
  expect(services.recordOrdersCreated).not.toHaveBeenCalled();
  expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
  expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
}

useMockReset(
  mockCreateCheckoutInventoryReservations,
  mockCreateCheckoutOrdersThroughOrdering,
  mockCreateCheckoutPaymentThroughPayments,
  mockPreviewCheckoutFulfillmentThroughOrdering,
  mockPreviewBuyNowCheckoutSupplyThroughOrdering,
  mockSubmitPurchaseIntentThroughMarketplace,
);

describe("checkout session routes", () => {
  beforeEach(() => {
    mockCreateCheckoutInventoryReservations.mockResolvedValue({ reservations: [], ended: [], unavailableLines: [] });
    mockPreviewBuyNowCheckoutSupplyThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
    mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
  });

  it("returns the owner's payment summary and hides it from another account", async () => {
    const summary = {
      payment_id: "pay_1",
      amount: "27.29",
      currency_code: "usd",
      marketplace_checkout_fee_amount: "0.93",
      status: "pending-confirmation",
    };
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingApiWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult(summary.payment_id));
    const getPaymentSummary = vi.fn<CheckoutSessionServices["getPaymentSummary"]>(async (paymentId, accountId) =>
      paymentId === summary.payment_id && accountId === "acc_buyer" ? summary : null,
    );
    const services = createServices({ getPaymentSummary });
    const owner = buildApp(services);
    const started = await owner.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ payment_id: summary.payment_id });
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);

    const path = `http://checkout.test/account/checkout-payment-summaries/${summary.payment_id}`;
    const owned = await owner.fetch(new Request(path));
    expect(owned.status).toBe(200);
    expect(await owned.json()).toEqual(summary);
    expect(getPaymentSummary).toHaveBeenLastCalledWith(summary.payment_id, "acc_buyer");

    const other = buildApp(services, createBuyerActor({ accountId: "acc_other" }));
    const foreign = await other.fetch(new Request(`${path}?accountId=acc_buyer&buyer_account_id=acc_buyer`));
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: { code: "not_found", message: "Payment summary not found." } });
    expect(getPaymentSummary).toHaveBeenLastCalledWith(summary.payment_id, "acc_other");
  });

  it("hides foreign, unowned and missing payment summaries identically", async () => {
    const buyers = new Map<string, string | null>([
      ["pay_foreign", "acc_other"],
      ["pay_unowned", null],
    ]);
    const getPaymentSummary = vi.fn<CheckoutSessionServices["getPaymentSummary"]>(async (paymentId, accountId) =>
      buyers.get(paymentId) === accountId
        ? {
            payment_id: paymentId,
            amount: "27.29",
            currency_code: "usd",
            marketplace_checkout_fee_amount: "0.93",
            status: "captured",
          }
        : null,
    );
    const app = buildApp(createServices({ getPaymentSummary }));
    for (const paymentId of ["pay_foreign", "pay_unowned", "pay_missing"]) {
      const response = await app.fetch(
        new Request(`http://checkout.test/account/checkout-payment-summaries/${paymentId}`),
      );
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: "not_found", message: "Payment summary not found." } });
      expect(getPaymentSummary).toHaveBeenLastCalledWith(paymentId, "acc_buyer");
    }
  });

  it("requires authentication before reading a payment summary", async () => {
    const services = createServices();
    const response = await buildApp(services, null).fetch(
      new Request("http://checkout.test/account/checkout-payment-summaries/pay_1"),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "authentication_required", message: "Authentication required." },
    });
    expect(services.getPaymentSummary).not.toHaveBeenCalled();
  });

  it("loads inline payment confirmation through the buyer-owned checkout composite", async () => {
    const getPaymentConfirmation = vi.fn(async () => ({
      payment_id: "pay_1",
      amount: "27.29",
      currency_code: "usd",
      status: "pending-confirmation",
      processor_client_secret: "pi_1_secret_checkout",
      processor_publishable_key: "pk_test_checkout",
    }));
    const services = createServices({ getPaymentConfirmation });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/payment-confirmation"),
    );

    expect(response.status).toBe(200);
    expect(getPaymentConfirmation).toHaveBeenCalledWith("chk_1", "acc_buyer");
    await expect(response.json()).resolves.toMatchObject({
      payment_id: "pay_1",
      processor_client_secret: "pi_1_secret_checkout",
      processor_publishable_key: "pk_test_checkout",
    });
  });

  it("returns cart session validation errors from checkout", async () => {
    const services = createServices({
      createFromCart: vi.fn(async () => {
        throw new CheckoutDomainError("Cart must contain at least one line.", "cart_empty");
      }),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: { type: "cart" } }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "cart_empty",
        message: "Cart must contain at least one line.",
      },
    });
  });

  it("returns active-session readiness validation errors from checkout reload", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () => {
        throw new CheckoutDomainError(
          "Cart readiness changed. Review your cart before checkout.",
          "readiness_snapshot_stale",
        );
      }),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(new Request("http://checkout.test/account/checkout-sessions/chk_1"));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "readiness_snapshot_stale",
        message: "Cart readiness changed. Review your cart before checkout.",
      },
    });
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.session.active_stale_recovery",
        actorMode: "signed-in",
        entrySource: "active-session",
        scenarioState: "active-session-stale",
        visibleState: "checkout-permanent-recovery-visible",
        sideEffectStatus: "not-attempted",
        readinessContract: "checkout.session-read-model",
        readinessSnapshotState: "stale",
        sourceRevisionState: "stale",
        supportReferencePresent: false,
        capabilityDecision: "blocked",
      }),
    );
  });

  it("does not convert unexpected active-session reload failures into validation errors", async () => {
    const services = createServices({
      getSession: vi.fn(async () => {
        throw new Error("database unavailable");
      }),
    });
    const app = buildApp(services);

    const response = await app.fetch(new Request("http://checkout.test/account/checkout-sessions/chk_1"));

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.not.toContain("validation_failed");
  });

  const sessionWrites = [
    ["start", "/checkout-sessions", "createOfferIntent"],
    ["shipping option", "/checkout-sessions/chk_1/shipping-option", "selectShippingOption"],
    ["authenticity check", "/checkout-sessions/chk_1/authenticity-check-opt-in", "selectAuthenticityCheckOptIn"],
    ["shipping address", "/checkout-sessions/chk_1/shipping-address", "setShippingAddress"],
    ["preview", "/checkout-sessions/chk_1/fulfillment-preview", "recordFulfillmentPreview"],
    ["optimization goal", "/checkout-sessions/chk_1/optimization-goal", "selectOptimizationGoal"],
    ["cancel", "/checkout-sessions/chk_1/cancel", "readSessionForCancellation"],
    ["confirm", "/checkout-sessions/chk_1/confirm", "setShippingAddress"],
  ] as const;

  async function failSessionWrite(path: string, service: keyof CheckoutSessionServices, error: unknown) {
    const services = createServices({
      [service]: vi.fn(async () => {
        throw error;
      }),
    });
    const app = buildApp(services);
    app.onError(errorHandler);
    return app.request(`/account${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        entryAttemptKey: ENTRY_ATTEMPT_KEY,
        source: {
          type: "offer-intent",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          offerPriceAmount: "10.00",
          offerPriceCurrencyCode: "USD",
          quantity: 1,
        },
        shippingAddress,
        fulfillmentPreviewRevision: "rev_1",
        optimizationGoal: "lowest-total",
        marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
      }),
    });
  }

  describe.each(sessionWrites)("%s that does not go through", (_label, path, service) => {
    it("answers a failure of ours with a logged 500 without its text", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const error of [
          new Error("connection to 10.0.0.7 refused"),
          Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }),
          Object.assign(new Error("API error 503"), { status: 503, body: { error: { message: "upstream detail" } } }),
        ]) {
          log.mockClear();
          const response = await failSessionWrite(path, service, error);
          expect(response.status).toBe(500);
          await expect(response.json()).resolves.toEqual({
            error: { code: "internal_error", message: "Internal server error." },
          });
          expect(log.mock.calls.flat()).toContain(error);
        }
      } finally {
        log.mockRestore();
      }
    });

    it("keeps the code and words of a refusal", async () => {
      const refused = await failSessionWrite(path, service, new CheckoutDomainError("Choose another one.", "a_code"));
      expect(refused.status).toBe(400);
      await expect(refused.json()).resolves.toEqual({ error: { code: "a_code", message: "Choose another one." } });
    });

    it.each([
      new CheckoutCommandAttemptRefusal("Bulk cart adds are limited to 250 products.", "cart_attempt_too_large"),
      new OrderCartCleanupError({}),
      new SellListPreparationRefusedError(["risk-hold"]),
    ])("keeps the code and words of every kind of refusal: %s", async (error) => {
      const refused = await failSessionWrite(path, service, error);
      expect([400, 409]).toContain(refused.status);
      await expect(refused.json()).resolves.toMatchObject({ error: { code: error.code, message: error.message } });
    });

    it("says in our words that another change was saved first", async () => {
      const error = Object.assign(new Error("Expected stream version 3, current 4."), { code: "concurrency_conflict" });
      const response = await failSessionWrite(path, service, error);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "concurrency_conflict",
          message: "Your checkout changed at the same time. Check it, then try again.",
        },
      });
    });

    it("does not call it a conflict when nobody knows if the change was saved", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await failSessionWrite(path, service, await lostCommitAnswer());
        expect(response.status).toBe(500);
        await expect(response.json()).resolves.toEqual({
          error: { code: "internal_error", message: "Internal server error." },
        });
      } finally {
        log.mockRestore();
      }
    });

    it("never repeats a refusal that came without words", async () => {
      const error = Object.assign(new Error("API error 404"), { status: 404, body: { error: { code: "not_found" } } });
      const response = await failSessionWrite(path, service, error);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: { code: "validation_failed", message: "That didn't work. Check your checkout, then try again." },
      });
    });
  });

  it("refuses to start a checkout again with other details under the same key", async () => {
    const [, path, service] = sessionWrites[0];
    const refused = await failSessionWrite(path, service, new CheckoutEntryAttemptConflict());
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({ error: { code: "checkout_attempt_conflict" } });
  });

  it("emits signed-in buy checkout review telemetry without raw identifiers", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () =>
        createSession({
          cart_readiness_snapshot: { snapshotId: "cr_ready", sourceRevision: "cart_rev_1" } as never,
        }),
      ),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(new Request("http://checkout.test/account/checkout-sessions/chk_1"));

    expect(response.status).toBe(200);
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.buy.signed_in_review_rendered",
        actorMode: "signed-in",
        entrySource: "buy-cart-readiness",
        scenarioState: "normal",
        visibleState: "checkout-review-visible",
        sideEffectStatus: "forbidden-before-confirm",
        readinessContract: "checkout.cart-readiness.v1",
        readinessSnapshotState: "fresh",
        sourceRevisionState: "current",
        supportReferencePresent: false,
        downstreamStatus: "not-started",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("chk_1");
    expect(emitted).not.toContain("acc_buyer");
    expect(emitted).not.toContain("cr_ready");
  });

  it("emits split-group summary telemetry without raw group references", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () =>
        createSession({
          cart_readiness_snapshot: { snapshotId: "cr_multi", sourceRevision: "cart_rev_1" } as never,
          split_group_handoff: {
            status: "ready",
            supportReference: "CS-CR_MULTI",
            groups: [
              {
                groupId: "cfg_card_vault",
                lineIds: ["cli_card_vault"],
                listingIds: ["lst_card_vault"],
                sellerAccountId: "acc_card_vault",
                sellerDisplayName: "Card Vault",
                itemCount: 1,
                packageCount: 1,
                deliveryPromise: null,
                shippingAmount: null,
                supportReference: "CSG-CARDVAULT",
                downstreamReferenceStatus: "not-started",
              },
              {
                groupId: "cfg_second_seller",
                lineIds: ["cli_second_seller"],
                listingIds: ["lst_second_seller"],
                sellerAccountId: "acc_second_seller",
                sellerDisplayName: "Second Seller",
                itemCount: 1,
                packageCount: 1,
                deliveryPromise: null,
                shippingAmount: null,
                supportReference: "CSG-SECONDSELLER",
                downstreamReferenceStatus: "not-started",
              },
            ],
          },
        }),
      ),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(new Request("http://checkout.test/account/checkout-sessions/chk_1"));

    expect(response.status).toBe(200);
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledTimes(2);
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.buy.split_group_summary_rendered",
        actorMode: "signed-in",
        entrySource: "buy-cart-readiness",
        scenarioState: "split-group",
        visibleState: "checkout-review-visible",
        sideEffectStatus: "forbidden-before-confirm",
        readinessContract: "checkout.cart-readiness.v1",
        readinessSnapshotState: "fresh",
        sourceRevisionState: "current",
        supportReferencePresent: true,
        downstreamStatus: "not-started",
        capabilityDecision: "enabled",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls);
    expect(emitted).not.toContain("chk_1");
    expect(emitted).not.toContain("acc_card_vault");
    expect(emitted).not.toContain("cfg_card_vault");
    expect(emitted).not.toContain("CSG-CARDVAULT");
    expect(emitted).not.toContain("CS-CR_MULTI");
  });

  it("emits guest buy-now checkout review telemetry", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () => createSession({ source_type: "buy-now" })),
    });
    const app = buildApp(services, createGuestBuyerActor(), checkoutObservabilityTelemetry);

    const response = await app.fetch(new Request("http://checkout.test/account/checkout-sessions/chk_1"));

    expect(response.status).toBe(200);
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.buy.guest_review_rendered",
        actorMode: "guest",
        entrySource: "buy-now",
        readinessContract: "checkout.session-read-model",
        readinessSnapshotState: "not-applicable",
        supportReferencePresent: false,
      }),
    );
  });

  it("passes cart readiness snapshot facts into cart checkout creation", async () => {
    const services = createServices();
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: {
            type: "cart",
            readinessSnapshotId: "cr_ready",
            readinessSourceRevision: "cr_source",
            readinessDecisions: {
              optimization: { decision: "declined", lineId: "cli_1", listingId: "lst_lower" },
            },
          },
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.createFromCart).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        readinessSnapshotId: "cr_ready",
        readinessSourceRevision: "cr_source",
        readinessDecisions: {
          lineOutcomes: [],
          optimization: { decision: "declined", lineId: "cli_1", listingId: "lst_lower" },
        },
      }),
      expect.any(Object),
    );
  });

  it("passes only the actor-bound Account and normalized anonymous source without exposing the key", async () => {
    const services = createServices();
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-account-id": "acc_attacker",
          "x-checkout-anonymous-cart-id": "  anon_raw_marker  ",
        },
        body: JSON.stringify({
          accountId: "acc_attacker",
          source: {
            type: "cart",
            readinessSnapshotId: "cr_union",
            readinessSourceRevision: "cr_union_source",
          },
        }),
      }),
    );
    const responseText = await response.text();

    expect(response.status).toBe(201);
    expect(services.createFromCart).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        presentedAnonymousCartId: "anon_raw_marker",
        readinessSnapshotId: "cr_union",
        readinessSourceRevision: "cr_union_source",
      }),
      expect.any(Object),
    );
    expect(responseText).not.toContain("anon_raw_marker");
  });

  it("lets a guest check out as many different items as a guest's cart holds", async () => {
    const services = createServices();
    const start = (app: ReturnType<typeof buildApp>) =>
      app.request("/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: { type: "cart", readinessSnapshotId: "cr_1", readinessSourceRevision: "rev_1" },
        }),
      });

    expect((await start(buildApp(services, createGuestBuyerActor()))).status).toBe(201);
    expect(services.createFromCart).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxCartLines: 50 }),
      expect.any(Object),
    );
    expect((await start(buildApp(services))).status).toBe(201);
    expect(services.createFromCart).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ maxCartLines: expect.anything() }),
      expect.any(Object),
    );
  });

  it.each(["   ", "cart_not_anonymous"])(
    "does not treat malformed anonymous header %j as cart authority",
    async (headerValue) => {
      const services = createServices();
      const app = buildApp(services);

      const response = await app.fetch(
        new Request("http://checkout.test/account/checkout-sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-cart-id": headerValue,
          },
          body: JSON.stringify({
            source: {
              type: "cart",
              readinessSnapshotId: "cr_ready",
              readinessSourceRevision: "cr_source",
            },
          }),
        }),
      );

      expect(response.status).toBe(201);
      expect(services.createFromCart).toHaveBeenCalledWith(
        expect.not.objectContaining({ presentedAnonymousCartId: expect.anything() }),
        expect.any(Object),
      );
    },
  );

  it("redacts an adversarial anonymous key from generic stale errors and telemetry", async () => {
    const consoleSpies = (["log", "info", "warn", "error"] as const).map((method) => vi.spyOn(console, method));
    try {
      const telemetry = { recordCheckoutEvent: vi.fn() };
      const services = createServices({
        createFromCart: vi.fn(async () => {
          throw new CheckoutDomainError(
            "Cart readiness changed. Review your cart before checkout.",
            "readiness_snapshot_stale",
          );
        }),
      });
      const app = buildApp(services, createBuyerActor(), telemetry);

      const response = await app.fetch(
        new Request("http://checkout.test/account/checkout-sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-cart-id": "anon_raw_marker",
          },
          body: JSON.stringify({
            source: {
              type: "cart",
              readinessSnapshotId: "cr_union",
              readinessSourceRevision: "cr_union_source",
            },
          }),
        }),
      );
      const responseText = await response.text();

      expect(response.status).toBe(400);
      expect(responseText).toContain("readiness_snapshot_stale");
      expect(responseText).not.toContain("anon_raw_marker");
      expect(JSON.stringify(telemetry.recordCheckoutEvent.mock.calls)).not.toContain("anon_raw_marker");
      expect(services.createFromCart).toHaveBeenCalledWith(
        expect.objectContaining({ presentedAnonymousCartId: "anon_raw_marker" }),
        expect.any(Object),
      );
      expect(JSON.stringify(consoleSpies.map((spy) => spy.mock.calls))).not.toContain("anon_raw_marker");
    } finally {
      for (const spy of consoleSpies) spy.mockRestore();
    }
  });

  it("does not create cart sessions without an actor or request context", async () => {
    const request = () =>
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-cart-id": "anon_raw_marker",
        },
        body: JSON.stringify({
          source: { type: "cart", readinessSnapshotId: "cr_union", readinessSourceRevision: "cr_union_source" },
        }),
      });
    const unauthenticatedServices = createServices();
    expect((await buildApp(unauthenticatedServices, null).fetch(request())).status).toBe(401);
    expect(unauthenticatedServices.createFromCart).not.toHaveBeenCalled();

    const missingContextServices = createServices();
    const missingContextApp = new Hono<CheckoutApiEnv>();
    missingContextApp.use("*", async (c, next) => {
      c.set("actor", createBuyerActor());
      c.set("context", null);
      await next();
    });
    missingContextApp.route("/account", createAccountCheckoutSessionRoutes(missingContextServices));

    expect((await missingContextApp.fetch(request())).status).toBe(401);
    expect(missingContextServices.createFromCart).not.toHaveBeenCalled();
  });

  it("sets verified shipping addresses silently", async () => {
    const verifiedAddress = {
      ...shippingAddress,
      verification: {
        status: "verified" as const,
        source: "easypost:test",
        checkedAt: "2026-07-07T00:00:00.000Z",
      },
    };
    const services = createServices({
      verifyShippingAddress: vi.fn(async () => ({ status: "accepted", shippingAddress: verifiedAddress }) as const),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/shipping-address", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress }),
      }),
    );

    expect(response.status).toBe(200);
    expect(services.setShippingAddress).toHaveBeenCalledWith(
      expect.objectContaining({ shippingAddress: verifiedAddress }),
      expect.any(Object),
    );
  });

  it("returns a standardized address choice before mutating checkout", async () => {
    const suggestedAddress = { ...shippingAddress, line1: "100 W Market St", postalCode: "60601-1000" };
    const services = createServices({
      verifyShippingAddress: vi.fn(
        async () =>
          ({
            status: "choice-required",
            suggestedAddress,
            verification: {
              status: "corrected",
              source: "easypost:test",
              checkedAt: "2026-07-07T00:00:00.000Z",
              suggestedAddress,
            },
            messages: ["USPS standardized this address."],
          }) as const,
      ),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/shipping-address", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "address_standardization_suggested" },
      suggestedAddress,
    });
    expect(services.setShippingAddress).not.toHaveBeenCalled();
  });

  it("blocks undeliverable checkout shipping addresses", async () => {
    const services = createServices({
      verifyShippingAddress: vi.fn(async () => {
        throw new CheckoutDomainError(
          "We could not verify this as a deliverable address. Use a deliverable shipping address before continuing.",
          "shipping_address_undeliverable",
        );
      }),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/shipping-address", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "shipping_address_undeliverable",
        message:
          "We could not verify this as a deliverable address. Use a deliverable shipping address before continuing.",
      },
    });
    expect(services.setShippingAddress).not.toHaveBeenCalled();
  });

  it.each([
    ["shipping-address", "shipping_address_required", "Confirm the shipping address before creating orders."],
    [
      "shipping-address",
      "shipping_address_unsupported",
      "This delivery region is not supported for checkout yet. Use a supported US delivery address.",
    ],
    [
      "shipping-address",
      "shipping_address_restricted",
      "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
    ],
    ["confirm", "shipping_address_required", "Confirm the shipping address before creating orders."],
    [
      "confirm",
      "shipping_address_unsupported",
      "This delivery region is not supported for checkout yet. Use a supported US delivery address.",
    ],
    [
      "confirm",
      "shipping_address_restricted",
      "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
    ],
  ] as const)("maps %s serviceability error %s to HTTP 400", async (endpoint, code, message) => {
    const services = createServices({
      setShippingAddress: vi.fn(async () => {
        throw new CheckoutDomainError(message, code);
      }),
    });
    const app = buildApp(services);
    const response = await app.fetch(
      new Request(`http://checkout.test/account/checkout-sessions/chk_1/${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress: shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code, message } });
    expect(services.setShippingAddress).toHaveBeenCalledTimes(1);
    expect(services.assertReadyForOrderCreation).not.toHaveBeenCalled();
    expect(services.recordCheckoutReservations).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
    expect(services.recordOfferSubmitted).not.toHaveBeenCalled();
    expect(mockCreateCheckoutInventoryReservations).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(mockSubmitPurchaseIntentThroughMarketplace).not.toHaveBeenCalled();
  });

  it.each([
    ["payment", { payment_id: "pay_existing" }, 200, "confirmed"],
    ["cancelled", { cancelled_at: "2026-10-25T00:00:00.000Z" }, 200, "cancelled"],
    ["offer", { submitted_offer_id: "off_existing" }, 200, "purchase-intent-submitted"],
    ["stale-preview", { fulfillment_preview_revision: "current-preview" }, 409, undefined],
  ] as const)(
    "preserves the %s confirm early return before address verification",
    async (_name, overrides, status, expectedStatus) => {
      const services = createServices({ getSession: vi.fn(async () => createSession(overrides)) });
      const response = await buildApp(services).request("/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress: { ...shippingAddress, line1: "PO Box 100" },
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
        }),
      });
      expect(response.status).toBe(status);
      const body = await response.json();
      if (expectedStatus) expect(body.status).toBe(expectedStatus);
      else expect(body.error.code).toBe("fulfillment_preview_stale");
      expect(services.verifyShippingAddress).not.toHaveBeenCalled();
      expect(services.setShippingAddress).not.toHaveBeenCalled();
      expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
      expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    },
  );

  it("returns the address choice response from confirm before mutating checkout", async () => {
    const suggestedAddress = { ...shippingAddress, line1: "100 W Market St" };
    const services = createServices({
      verifyShippingAddress: vi.fn(
        async () =>
          ({
            status: "choice-required",
            suggestedAddress,
            verification: {
              status: "corrected",
              source: "verification-test",
              checkedAt: "2026-10-25T00:00:00.000Z",
              suggestedAddress,
            },
            messages: ["Address was standardized."],
          }) as const,
      ),
    });
    const app = buildApp(services);
    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "address_standardization_suggested" } });
    expect(services.setShippingAddress).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("uses checkout entry attempt keys as idempotent cart session overrides", async () => {
    const createFromCart = vi.fn(async (params: Parameters<CheckoutSessionServices["createFromCart"]>[0]) => ({
      sessionId: params.sessionIdOverride ?? ("chk_missing_override" as never),
    }));
    const services = createServices({ createFromCart });
    const app = buildApp(services);
    const body = {
      entryAttemptKey: ENTRY_ATTEMPT_KEY,
      source: {
        type: "cart",
        readinessSnapshotId: "cr_ready",
        readinessSourceRevision: "cr_source",
        readinessDecisions: {
          optimization: { decision: "declined", lineId: "cli_1", listingId: "lst_lower" },
        },
      },
    };

    const first = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    const second = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstBody = await first.json();
    const secondBody = await second.json();
    expect(firstBody.session_id).toMatch(/^chk_[a-f0-9]{32}$/);
    expect(secondBody.session_id).toBe(firstBody.session_id);
    expect(createFromCart.mock.calls[0]?.[0].sessionIdOverride).toBe(
      createFromCart.mock.calls[1]?.[0].sessionIdOverride,
    );
    expect(String(firstBody.session_id)).not.toContain(ENTRY_ATTEMPT_KEY);
  });

  it("binds cart entry idempotency to the normalized presented anonymous source", async () => {
    const createFromCart = vi.fn(async (params: Parameters<CheckoutSessionServices["createFromCart"]>[0]) => ({
      sessionId: params.sessionIdOverride ?? ("chk_missing_override" as never),
    }));
    const app = buildApp(createServices({ createFromCart }));
    const body = JSON.stringify({
      entryAttemptKey: "chkentry_01JUNIONENTRYATTEMPT0000",
      source: { type: "cart", readinessSnapshotId: "cr_ready", readinessSourceRevision: "cr_source" },
    });
    const send = (anonymousCartId?: string) =>
      app.fetch(
        new Request("http://checkout.test/account/checkout-sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(anonymousCartId === undefined ? {} : { "x-checkout-anonymous-cart-id": anonymousCartId }),
          },
          body,
        }),
      );

    expect((await send("anon_cart_a")).status).toBe(201);
    expect((await send("anon_cart_b")).status).toBe(201);
    expect((await send("  anon_cart_a  ")).status).toBe(201);
    expect((await send()).status).toBe(201);
    expect((await send("   ")).status).toBe(201);
    expect((await send("acc_attacker")).status).toBe(201);
    expect(createFromCart.mock.calls[0]?.[0].sessionIdOverride).not.toBe(
      createFromCart.mock.calls[1]?.[0].sessionIdOverride,
    );
    expect(createFromCart.mock.calls[2]?.[0].sessionIdOverride).toBe(
      createFromCart.mock.calls[0]?.[0].sessionIdOverride,
    );
    for (const [params] of createFromCart.mock.calls.slice(3)) {
      // Fixed legacy digest of the unchanged entry derivation for this key; it
      // reproduces the shipped pin (chk_a98dcec9800de0f45d95eaf358974dc0) for the
      // retired key "entry_attempt_union", so pre-deploy Sessions still replay.
      expect(params.sessionIdOverride).toBe("chk_2037c24cbf73c4dbb2f9082ff022eab6");
      expect(params).not.toHaveProperty("presentedAnonymousCartId");
    }
  });

  it("rejects old-shaped cart readiness payloads without adapting them into checkout facts", async () => {
    const services = createServices({
      createFromCart: vi.fn(async () => {
        throw new CheckoutDomainError(
          "Cart readiness changed. Review your cart before checkout.",
          "readiness_snapshot_stale",
        );
      }),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: {
            type: "cart",
            cart_readiness_snapshot: {
              snapshot_id: "cr_old",
              source_revision: "cart_rev_old",
              unresolved_line_ids: [],
            },
            readiness_snapshot_id: "cr_old",
            readiness_source_revision: "cart_rev_old",
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "readiness_snapshot_stale",
        message: "Cart readiness changed. Review your cart before checkout.",
      },
    });
    expect(services.createFromCart).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        readinessSnapshotId: "",
        readinessSourceRevision: "",
        readinessDecisions: {
          lineOutcomes: [],
          optimization: null,
        },
      }),
      expect.any(Object),
    );
    expect(services.createBuyNow).not.toHaveBeenCalled();
    expect(services.createOfferIntent).not.toHaveBeenCalled();
  });

  it("normalizes buy-now session payloads into checkout-owned session creation", async () => {
    const services = createServices({
      createBuyNow: vi.fn(async () => ({
        sessionId: "chk_buy_now" as never,
        commitPosition: "42",
        commitEventIds: ["evt_checkout_session_started"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "42",
            eventIds: ["evt_checkout_session_started"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "buy-now",
            listingId: "lst_1",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            productSummary: "Raw",
            quantity: 2,
          },
          shippingOption: "priority",
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      session_id: "chk_buy_now",
      status: "started",
      commitPosition: "42",
      commitEventIds: ["evt_checkout_session_started"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "42",
          eventIds: ["evt_checkout_session_started"],
        },
      ],
    });
    expect(services.createBuyNow).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        listingId: "lst_1",
        productId: "cat_1::form:raw",
        selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
        quantity: 2,
        shippingOption: "priority",
        fulfillmentPreviewRevision: "buy_now_supply_ready",
      }),
      expect.any(Object),
    );
  });

  it("starts guest buy-now sessions directly without using the cart workaround", async () => {
    const services = createServices({
      createBuyNow: vi.fn(async () => ({
        sessionId: "chk_guest_buy_now" as never,
        commitPosition: "51",
        commitEventIds: ["evt_guest_buy_now_started"],
      })),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "buy-now",
            listingId: "lst_guest",
            lockedListingId: "lst_guest",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            quantity: 1,
          },
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      session_id: "chk_guest_buy_now",
      status: "started",
      commitPosition: "51",
      commitEventIds: ["evt_guest_buy_now_started"],
    });
    expect(services.createBuyNow).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_guest",
        listingId: "lst_guest",
        lockedListingId: "lst_guest",
        fulfillmentMode: "locked-listing",
        productId: "cat_1::form:raw",
        fulfillmentPreviewRevision: "buy_now_supply_ready",
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_guest",
          performedByUserId: "usr_guest_checkout",
        }),
      }),
    );
    expect(services.createFromCart).not.toHaveBeenCalled();
    expect(services.createOfferIntent).not.toHaveBeenCalled();
  });

  it("deduplicates buy-now entry attempts without pinning future attempts to the old session", async () => {
    const createBuyNow = vi.fn(async (params: Parameters<CheckoutSessionServices["createBuyNow"]>[0]) => ({
      sessionId: params.sessionIdOverride ?? ("chk_missing_override" as never),
    }));
    const services = createServices({ createBuyNow });
    const app = buildApp(services);
    const source = {
      type: "buy-now",
      listingId: "lst_1",
      lockedListingId: "lst_1",
      catalogItemId: "cat_1",
      productId: "cat_1::form:raw",
      itemTitle: "Charizard",
      selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
      quantity: 1,
    };
    async function start(entryAttemptKey: string) {
      const response = await app.fetch(
        new Request("http://checkout.test/account/checkout-sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ entryAttemptKey, source }),
        }),
      );

      expect(response.status).toBe(201);
      return response.json() as Promise<{ session_id: string }>;
    }

    const first = await start(ENTRY_ATTEMPT_KEY);
    const duplicate = await start(ENTRY_ATTEMPT_KEY);
    const futureAttempt = await start(SECOND_ENTRY_ATTEMPT_KEY);

    expect(duplicate.session_id).toBe(first.session_id);
    expect(futureAttempt.session_id).not.toBe(first.session_id);
    expect(createBuyNow.mock.calls[0]?.[0].sessionIdOverride).toBe(createBuyNow.mock.calls[1]?.[0].sessionIdOverride);
    expect(createBuyNow.mock.calls[2]?.[0].sessionIdOverride).not.toBe(
      createBuyNow.mock.calls[0]?.[0].sessionIdOverride,
    );
  });

  it("blocks buy-now session creation until Ordering can fulfill the locked listing", async () => {
    mockPreviewBuyNowCheckoutSupplyThroughOrdering.mockResolvedValue({
      ...readyBuyNowSupplyPreview(),
      readyLineKeys: [],
      unavailableLineKeys: ["lst_1:0"],
      unavailableLines: [
        {
          lineKey: "lst_1:0",
          catalogItemId: "cat_1",
          productId: "cat_1::form:raw",
          itemTitle: "Charizard",
          productSummary: "Raw",
          quantity: 1,
          reason: "Locked listing is unavailable.",
        },
      ],
      materialChangeReasons: ["unavailable-lines"],
    });
    const services = createServices();
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "buy-now",
            listingId: "lst_1",
            lockedListingId: "lst_1",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            productSummary: "Raw",
            quantity: 1,
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "unresolved_fulfillment",
        message: "This listing is still becoming available for checkout. Try again shortly.",
      },
    });
    expect(mockPreviewBuyNowCheckoutSupplyThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        shippingOption: "standard",
        optimizationGoal: "lowest-total",
        line: expect.objectContaining({
          listingId: "lst_1",
          lockedListingId: "lst_1",
          fulfillmentMode: "locked-listing",
          productId: "cat_1::form:raw",
        }),
      }),
    );
    expect(services.createBuyNow).not.toHaveBeenCalled();
  });

  it("rejects buy-now session creation without assigned fulfillment", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices();
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "buy-now",
            listingId: "",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            quantity: 1,
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "unresolved_fulfillment",
        message: "Resolve item availability before checkout starts.",
      },
    });
    expect(services.createBuyNow).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.readiness.unassigned_fulfillment",
        scenarioState: "unassigned-fulfillment",
        visibleState: "readiness-decision-visible",
        sideEffectStatus: "not-attempted",
        downstreamStatus: "not-started",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("chk_");
    expect(emitted).not.toContain("acc_buyer");
  });

  it("rejects old-shaped buy-now payloads instead of adapting old checkout links", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices();
    const app = buildApp(services, createGuestBuyerActor(), checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "buy-now",
            checkoutId: "old_checkout_1",
            checkoutSessionId: "old_session_1",
            oldCheckoutUrl: "/checkout/start?session=old_session_1",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            quantity: 1,
          },
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "unresolved_fulfillment",
        message: "Resolve item availability before checkout starts.",
      },
    });
    expect(services.createBuyNow).not.toHaveBeenCalled();
    expect(services.createFromCart).not.toHaveBeenCalled();
    expect(services.createOfferIntent).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        entrySource: "buy-now",
        actorMode: "guest",
        sideEffectStatus: "not-attempted",
        downstreamStatus: "not-started",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("old_checkout_1");
    expect(emitted).not.toContain("old_session_1");
    expect(emitted).not.toContain("/checkout/start");
  });

  it("normalizes offer-intent payloads into checkout-owned session creation", async () => {
    const services = createServices();
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "offer-intent",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            productSummary: "Raw",
            offerPriceAmount: "350.00",
            quantity: 2,
          },
          shippingOption: "priority",
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({
      session_id: "chk_offer",
      status: "started",
    });
    expect(services.createOfferIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        productId: "cat_1::form:raw",
        selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
        offerPriceAmount: "350.00",
        quantity: 2,
        shippingOption: "priority",
      }),
      expect.any(Object),
    );
  });

  it("blocks guest actors from starting offer-intent sessions", async () => {
    const services = createServices();
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "offer-intent",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            selectedOptions: [],
            offerPriceAmount: "350.00",
            quantity: 1,
          },
        }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "account_registration_required",
        message: "Register or sign in before submitting an offer.",
      },
    });
    expect(services.createOfferIntent).not.toHaveBeenCalled();
  });

  it.each([
    ["a person, whatever their role", { roleKey: "viewer", permissions: [] }, true],
    [
      "an agent allowed to check out and to change offers",
      checkoutAgent("dev.ucp.shopping.checkout:manage", "offers:write"),
      true,
    ],
    ["an agent allowed only to check out", checkoutAgent("dev.ucp.shopping.checkout:manage"), false],
  ] as const)("starts and confirms an offer as the permission allows, for %s", async (_who, access, allowed) => {
    const offerSession = createSession({ source_type: "offer-intent" });
    mockSubmitPurchaseIntentThroughMarketplace.mockResolvedValue({ offerId: "off_chk_1", writeResult: null });
    const services = createServices({
      getSession: vi.fn(async () => offerSession),
      selectShippingOption: vi.fn(async ({ sessionId }) => ({ sessionId, session: offerSession })),
      setShippingAddress: vi.fn(async ({ sessionId }) => ({ sessionId, session: offerSession })),
      recordOfferSubmitted: vi.fn(async ({ sessionId }) => ({ sessionId, session: offerSession })),
    });
    const app = buildApp(services, createBuyerActor(access as TestActorOverrides));
    const post = (path: string, body: object) =>
      app.fetch(
        new Request(`http://checkout.test/account/checkout-sessions${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    const started = await post("", {
      entryAttemptKey: ENTRY_ATTEMPT_KEY,
      source: {
        type: "offer-intent",
        catalogItemId: "cat_1",
        productId: "cat_1::form:raw",
        selectedOptions: [],
        offerPriceAmount: "350.00",
        quantity: 1,
      },
    });
    const confirmed = await post("/chk_1/confirm", {
      shippingAddress,
      shippingOption: "standard",
      marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
    });

    expect([started.status, confirmed.status]).toEqual(allowed ? [201, 200] : [403, 403]);
    for (const write of [
      services.createOfferIntent,
      services.selectShippingOption,
      services.setShippingAddress,
      mockSubmitPurchaseIntentThroughMarketplace,
      services.recordOfferSubmitted,
    ]) {
      expect(write).toHaveBeenCalledTimes(allowed ? 1 : 0);
    }
    if (!allowed) {
      expect(services.resolveEntryAttempt).not.toHaveBeenCalled();
      for (const refused of [started, confirmed]) {
        await expect(refused.json()).resolves.toMatchObject({ error: { code: "authorization_forbidden" } });
      }
    }
  });

  it("allows signed-in buyers without order-management permissions to start buy-now sessions", async () => {
    const services = createServices();
    const app = buildApp(services, createBuyerActor({ roleKey: "viewer", permissions: [] }));

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          entryAttemptKey: ENTRY_ATTEMPT_KEY,
          source: {
            type: "buy-now",
            listingId: "lst_1",
            catalogItemId: "cat_1",
            productId: "cat_1::form:raw",
            itemTitle: "Charizard",
            selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
            quantity: 1,
          },
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.createBuyNow).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        productId: "cat_1::form:raw",
        fulfillmentPreviewRevision: "buy_now_supply_ready",
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_buyer",
          performedByUserId: "usr_1",
        }),
      }),
    );
  });

  it("records shipping selection on the checkout session", async () => {
    const services = createServices();
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/shipping-option", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingOption: "expedited" }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      session_id: "chk_1",
      status: "shipping-option-selected",
    });
    expect(services.selectShippingOption).toHaveBeenCalledWith(
      {
        sessionId: "chk_1",
        accountId: "acc_buyer",
        shippingOption: "expedited",
      },
      expect.any(Object),
    );
  });

  it("records a reviewed fulfillment preview revision on the checkout session", async () => {
    const services = createServices();
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/fulfillment-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fulfillmentPreviewRevision: "fulfillment_rev_2" }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      session_id: "chk_1",
      status: "fulfillment-preview-recorded",
    });
    expect(services.recordFulfillmentPreview).toHaveBeenCalledWith(
      {
        sessionId: "chk_1",
        accountId: "acc_buyer",
        fulfillmentPreviewRevision: "fulfillment_rev_2",
      },
      expect.any(Object),
    );
  });

  describe("reviewed fulfillment preview revision", () => {
    const reviewedShippingAddress = {
      name: "Buyer",
      line1: "123 Test Street",
      line2: null,
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
    };
    const callerSnapshot = {
      ...readyBuyNowSupplyPreview(),
      optimizationGoal: "lowest-total",
      revision: "caller_snapshot_rev",
    };

    function postFulfillmentPreview(services: CheckoutSessionServices, body: Record<string, unknown>) {
      return buildApp(services).fetch(
        new Request("http://checkout.test/account/checkout-sessions/chk_1/fulfillment-preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    }

    it.each([
      { revisionInput: "omitted", body: {} },
      { revisionInput: "blank", body: { fulfillmentPreviewRevision: "   " } },
    ])(
      "records the calculated Ordering revision when review input has an $revisionInput revision",
      async ({ body }) => {
        const calculatedPreview = { ...readyBuyNowSupplyPreview(), revision: "ordering_rev_calculated" };
        mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(calculatedPreview);
        const services = createServices();

        const response = await postFulfillmentPreview(services, {
          ...body,
          shippingOption: "expedited",
          shippingAddress: reviewedShippingAddress,
        });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
          session_id: "chk_1",
          status: "fulfillment-preview-recorded",
        });
        expect(mockPreviewCheckoutFulfillmentThroughOrdering).toHaveBeenCalledWith(
          expect.any(Request),
          expect.objectContaining({ session_id: "chk_1" }),
          expect.objectContaining({
            shippingOption: "expedited",
            shippingAddress: expect.objectContaining({ line1: "123 Test Street" }),
          }),
        );
        expect(services.recordFulfillmentPreview).toHaveBeenCalledWith(
          {
            sessionId: "chk_1",
            accountId: "acc_buyer",
            fulfillmentPreviewRevision: "ordering_rev_calculated",
            fulfillmentPreviewSnapshot: calculatedPreview,
          },
          expect.any(Object),
        );
      },
    );

    it("keeps a non-blank caller revision ahead of the calculated revision", async () => {
      const calculatedPreview = { ...readyBuyNowSupplyPreview(), revision: "ordering_rev_calculated" };
      mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(calculatedPreview);
      const services = createServices();

      const response = await postFulfillmentPreview(services, {
        fulfillmentPreviewRevision: "caller_rev",
        shippingOption: "standard",
      });

      expect(response.status).toBe(200);
      expect(services.recordFulfillmentPreview).toHaveBeenCalledWith(
        {
          sessionId: "chk_1",
          accountId: "acc_buyer",
          fulfillmentPreviewRevision: "caller_rev",
          fulfillmentPreviewSnapshot: calculatedPreview,
        },
        expect.any(Object),
      );
    });

    it.each([
      {
        rejection: "a null Ordering preview",
        calculatedPreview: null,
        body: { shippingOption: "standard" },
      },
      {
        rejection: "a blank calculated revision",
        calculatedPreview: { ...readyBuyNowSupplyPreview(), revision: "  " },
        body: { shippingOption: "standard" },
      },
      {
        rejection: "no review input or revision",
        calculatedPreview: readyBuyNowSupplyPreview(),
        body: {},
      },
      {
        rejection: "a blank revision without review input",
        calculatedPreview: readyBuyNowSupplyPreview(),
        body: { fulfillmentPreviewRevision: "   " },
      },
      {
        rejection: "a supplied snapshot without a revision",
        calculatedPreview: readyBuyNowSupplyPreview(),
        body: { fulfillmentPreviewSnapshot: callerSnapshot },
      },
    ])("rejects $rejection without recording a preview", async ({ calculatedPreview, body }) => {
      mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(calculatedPreview);
      const services = createServices();

      const response = await postFulfillmentPreview(services, body);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: {
          code: "fulfillment_preview_required",
          message: "Fulfillment preview must include a revision.",
        },
      });
      expect(services.recordFulfillmentPreview).not.toHaveBeenCalled();
    });

    it.each([
      { field: "fulfillmentPreviewSnapshot", revision: undefined },
      { field: "fulfillmentPreviewSnapshot", revision: "ordering_rev_calculated" },
      { field: "fulfillmentPreview", revision: undefined },
    ])(
      "records Ordering's preview, not the $field a caller posts (revision $revision)",
      async ({ field, revision }) => {
        const calculatedPreview = { ...readyBuyNowSupplyPreview(), revision: "ordering_rev_calculated" };
        mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(calculatedPreview);
        const services = createServices();

        const response = await postFulfillmentPreview(services, {
          [field]: callerSnapshot,
          fulfillmentPreviewRevision: revision,
          shippingOption: "standard",
        });

        expect(response.status).toBe(200);
        expect(services.recordFulfillmentPreview).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            fulfillmentPreviewRevision: "ordering_rev_calculated",
            fulfillmentPreviewSnapshot: calculatedPreview,
          }),
          expect.any(Object),
        );
      },
    );

    it("records no preview lines when a caller posts a preview with only its revision", async () => {
      const services = createServices();

      const response = await postFulfillmentPreview(services, {
        fulfillmentPreviewSnapshot: callerSnapshot,
        fulfillmentPreviewRevision: callerSnapshot.revision,
      });

      expect(response.status).toBe(200);
      expect(services.recordFulfillmentPreview).toHaveBeenCalledExactlyOnceWith(
        { sessionId: "chk_1", accountId: "acc_buyer", fulfillmentPreviewRevision: "caller_snapshot_rev" },
        expect.any(Object),
      );
    });

    it("does not calculate a preview from stored session inputs when no review input or revision is posted", async () => {
      const services = createServices();

      await postFulfillmentPreview(services, {});

      expect(mockPreviewCheckoutFulfillmentThroughOrdering).not.toHaveBeenCalled();
    });
  });

  const confirmNewCheckout = it.each([null, "ctoken_fixture"]);
  confirmNewCheckout("records new checkout orders and payment (%s)", async (confirmationTokenId) => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingApiWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue({
      ...createPaymentResult("pay_1"),
      ...(confirmationTokenId
        ? { processor_status: "requires_action", processor_redirect_url: "https://hooks.stripe.test/auth" }
        : {}),
    });
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordPaymentStarted: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ session_id: sessionId, payment_id: "pay_1" }),
        commitPosition: "91",
        commitEventIds: ["evt_checkout_payment_started"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "91",
            eventIds: ["evt_checkout_payment_started"],
          },
        ],
      })),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          confirmationTokenId,
        }),
      }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      payment_id: "pay_1",
      order_ids: ["ord_1"],
      ...(confirmationTokenId ? { payment_authentication_url: "https://hooks.stripe.test/auth" } : {}),
    });
    expect(body).toMatchObject({
      commitPosition: "91",
      commitEventIds: ["evt_order_created", "evt_pay_1", "evt_checkout_payment_started"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "91",
          eventIds: ["evt_checkout_payment_started"],
        },
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
        {
          sourceContextName: "payments",
          maxGlobalPosition: "84",
          eventIds: ["evt_pay_1"],
        },
      ],
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledTimes(1);
    expect(services.recordOrdersCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chk_1",
        orderIds: ["ord_1"],
        orderWriteCommitPositions: orderingApiWriteResult.commitPositions,
      }),
      expect.any(Object),
    );
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      {
        commandReceipt: {
          commitEventIds: ["evt_order_created"],
          commitPositions: orderingApiWriteResult.commitPositions,
        },
      },
      ...(confirmationTokenId ? [{ confirmationTokenId }] : []),
    );
    expect(services.recordPaymentStarted).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chk_1", paymentId: "pay_1" }),
      expect.any(Object),
    );
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.reconciliation.pending_visible",
        actorMode: "signed-in",
        entrySource: "buy-cart-readiness",
        scenarioState: "pending-downstream",
        visibleState: "support-safe-status-visible",
        sideEffectStatus: "pending-downstream",
        readinessContract: "downstream-owned-fact",
        downstreamStatus: "payment-started",
        supportReferencePresent: true,
        capabilityDecision: "enabled",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("chk_1");
    expect(emitted).not.toContain("acc_buyer");
    expect(emitted).not.toContain("ord_1");
    expect(emitted).not.toContain("pay_1");
    expect(emitted).not.toContain("ctoken_");
  });

  it.each([
    ["payment_declined", 400, "ctoken_fixture"],
    ["active_payment_exists_for_order_set", 400, null],
    ["payment_creation_in_progress", 409, null],
    ["payment_creation_rejected", 409, null],
    ["payment_start_ambiguous", 409, "ctoken_fixture"],
  ])("returns %s without confirming Checkout", async (code, status, confirmationTokenId) => {
    const error = { code, message: "Payment hasn't started." };
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingApiWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error(error.message), { status, body: { error } }),
    );
    const services = createServices();
    const response = await buildApp(services).fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          confirmationTokenId,
        }),
      }),
    );

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error });
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("keeps a Payments code it does not know to itself", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingApiWriteResult,
    });
    const message = "Payment could not start.";
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error(message), {
        status: 400,
        body: { error: { code: "active_payment_exists_elsewhere", message } },
      }),
    );
    const services = createServices();
    const response = await buildApp(services).fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: { code: "validation_failed", message } });
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("records successful checkout holds before returning line-level reservation failures", async () => {
    const reservation = {
      holdId: "hld_checkout_1",
      lineKey: "cli_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: "2026-04-29T00:15:00.000Z",
      extensionCount: 0,
      status: "active",
    } as const;
    const unavailableLine = {
      lineKey: "cli_2",
      sellerAccountId: "acc_seller_2",
      inventoryItemId: "inv_2",
      catalogItemId: "cat_2",
      productId: "prod_2",
      itemTitle: "Blastoise",
      productSummary: "Raw",
      quantity: 1,
      reason: "reserved-by-another-buyer",
    } as const;
    mockCreateCheckoutInventoryReservations.mockResolvedValue({
      reservations: [reservation],
      ended: [],
      unavailableLines: [unavailableLine],
    });
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordCheckoutReservations: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ session_id: sessionId, checkout_reservations: [reservation] }),
        commitPosition: "67",
        commitEventIds: ["evt_checkout_reservations_recorded"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "67",
            eventIds: ["evt_checkout_reservations_recorded"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "checkout_reservation_unavailable",
        message: "One or more checkout items were just reserved by another buyer.",
      },
      unavailableLines: [unavailableLine],
      commitPosition: "67",
      commitEventIds: ["evt_checkout_reservations_recorded"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "67",
          eventIds: ["evt_checkout_reservations_recorded"],
        },
      ],
    });
    expect(services.recordCheckoutReservations).toHaveBeenCalledWith(
      {
        sessionId: "chk_1",
        accountId: "acc_buyer",
        reservations: [reservation],
      },
      expect.any(Object),
    );
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("records the holds it placed before it answers that a later line failed", async () => {
    const reservation = {
      holdId: "hld_1",
      lineKey: "cli_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: "2026-04-22T00:15:00.000Z",
      extensionCount: 0,
      status: "active",
    } as const;
    mockCreateCheckoutInventoryReservations.mockResolvedValue({
      reservations: [reservation],
      ended: [],
      unavailableLines: [],
      failure: { error: new Error("Inventory did not answer.") },
    });
    const services = createServices({ getSession: vi.fn(async () => createSession()) });

    const response = await buildApp(services).fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(500);
    await expect(response.text()).resolves.not.toContain("Inventory did not answer.");
    expect(services.recordCheckoutReservations).toHaveBeenCalledWith(
      { sessionId: "chk_1", accountId: "acc_buyer", reservations: [reservation] },
      expect.any(Object),
    );
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
  });
  it("confirms a multi-seller buy checkout with one payment action and support-safe group references", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const multiSellerSession = createSession({
      session_id: "chk_multi_seller",
      lines: [
        {
          listingId: "lst_card_vault",
          cartLineId: "cli_card_vault",
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form:raw",
          itemTitle: "Charizard",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: "Raw",
          quantity: 1,
          fulfillmentMode: "locked-listing",
          lockedListingId: "lst_card_vault",
          sellerPreferenceId: null,
          availabilityState: "available",
        },
        {
          listingId: "lst_second_seller",
          cartLineId: "cli_second_seller",
          catalogItemId: "cat_blastoise",
          productId: "cat_blastoise::form:raw",
          itemTitle: "Blastoise",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: "Raw",
          quantity: 1,
          fulfillmentMode: "locked-listing",
          lockedListingId: "lst_second_seller",
          sellerPreferenceId: null,
          availabilityState: "available",
        },
      ],
      split_group_handoff: {
        status: "ready",
        supportReference: "CS-CR_MULTI",
        groups: [
          {
            groupId: "cfg_card_vault",
            lineIds: ["cli_card_vault"],
            listingIds: ["lst_card_vault"],
            sellerAccountId: "acc_card_vault",
            sellerDisplayName: "Card Vault",
            itemCount: 1,
            packageCount: 1,
            deliveryPromise: null,
            shippingAmount: null,
            supportReference: "CSG-CARDVAULT",
            downstreamReferenceStatus: "not-started",
          },
          {
            groupId: "cfg_second_seller",
            lineIds: ["cli_second_seller"],
            listingIds: ["lst_second_seller"],
            sellerAccountId: "acc_second_seller",
            sellerDisplayName: "Second Seller",
            itemCount: 1,
            packageCount: 1,
            deliveryPromise: null,
            shippingAmount: null,
            supportReference: "CSG-SECONDSELLER",
            downstreamReferenceStatus: "not-started",
          },
        ],
      },
    });
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_card_vault", "ord_second_seller"],
      orderedLines: whole("cli_card_vault", "cli_second_seller"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_multi_seller"));
    const services = createServices({
      getSession: vi.fn(async () => multiSellerSession),
      setShippingAddress: vi.fn(async () => ({ sessionId: "chk_multi_seller", session: multiSellerSession })),
      assertReadyForOrderCreation: vi.fn(async () => multiSellerSession),
      recordOrdersCreated: vi.fn(async () => ({
        sessionId: "chk_multi_seller",
        session: createSession({
          ...multiSellerSession,
          order_ids: ["ord_card_vault", "ord_second_seller"],
        }),
      })),
      recordPaymentStarted: vi.fn(async () => ({
        sessionId: "chk_multi_seller",
        session: createSession({
          ...multiSellerSession,
          order_ids: ["ord_card_vault", "ord_second_seller"],
          payment_id: "pay_multi_seller",
        }),
      })),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_multi_seller/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_multi" }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      payment_id: "pay_multi_seller",
      order_ids: ["ord_card_vault", "ord_second_seller"],
      status: "confirmed",
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledTimes(1);
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({
        session_id: "chk_multi_seller",
        split_group_handoff: expect.objectContaining({
          supportReference: "CS-CR_MULTI",
          groups: expect.arrayContaining([
            expect.objectContaining({ supportReference: "CSG-CARDVAULT" }),
            expect.objectContaining({ supportReference: "CSG-SECONDSELLER" }),
          ]),
        }),
      }),
      expect.any(Object),
      expect.any(Object),
    );
    expect(services.recordOrdersCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chk_multi_seller",
        orderIds: ["ord_card_vault", "ord_second_seller"],
        orderedLines: whole("cli_card_vault", "cli_second_seller"),
      }),
      expect.any(Object),
    );
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_multi_seller",
      ["ord_card_vault", "ord_second_seller"],
      null,
      "card",
      "quote_multi",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      undefined,
    );
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.reconciliation.pending_visible",
        sideEffectStatus: "pending-downstream",
        downstreamStatus: "payment-started",
        supportReferencePresent: true,
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("chk_multi_seller");
    expect(emitted).not.toContain("ord_card_vault");
    expect(emitted).not.toContain("pay_multi_seller");
    expect(emitted).not.toContain("CSG-CARDVAULT");
  });

  it("rejects stale active-session readiness before committing orders or payment", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () => {
        throw new CheckoutDomainError(
          "Cart readiness changed. Review your cart before checkout.",
          "readiness_snapshot_stale",
        );
      }),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "readiness_snapshot_stale",
        message: "Cart readiness changed. Review your cart before checkout.",
      },
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(services.setShippingAddress).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.session.active_stale_recovery",
        sideEffectStatus: "not-attempted",
        downstreamStatus: "not-started",
      }),
    );
  });

  it("rejects stale split-group handoff before creating checkout orders", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      assertReadyForOrderCreation: vi.fn(async () => {
        throw new CheckoutDomainError(
          "Cart readiness changed. Review your cart before checkout.",
          "split_group_handoff_stale",
        );
      }),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "split_group_handoff_stale",
        message: "Cart readiness changed. Review your cart before checkout.",
      },
    });
    expect(services.setShippingAddress).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chk_1", accountId: "acc_buyer" }),
      expect.any(Object),
    );
    expect(services.assertReadyForOrderCreation).toHaveBeenCalledWith({
      sessionId: "chk_1",
      accountId: "acc_buyer",
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.session.active_stale_recovery",
        sideEffectStatus: "not-attempted",
        downstreamStatus: "not-started",
      }),
    );
  });

  it("rejects restricted delivery addresses before creating checkout orders", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      assertReadyForOrderCreation: vi.fn(async () => {
        throw new CheckoutDomainError(
          "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
          "shipping_address_restricted",
        );
      }),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress: { ...shippingAddress, line1: "PO Box 100" },
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "shipping_address_restricted",
        message:
          "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
      },
    });
    expect(services.setShippingAddress).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chk_1", accountId: "acc_buyer" }),
      expect.any(Object),
    );
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.address.serviceability_failed",
        scenarioState: "blocked",
        visibleState: "checkout-permanent-recovery-visible",
        sideEffectStatus: "not-attempted",
        providerCategory: "fulfillment",
        downstreamStatus: "not-started",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("PO Box");
    expect(emitted).not.toContain("100");
    expect(emitted).not.toContain("chk_1");
    expect(emitted).not.toContain("acc_buyer");
  });

  it("rejects unsupported customer economics input before checkout side effects", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices();
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          promoCode: "SAVE10",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "checkout_economics_unsupported",
        message: "Promo codes, gift cards, and store credit are not available in checkout yet.",
      },
    });
    expect(services.getSession).not.toHaveBeenCalled();
    expect(services.setShippingAddress).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.capability.promo_credit_gift_card_state",
        scenarioState: "unsupported-capability",
        visibleState: "checkout-review-visible",
        sideEffectStatus: "not-attempted",
        capabilityDecision: "blocked",
        downstreamStatus: "not-started",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("SAVE10");
    expect(emitted).not.toContain("chk_1");
    expect(emitted).not.toContain("acc_buyer");
  });

  it("emits changed economics telemetry before stale fulfillment confirmation can commit", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () =>
        createSession({
          fulfillment_preview_revision: "fulfillment-rev-2",
          cart_readiness_snapshot: { snapshotId: "cr_ready", sourceRevision: "cart_rev_1" } as never,
        }),
      ),
    });
    const app = buildApp(services, undefined, checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          fulfillmentPreviewRevision: "fulfillment-rev-1",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "fulfillment_preview_stale",
        message: "Fulfillment changed. Review the latest checkout preview before continuing.",
      },
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.economics.changed_review_required",
        scenarioState: "blocked",
        visibleState: "checkout-review-visible",
        sideEffectStatus: "not-attempted",
        readinessContract: "checkout.cart-readiness.v1",
        readinessSnapshotState: "fresh",
        sourceRevisionState: "fulfillment-preview-stale",
        supportReferencePresent: false,
        capabilityDecision: "blocked",
      }),
    );
  });

  it("confirms with Ordering when a visibly refreshed fulfillment preview is acknowledged", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingApiWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const services = createServices({
      getSession: vi.fn(async () =>
        createSession({
          fulfillment_preview_revision: "fulfillment-rev-1",
        }),
      ),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          fulfillmentPreviewRevision: "fulfillment-rev-2",
          acknowledgedMaterialChanges: true,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.any(Object),
      expect.objectContaining({ readyLineKeys: expect.any(Array) }),
      {
        fulfillmentPreviewRevision: "fulfillment-rev-2",
        acknowledgedMaterialChanges: true,
        checkoutReservations: [],
      },
    );
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
  });

  it("does not support payment deferral payloads before committing orders or payment", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          deferPayment: true,
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_quote_required",
        message: "Review the latest payable total before payment starts.",
      },
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("rejects payment confirmation before committing orders when fee quote is missing", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_quote_required",
        message: "Review the latest payable total before payment starts.",
      },
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("rejects mismatched payment method and fee quote before committing orders", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          paymentMethodCategory: "bank-account",
          marketplaceCheckoutFeeQuoteFingerprint:
            "marketplace-checkout-fee-v1|card|489.00|0.00|489.00|14.67|503.67|503.67",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_quote_required",
        message: "Review the latest payable total before payment starts.",
      },
    });
    expectNoCheckoutConfirmSideEffects(services);
  });

  it("retries payment recording without recreating orders", async () => {
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_existing"));
    const sessionWithOrders = createSession({ order_ids: ["ord_existing"], payment_id: null });
    const services = createServices({
      getSession: vi.fn(async () => sessionWithOrders),
      setShippingAddress: vi.fn(async ({ sessionId }) => ({ sessionId, session: sessionWithOrders })),
      recordPaymentStarted: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_existing"], payment_id: "pay_existing" }),
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_existing"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      undefined,
    );
    expect(services.recordPaymentStarted).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay_existing" }),
      expect.any(Object),
    );
  });

  it("passes requested balance credit when confirming checkout", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          requestedBalanceCreditAmount: "8.50",
          paymentMethodCategory: "bank-account",
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          shippingAddress,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      "8.50",
      "bank-account",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      undefined,
    );
  });

  it("asks checkout review to refresh when Payments rejects a stale fee quote", async () => {
    const refreshedMarketplaceQuote = {
      marketplace_checkout_fee_amount: "0.55",
      marketplace_checkout_fee_reduction_amount: "0.00",
      total_amount: "7.36",
      processor_amount: "7.36",
      quote_fingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.55|7.36|7.36",
    };
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error("Review the latest payable total before payment starts."), {
        status: 409,
        body: {
          error: {
            code: "fee_quote_stale",
            message: "Marketplace checkout fee quote changed. Review the latest payable total before paying.",
          },
          marketplace_checkout_fee: refreshedMarketplaceQuote,
        },
      }),
    );
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_1"] }),
        commitPosition: "77",
        commitEventIds: ["evt_checkout_orders_created"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "77",
            eventIds: ["evt_checkout_orders_created"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_quote_required",
        message: "Review the latest payable total before payment starts.",
      },
      marketplace_checkout_fee: refreshedMarketplaceQuote,
      commitPosition: "77",
      commitEventIds: ["evt_checkout_orders_created"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "77",
          eventIds: ["evt_checkout_orders_created"],
        },
      ],
    });
    expect(services.recordOrdersCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chk_1",
        orderIds: ["ord_1"],
        orderWriteCommitPositions: [],
      }),
      expect.any(Object),
    );
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  // #10785: Payments starts a payment only for orders.manage or guest-checkout.manage, so confirm
  // refuses before it reserves stock or creates orders the buyer could not pay for.
  it.each([
    ["an owner whose email is unverified", "owner", "email_verification_required", "Verify your email before you pay."],
    ["a role without order management", "viewer", "authorization_forbidden", "This account cannot pay for purchases."],
  ])("refuses Pay now for %s before any reservation or order", async (_label, roleKey, code, message) => {
    const services = createServices({ getSession: vi.fn(async () => createSession()) });
    const app = buildApp(services, createBuyerActor({ roleKey, permissions: ["orders.view"], ...withheldFor(code) }));

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: { code, message: expect.stringContaining(message) },
    });
    expect(services.setShippingAddress).not.toHaveBeenCalled();
    expect(mockCreateCheckoutInventoryReservations).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("answers a repeat Pay now on orders the buyer cannot pay for with the reason, not a 400", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession({ order_ids: ["ord_1"] })),
      resumeOrderCartCleanup: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_1"] }),
      })),
    });
    const app = buildApp(
      services,
      createBuyerActor({
        roleKey: "owner",
        permissions: ["orders.view"],
        ...withheldFor("email_verification_required"),
      }),
    );

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "email_verification_required" } });
    expect(services.resumeOrderCartCleanup).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  /** The route wired to the real retained cart cleanup, counting its cart attempts and its completion write. */
  async function retainedCleanupRoute(actor: ReturnType<typeof createBuyerActor>) {
    const { createCheckoutSessionCleanupService } = await import("./session-cleanup");
    const { eventStore } = createInMemoryEventStore();
    const row = createSession({ order_ids: ["ord_1"] });
    let state = {
      ...initialCheckoutSessionState,
      sessionId: "chk_1",
      buyerAccountId: "acc_buyer",
      sourceType: "cart",
      orderIds: ["ord_1"],
      lines: row.lines,
      orderCartCleanup: {
        status: "pending",
        plan: { buyerAccountId: "acc_buyer", sourceOwnerKeys: ["acc_buyer"], lineIds: ["cli_1"] },
      },
    };
    const cartAttempts = vi.fn(async () => ({
      result: { ownerStatus: "committed", vector: [{ outcome: "succeeded" }] },
    }));
    const cleanupCompletions = vi.fn(async () => {
      state = { ...state, orderCartCleanup: { ...state.orderCartCleanup, status: "complete" } };
      return { sessionId: "chk_1", session: row };
    });
    const cleanup = createCheckoutSessionCleanupService({
      eventStore,
      cart: { listClaimedOwnerKeys: async () => [], executeCartAttempt: cartAttempts },
      repository: { load: async () => ({ state }) },
      loadSessionStateForBuyer: async () => state,
      applySessionCommandForBuyer: cleanupCompletions,
      stateToCheckoutSessionRow: () => row,
    } as never);
    const services = createServices({
      getSession: vi.fn(async () => row),
      resumeOrderCartCleanup: cleanup.resumeOrderCartCleanup,
    });
    const response = await buildApp(services, actor).fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );
    return { response, cartAttempts, cleanupCompletions };
  }

  it.each([
    ["an owner whose email is unverified", "owner", "email_verification_required"],
    ["a role without order management", "viewer", "authorization_forbidden"],
  ])(
    "refuses a repeat Pay now for %s before the committed orders' retained cart cleanup",
    async (_label, roleKey, code) => {
      const { response, cartAttempts, cleanupCompletions } = await retainedCleanupRoute(
        createBuyerActor({ roleKey, permissions: ["orders.view"], ...withheldFor(code) }),
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({ error: { code } });
      expect(cartAttempts).not.toHaveBeenCalled();
      expect(cleanupCompletions).not.toHaveBeenCalled();
      expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    },
  );

  it("finishes the retained cart cleanup once and resumes payment for a buyer who may pay", async () => {
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const { response, cartAttempts, cleanupCompletions } = await retainedCleanupRoute(
      createBuyerActor({ roleKey: "owner", permissions: ["orders.view", "orders.manage"] }),
    );

    expect(response.status).toBe(200);
    expect(cartAttempts).toHaveBeenCalledTimes(1);
    expect(cleanupCompletions).toHaveBeenCalledTimes(1);
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
  });

  it("still lets a guest buyer pay", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingWriteResult,
    });
    const services = createServices({
      getSession: vi.fn(async () => createSession({ buyer_account_id: "acc_guest" })),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ buyer_account_id: "acc_guest", order_ids: ["ord_1"] }),
      })),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).not.toBe(403);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
  });

  it("asks checkout review to retry when Payments has not observed newly created orders", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error("Order ord_1 was not found."), {
        status: 400,
        body: {
          error: {
            code: "validation_failed",
            message: "Order ord_1 was not found.",
          },
        },
      }),
    );
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_1"] }),
        commitPosition: "77",
        commitEventIds: ["evt_checkout_orders_created"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "77",
            eventIds: ["evt_checkout_orders_created"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_start_pending",
        message: "Payment setup is still catching up. Review checkout again before payment starts.",
      },
      commitPosition: "77",
      commitEventIds: ["evt_order_created", "evt_checkout_orders_created"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "77",
          eventIds: ["evt_checkout_orders_created"],
        },
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
    expect(services.recordOrdersCreated).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chk_1",
        orderIds: ["ord_1"],
        orderWriteCommitPositions: orderingWriteResult.commandReceipt.commitPositions,
      }),
      expect.any(Object),
    );
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("uses stored order write positions when retrying payment after orders already exist", async () => {
    const orderedSession = createSession({
      order_ids: ["ord_1"],
      order_write_commit_positions: orderingWriteResult.commandReceipt.commitPositions,
      updated_at: new Date().toISOString(),
      payment_id: null,
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error("Order ord_1 was not found."), {
        status: 400,
        body: {
          error: {
            code: "validation_failed",
            message: "Order ord_1 was not found.",
          },
        },
      }),
    );
    const services = createServices({
      getSession: vi.fn(async () => orderedSession),
      assertReadyForOrderCreation: vi.fn(),
      recordOrdersCreated: vi.fn(),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_start_pending",
        message: "Payment setup is still catching up. Review checkout again before payment starts.",
      },
      commitEventIds: ["evt_order_created"],
      commitPositions: [
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
    expect(services.assertReadyForOrderCreation).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      {
        commandReceipt: {
          commitEventIds: ["evt_order_created"],
          commitPositions: orderingWriteResult.commandReceipt.commitPositions,
        },
      },
    );
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("asks checkout review to retry when Payments sees newly created orders before pending-payment", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error("Order ord_1 is not eligible for payment in status pending-reservation."), {
        status: 400,
        body: {
          error: {
            code: "order_not_payment_ready",
            message: "Order ord_1 is not eligible for payment in status pending-reservation.",
          },
        },
      }),
    );
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_1"] }),
        commitPosition: "77",
        commitEventIds: ["evt_checkout_orders_created"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "77",
            eventIds: ["evt_checkout_orders_created"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_start_pending",
        message: "Payment setup is still catching up. Review checkout again before payment starts.",
      },
      commitPosition: "77",
      commitEventIds: ["evt_order_created", "evt_checkout_orders_created"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "77",
          eventIds: ["evt_checkout_orders_created"],
        },
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("asks checkout review to retry when Payments order-input fresh-read times out", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error("Projection read model did not catch up before the freshness timeout."), {
        status: 503,
        body: {
          error: {
            code: "projection_freshness_timeout",
            message: "Projection read model did not catch up before the freshness timeout.",
          },
        },
      }),
    );
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_1"] }),
        commitPosition: "77",
        commitEventIds: ["evt_checkout_orders_created"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "77",
            eventIds: ["evt_checkout_orders_created"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "payment_start_pending",
        message: "Payment setup is still catching up. Review checkout again before payment starts.",
      },
      commitPosition: "77",
      commitEventIds: ["evt_order_created", "evt_checkout_orders_created"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "77",
          eventIds: ["evt_checkout_orders_created"],
        },
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("keeps unrelated payment validation failures as validation errors after orders are created", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockRejectedValue(
      Object.assign(new Error("Payment method is unavailable."), {
        status: 400,
        body: {
          error: {
            code: "validation_failed",
            message: "Payment method is unavailable.",
          },
        },
      }),
    );
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ order_ids: ["ord_1"] }),
        commitPosition: "77",
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          paymentMethodCategory: "card",
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
        }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "validation_failed",
        message: "Payment method is unavailable.",
      },
    });
    expect(services.recordOrdersCreated).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chk_1", orderIds: ["ord_1"] }),
      expect.any(Object),
    );
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
  });

  it("rejects guest saved checkout instruments before checkout side effects", async () => {
    const checkoutObservabilityTelemetry = { recordCheckoutEvent: vi.fn() };
    const services = createServices({
      getSession: vi.fn(async () => {
        throw new Error("guest saved instrument should fail before session lookup");
      }),
    });
    const app = buildApp(services, createGuestBuyerActor(), checkoutObservabilityTelemetry);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          savedCheckoutInstrumentId: "pci_guest",
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "saved_checkout_instrument_unavailable",
        message: "Saved payment methods are available after sign-in. Continue with card payment.",
      },
    });
    expectNoCheckoutConfirmSideEffects(services);
    expect(checkoutObservabilityTelemetry.recordCheckoutEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: "checkout.capability.accelerated_or_saved_disabled",
        actorMode: "guest",
        scenarioState: "disabled-capability",
        visibleState: "checkout-review-visible",
        sideEffectStatus: "not-attempted",
        providerCategory: "payments",
        capabilityDecision: "blocked",
        downstreamStatus: "not-started",
      }),
    );
    const emitted = JSON.stringify(checkoutObservabilityTelemetry.recordCheckoutEvent.mock.calls[0]?.[0]);
    expect(emitted).not.toContain("pci_guest");
    expect(emitted).not.toContain("chk_1");
    expect(emitted).not.toContain("acc_guest");
  });

  it("rejects guest save-payment requests before checkout side effects", async () => {
    const services = createServices({
      getSession: vi.fn(async () => {
        throw new Error("guest saved payment request should fail before session lookup");
      }),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          savePaymentMethodForFuture: true,
        }),
      }),
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "saved_checkout_instrument_unavailable",
        message: "Saved payment methods are available after sign-in. Continue with card payment.",
      },
    });
    expectNoCheckoutConfirmSideEffects(services);
  });

  it("passes saved checkout instruments through signed-in confirmation", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const services = createServices({
      getSession: vi.fn(async () => createSession()),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          savedCheckoutInstrumentId: " pci_saved ",
          savePaymentMethodForFuture: true,
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      "pci_saved",
      false,
      "/account/payments/:paymentId",
      null,
      undefined,
    );
  });

  it("treats blank saved checkout instruments as absent", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const services = createServices({
      getSession: vi.fn(async () => createSession({ buyer_account_id: "acc_guest" })),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shippingAddress,
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          savedCheckoutInstrumentId: "   ",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/checkout/payments/:paymentId",
      null,
      undefined,
    );
  });

  it("submits purchase intent through Marketplace without creating orders or payment", async () => {
    mockSubmitPurchaseIntentThroughMarketplace.mockResolvedValue({
      offerId: "off_chk_1",
      writeResult: {
        id: "off_chk_1",
        commandReceipt: {
          mode: "eventual",
          commitPosition: "42",
          commitEventIds: ["evt_marketplace_offer_submitted"],
          commitPositions: [
            {
              sourceContextName: "marketplace",
              maxGlobalPosition: "42",
              eventIds: ["evt_marketplace_offer_submitted"],
            },
          ],
        },
      },
    });
    const offerIntentSession = createSession({
      source_type: "offer-intent",
      lines: [
        {
          listingId: null,
          cartLineId: null,
          catalogItemId: "cat_1",
          productId: "cat_1::form:raw",
          itemTitle: "Charizard",
          itemSubtitle: null,
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Raw",
          offerPriceAmount: "350.00",
          quantity: 1,
          availabilityState: "waiting-for-supply",
        },
      ],
    });
    const services = createServices({
      getSession: vi.fn(async () => offerIntentSession),
      setShippingAddress: vi.fn(async ({ sessionId }) => ({ sessionId, session: offerIntentSession })),
      recordOfferSubmitted: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: { ...offerIntentSession, submitted_offer_id: "off_chk_1" },
        commitPosition: "43",
        commitEventIds: ["evt_checkout_offer_submitted"],
        commitPositions: [
          {
            sourceContextName: "checkout",
            maxGlobalPosition: "43",
            eventIds: ["evt_checkout_offer_submitted"],
          },
        ],
      })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      offer_id: "off_chk_1",
      status: "purchase-intent-submitted",
      commitPosition: "43",
      commitEventIds: ["evt_marketplace_offer_submitted", "evt_checkout_offer_submitted"],
      commitPositions: [
        {
          sourceContextName: "checkout",
          maxGlobalPosition: "43",
          eventIds: ["evt_checkout_offer_submitted"],
        },
        {
          sourceContextName: "marketplace",
          maxGlobalPosition: "42",
          eventIds: ["evt_marketplace_offer_submitted"],
        },
      ],
    });
    expect(mockSubmitPurchaseIntentThroughMarketplace).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ source_type: "offer-intent" }),
    );
    expect(services.recordOfferSubmitted).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chk_1", offerId: "off_chk_1" }),
      expect.any(Object),
    );
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("uses the guest payment return path when confirming guest checkout", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const services = createServices({
      getSession: vi.fn(async () => createSession({ buyer_account_id: "acc_guest" })),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/checkout/payments/:paymentId",
      null,
      undefined,
    );
  });

  it("lets guest checkout proceed with buyer-confirmed unverified address when verification is unavailable", async () => {
    const unverifiedAddress = {
      ...shippingAddress,
      verification: {
        status: "unverified" as const,
        source: "easypost:test",
        checkedAt: "2026-07-07T00:00:00.000Z",
        buyerDecision: "provider-unavailable" as const,
      },
    };
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
    const services = createServices({
      getSession: vi.fn(async () => createSession({ buyer_account_id: "acc_guest" })),
      verifyShippingAddress: vi.fn(async () => ({ status: "accepted", shippingAddress: unverifiedAddress }) as const),
      setShippingAddress: vi.fn(async ({ sessionId, shippingAddress }) => ({
        sessionId,
        session: createSession({ buyer_account_id: "acc_guest", shipping_address: shippingAddress }),
      })),
      assertReadyForOrderCreation: vi.fn(async ({ sessionId }) =>
        createSession({ session_id: sessionId, buyer_account_id: "acc_guest", shipping_address: unverifiedAddress }),
      ),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(services.setShippingAddress).toHaveBeenCalledWith(
      expect.objectContaining({ shippingAddress: unverifiedAddress }),
      expect.any(Object),
    );
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ shipping_address: unverifiedAddress }),
      expect.any(Object),
      expect.any(Object),
    );
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/checkout/payments/:paymentId",
      null,
      undefined,
    );
  });

  it("returns a sign-in-required code when limited listings cannot be confirmed as guest", async () => {
    mockCreateCheckoutOrdersThroughOrdering.mockRejectedValue(
      Object.assign(
        new Error("Sign in is required to confirm checkout for listings with daily or customer purchase limits."),
        {
          body: {
            error: {
              code: "account_sign_in_required",
              message: "Sign in is required to confirm checkout for listings with daily or customer purchase limits.",
            },
          },
        },
      ),
    );
    const services = createServices({
      getSession: vi.fn(async () => createSession({ buyer_account_id: "acc_guest" })),
    });
    const app = buildApp(services, createGuestBuyerActor());

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "account_sign_in_required",
        message: "Sign in is required to confirm checkout for listings with daily or customer purchase limits.",
      },
    });
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("passes on that the orders of a cart are too large for one checkout", async () => {
    const error = {
      code: "cart_too_large",
      message: "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.",
    };
    mockCreateCheckoutOrdersThroughOrdering.mockRejectedValue(
      Object.assign(new Error(error.message), { status: 400, body: { error } }),
    );

    const response = await buildApp(createServices()).request("/account/checkout-sessions/chk_1/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ shippingAddress, marketplaceCheckoutFeeQuoteFingerprint: "quote_1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error });
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("returns an existing checkout payment without re-running confirmation", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession({ order_ids: ["ord_1"], payment_id: "pay_1" })),
    });
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      payment_id: "pay_1",
      order_ids: ["ord_1"],
      status: "confirmed",
    });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
  });

  it("retries payment without mutating shipping or creating duplicate orders after orders exist", async () => {
    const orderedSession = createSession({
      order_ids: ["ord_1"],
      order_write_commit_positions: orderingWriteResult.commandReceipt.commitPositions,
      updated_at: new Date().toISOString(),
      payment_id: null,
      fulfillment_preview_revision: "fulfillment_preview_1",
    });
    const confirmedSession = createSession({
      order_ids: ["ord_1"],
      payment_id: "pay_existing",
      fulfillment_preview_revision: "fulfillment_preview_1",
    });
    const services = createServices({
      getSession: vi.fn(async () => orderedSession),
      setShippingAddress: vi.fn(),
      assertReadyForOrderCreation: vi.fn(),
      recordOrdersCreated: vi.fn(),
      recordPaymentStarted: vi.fn(async () => ({
        sessionId: "chk_1" as never,
        session: confirmedSession,
      })),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_existing"));
    const app = buildApp(services);

    const response = await app.fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          paymentMethodCategory: "card",
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      payment_id: "pay_existing",
      order_ids: ["ord_1"],
      status: "confirmed",
      session: expect.objectContaining({
        payment_id: "pay_existing",
        order_ids: ["ord_1"],
      }),
    });
    expect(services.setShippingAddress).not.toHaveBeenCalled();
    expect(services.assertReadyForOrderCreation).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(services.verifyShippingAddress).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledWith(
      expect.any(Request),
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      {
        commandReceipt: {
          commitEventIds: ["evt_order_created"],
          commitPositions: orderingWriteResult.commandReceipt.commitPositions,
        },
      },
    );
    expect(services.recordPaymentStarted).toHaveBeenCalledWith(
      {
        sessionId: "chk_1",
        accountId: "acc_buyer",
        paymentId: "pay_existing",
        paymentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
      expect.objectContaining({
        tenantId: "tnt_identity",
      }),
    );
  });

  it("does not make a later retry wait for orders Payments has had time to read", async () => {
    const services = createServices({
      getSession: vi.fn(async () =>
        createSession({
          order_ids: ["ord_1"],
          order_write_commit_positions: orderingWriteResult.commandReceipt.commitPositions,
          updated_at: new Date(Date.now() - 60_000).toISOString(),
          payment_id: null,
          fulfillment_preview_revision: "fulfillment_preview_1",
        }),
      ),
      recordPaymentStarted: vi.fn(async () => ({
        sessionId: "chk_1" as never,
        session: createSession({ order_ids: ["ord_1"], payment_id: "pay_existing" }),
      })),
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_existing"));

    const response = await buildApp(services).fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ marketplaceCheckoutFeeQuoteFingerprint: "quote_1", paymentMethodCategory: "card" }),
      }),
    );

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledOnce();
    expect(mockCreateCheckoutPaymentThroughPayments.mock.calls[0]?.[10]).toBeUndefined();
  });
});

const unionCleanupContext = {
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_buyer" as never },
};
const productMeasureSnapshot = {
  catalogItemId: "cat_1",
  productId: "cat_1::",
  selectedOptions: [],
  measureVersion: "pm_test_raw_v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.02,
  unitWeightOunces: 0.08,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, GlobalPosition>();

  return {
    loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (projectorName, checkpoint) => {
      checkpoints.set(projectorName, checkpoint);
    },
  };
}

const readyCartLine: CheckoutCartLineRow = {
  buyer_account_id: "acc_buyer",
  line_id: "cli_1",
  catalog_catalog_item_id: "cat_1",
  product_id: "cat_1::",
  item_language_code: "en",
  item_title: "Charizard",
  item_subtitle: null,
  item_image_url: null,
  item_image_srcset: null,
  item_image_loading_url: null,
  item_image_loading_alt: null,
  item_image_loading_srcset: null,
  selected_options: [],
  product_summary: null,
  quantity: 1,
  fulfillment_mode: "locked-listing",
  locked_listing_id: "lst_1",
  selected_listing_id: null,
  selected_listing_seller_account_id: null,
  selected_listing_seller_display_name: null,
  selected_listing_seller_slug: null,
  selected_listing_price_amount: null,
  selected_listing_price_currency_code: null,
  selected_listing_stream_version: null,
  selected_listing_snapshot_source: null,
  selected_listing_snapshot_captured_at: null,
  seller_preference_id: null,
  availability_state: "available",
  seller_options: [
    {
      listing_id: "lst_1",
      seller_account_id: "acc_seller",
      seller_slug: "seller",
      seller_display_name: "Card Vault",
      seller_average_rating: null,
      seller_review_count: 0,
      price_amount: "25.00",
      price_currency_code: "USD",
      listing_stream_version: 7,
      available_quantity: 1,
      product_summary: null,
      product_measure_snapshot: productMeasureSnapshot,
    },
  ],
  created_at: "2026-06-09T00:00:00.000Z",
  updated_at: "2026-06-09T00:00:00.000Z",
};

async function unionCleanupHarness() {
  const { eventStore } = createInMemoryEventStore();
  let projected: CheckoutSessionRow | null = null;
  const db = {
    query: vi.fn(async (sql: string) => ({
      rows: sql.includes("checkout_catalog_items")
        ? [
            {
              catalog_item_id: "cat_1",
              title: "Charizard",
              status: "active",
              product_schema: null,
              language_code: "en",
            },
          ]
        : sql.includes("checkout_session_pages") && projected
          ? [projected]
          : [],
    })),
  };
  const checkpointStore = createCheckpointStore();
  const anonymous = "anon_raw_cleanup_marker";
  const buyer = unionCleanupContext.audit.forAccountId;
  const events = (streamId: string) => eventStore.readStream({ streamId });
  const cartState = async (owner: string) =>
    (await events(`checkout.cart-${owner}`)).reduce(
      (state, event) => evolveCheckoutCart(state, { type: event.eventType, data: event.payload } as CheckoutCartEvent),
      initialCheckoutCartState,
    );
  const cart = createCheckoutCartRuntime({ eventStore, checkpointStore, db });
  let listingSequence = 0;
  const add = async (owner: string) =>
    cartAttemptDriver(cart).addLine(
      {
        accountId: owner as never,
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: `lst_${++listingSequence}`,
      },
      unionCleanupContext,
    );
  const first = await add(anonymous);
  const second = await add(anonymous);
  const copy = async (lineId: string, owner = String(buyer), quantity = 1) => {
    const line = (await cartState(anonymous)).lines.find((entry) => entry.lineId === lineId)!;
    await cart.commandHandler({
      streamId: `checkout.cart-${owner}`,
      context: unionCleanupContext,
      command: { ...line, type: "AddCartLine", buyerAccountId: owner as never, quantity },
    });
  };
  const listCartLines: CheckoutCartServices["listCartLines"] = async (accountId, presented) => {
    const lines = [...(await cartState(accountId)).lines, ...(presented ? (await cartState(presented)).lines : [])];
    return [
      ...new Map(
        lines.reverse().map((line) => [
          line.lineId,
          {
            ...readyCartLine,
            buyer_account_id: String(accountId),
            line_id: line.lineId,
            quantity: line.quantity,
            locked_listing_id: line.lockedListingId,
            seller_options: [
              { ...readyCartLine.seller_options[0]!, listing_id: line.lockedListingId!, available_quantity: 20 },
            ],
          },
        ]),
      ).values(),
    ];
  };
  // Checkout Session start and every active-session revalidation resolve lines
  // through `listAuthorizedCartLines`. Overriding only `listCartLines` would stop
  // intercepting the moment the runtime moved members, so the harness would run
  // the real member against the stub `db` above and silently resolve nothing.
  // The double substitutes line resolution only; source authority still comes
  // from the real Cart aggregate through the production guards.
  const listAuthorizedCartLines: CheckoutCartServices["listAuthorizedCartLines"] = async (params) =>
    listCartLines(params.accountId, params.presentedAnonymousCartId);
  const realCart = { ...cart, listCartLines, listAuthorizedCartLines };
  const runtime = () => createCheckoutSessionRuntime({ eventStore, checkpointStore, db, cart: realCart });
  const sessions = runtime();
  const readiness = createCartReadinessSnapshot(await listCartLines(buyer, anonymous), undefined, {
    accountId: buyer,
    presentedAnonymousCartId: anonymous,
  });
  const created = await sessions.createFromCart(
    {
      accountId: buyer,
      presentedAnonymousCartId: anonymous,
      readinessSnapshotId: readiness.snapshotId,
      readinessSourceRevision: readiness.sourceRevision,
    },
    unionCleanupContext,
  );
  const params = { sessionId: created.sessionId, accountId: buyer };
  await sessions.commandHandler({
    streamId: `checkout.session-${params.sessionId}`,
    context: unionCleanupContext,
    command: {
      type: "SetShippingAddress",
      shippingAddress: {
        name: "Buyer",
        line1: "100 Market Street",
        line2: null,
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      },
      selectedAt: new Date().toISOString(),
    },
  });
  const sessionEvents = () => events(`checkout.session-${params.sessionId}`);
  const state = async () =>
    (await sessionEvents()).reduce(
      (current, event) =>
        evolveCheckoutSession(current, { type: event.eventType, data: event.payload } as CheckoutSessionEvent),
      initialCheckoutSessionState,
    );
  return {
    eventStore,
    cart,
    realCart,
    runtime,
    params,
    setProjected: (row: CheckoutSessionRow | null) => {
      projected = row;
    },
    anonymous,
    buyer,
    add,
    copy,
    cartState,
    sessionEvents,
    state,
    ids: [first.lineId, second.lineId],
    record: {
      ...params,
      orderIds: ["ord_union"],
      orderedLines: whole(first.lineId, second.lineId),
      orderWriteCommitPositions: [
        { sourceContextName: "ordering", maxGlobalPosition: "800", eventIds: ["evt_ordering"] },
      ],
    },
  };
}

describe("HTTP union cleanup caller closure", () => {
  const requestFor = (sessionId: string, extra = {}) =>
    new Request(`http://checkout.test/account/checkout-sessions/${sessionId}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Anonymous-Cart-Id": "anon_foreign" },
      body: JSON.stringify({
        shippingAddress,
        marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
        paymentMethodCategory: "card",
        accountId: "acc_foreign",
        presentedAnonymousCartId: "anon_foreign",
        ...extra,
      }),
    });
  beforeEach(() => {
    mockCreateCheckoutInventoryReservations
      .mockReset()
      .mockResolvedValue({ reservations: [], ended: [], unavailableLines: [] });
    mockCreateCheckoutOrdersThroughOrdering.mockReset();
    mockPreviewCheckoutFulfillmentThroughOrdering.mockReset().mockResolvedValue(readyBuyNowSupplyPreview());
    mockCreateCheckoutPaymentThroughPayments.mockReset().mockResolvedValue({ payment_id: "pay_union" });
  });

  it.each([0, 1])("union cleanup caller closure zero/partial-copy %s through real HTTP confirm", async (copies) => {
    const h = await unionCleanupHarness();
    if (copies) await h.copy(h.ids[0]!);
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: h.record.orderIds,
      orderedLines: whole(...h.ids),
      writeResult: { commitPositions: h.record.orderWriteCommitPositions },
    });
    const response = await buildApp(h.runtime()).fetch(requestFor(h.params.sessionId));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.order_ids).toEqual(h.record.orderIds);
    expect(JSON.stringify(body)).not.toContain(h.anonymous);
    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
    expect((await h.cartState(h.buyer)).lines).toEqual([]);
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledTimes(1);
  });

  it.each(["created", "found after a lost answer"] as const)(
    "keeps the cart line its orders do not hold and names it to the buyer, orders %s",
    async (answer) => {
      const h = await unionCleanupHarness();
      const [ordered, leftOut] = h.ids;
      const orders = { orderIds: h.record.orderIds, orderedLines: whole(ordered) };
      // Checkout's own preview had both lines ready; Ordering could no longer order the second.
      mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue({
        ...readyBuyNowSupplyPreview(),
        readyLineKeys: h.ids,
      });
      if (answer === "created") mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue(orders);
      else {
        mockFindCheckoutOrdersThroughOrdering.mockResolvedValue(orders);
        await h.runtime().recordCheckoutReservations(
          {
            ...h.params,
            reservations: [
              {
                holdId: "hld_1",
                lineKey: ordered!,
                sellerAccountId: "acc_seller",
                inventoryItemId: "inv_1",
                quantity: 1,
                expiresAt: "2099-01-01T00:00:00Z",
                extensionCount: 0,
                status: "active",
              },
            ],
          },
          unionCleanupContext,
        );
      }

      for (let press = 0; press < 2; press += 1) {
        const response = await buildApp(h.runtime()).fetch(requestFor(h.params.sessionId));
        expect(response.status).toBe(200);
        expect((await h.cartState(h.anonymous)).lines.map((line) => line.lineId)).toEqual([leftOut]);
        await expect(h.runtime().getSession(h.params.sessionId, h.buyer)).resolves.toMatchObject({
          payment_id: "pay_union",
          cart_line_ids_left_out: [leftOut],
        });
      }
      expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledTimes(answer === "created" ? 1 : 0);
    },
  );

  it("leaves the cart alone when Ordering does not say which lines its orders hold", async () => {
    const h = await unionCleanupHarness();
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({ orderIds: h.record.orderIds });

    expect((await buildApp(h.runtime()).fetch(requestFor(h.params.sessionId))).status).toBe(200);

    expect((await h.cartState(h.anonymous)).lines.map((line) => line.lineId)).toEqual(h.ids);
    expect(await h.runtime().getSession(h.params.sessionId, h.buyer)).not.toHaveProperty("cart_line_ids_left_out");
  });

  it.each(["absent", "stale", "orders"] as const)(
    "union cleanup crash resume with %s projection across every partial-copy commit",
    async (projection) => {
      for (const boundary of ["orders", "remove-1", "remove-2", "complete", "complete-ack"]) {
        const h = await unionCleanupHarness();
        await h.copy(h.ids[0]!);
        const initialPage = await h.runtime().getSession(h.params.sessionId, h.buyer);
        mockCreateCheckoutOrdersThroughOrdering.mockClear().mockResolvedValue({
          orderIds: h.record.orderIds,
          orderedLines: whole(...h.ids),
          writeResult: { commitPositions: h.record.orderWriteCommitPositions },
        });
        mockCreateCheckoutInventoryReservations.mockClear();
        const original = h.eventStore.appendToStream.bind(h.eventStore);
        const originalBatch = h.eventStore.appendToStreams!.bind(h.eventStore);
        let removals = 0;
        // Session events append one stream at a time; a cart removal commits with
        // its attempt record in one atomic batch, so each batch is one boundary.
        const crashAt = async <T>(inputs: readonly AppendToStreamInput[], append: () => Promise<T>) => {
          const types = inputs.flatMap((input) => input.events.map((event) => event.eventType));
          const at = types.includes("checkout.session.orders-created")
            ? "orders"
            : types.includes("checkout.cart.line-removed")
              ? `remove-${++removals}`
              : types.includes("checkout.session.cart-cleanup-completed")
                ? "complete"
                : "other";
          if (at === boundary || (boundary === "complete-ack" && at === "complete")) {
            if (boundary !== "complete") await append();
            throw new CheckoutDomainError(`stream ${h.anonymous} unavailable`);
          }
          return append();
        };
        const faults = [
          vi
            .spyOn(h.eventStore, "appendToStream")
            .mockImplementation((input) => crashAt([input], () => original(input))),
          vi
            .spyOn(h.eventStore, "appendToStreams")
            .mockImplementation((inputs) => crashAt(inputs, () => originalBatch(inputs))),
        ];
        const failed = await buildApp(h.runtime()).fetch(requestFor(h.params.sessionId));
        const failedBody = await failed.json();
        expect(failed.status, boundary).toBe(400);
        expect(failedBody.error.message).toBe("Cart cleanup could not finish. Retry checkout.");
        expect(JSON.stringify(failedBody)).not.toContain(h.anonymous);
        expect(failedBody.commitPositions).toContainEqual(h.record.orderWriteCommitPositions[0]);
        for (const fault of faults) fault.mockRestore();
        h.setProjected(
          projection === "absent"
            ? null
            : projection === "stale"
              ? initialPage
              : await h.runtime().getSession(h.params.sessionId, h.buyer),
        );
        const resumed = await buildApp(h.runtime()).fetch(requestFor(h.params.sessionId));
        expect(resumed.status, boundary).toBe(200);
        expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledTimes(1);
        expect(mockCreateCheckoutInventoryReservations).toHaveBeenCalledTimes(1);
        expect((await h.cartState(h.anonymous)).lines).toEqual([]);
        expect((await h.cartState(h.buyer)).lines).toEqual([]);
        expect(
          (await h.sessionEvents()).filter((event) => event.eventType === "checkout.session.orders-created"),
        ).toHaveLength(1);
        expect(
          (await h.sessionEvents()).filter((event) => event.eventType === "checkout.session.cart-cleanup-completed"),
        ).toHaveLength(1);
        const before = await h.sessionEvents();
        expect((await buildApp(h.runtime()).fetch(requestFor(h.params.sessionId))).status).toBe(200);
        expect(await h.sessionEvents()).toEqual(before);
      }
    },
  );

  it("union cleanup authority and redaction resumes before payment return and rejects missing/wrong actor", async () => {
    const h = await unionCleanupHarness();
    const telemetry = { recordCheckoutEvent: vi.fn<CheckoutObservabilityTelemetry["recordCheckoutEvent"]>() };
    await h.runtime().commandHandler({
      streamId: `checkout.session-${h.params.sessionId}`,
      context: unionCleanupContext,
      command: {
        type: "RecordOrdersCreated",
        orderIds: ["ord_union" as never],
        orderedLines: whole(...h.ids),
        recordedAt: "2026-09-01T00:00:00Z",
      },
    });
    await h.runtime().recordPaymentStarted({ ...h.params, paymentId: "pay_union" }, unionCleanupContext);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fault = vi.spyOn(h.realCart, "executeCartAttempt").mockRejectedValue(new Error(`store ${h.anonymous}`));
      const denied = await buildApp(h.runtime(), createBuyerActor({ accountId: "acc_foreign" as never })).fetch(
        requestFor(h.params.sessionId),
      );
      expect(denied.status).toBe(404);
      const missing = await buildApp(h.runtime(), null).fetch(requestFor(h.params.sessionId));
      expect(missing.status).toBe(401);
      expect(fault).not.toHaveBeenCalled();
      const response = await buildApp(h.runtime(), createBuyerActor(), telemetry).fetch(requestFor(h.params.sessionId));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(h.anonymous);
      expect((await h.state()).orderCartCleanup?.status).toBe("pending");
      fault.mockRestore();
      expect(
        (await buildApp(h.runtime(), createBuyerActor(), telemetry).fetch(requestFor(h.params.sessionId))).status,
      ).toBe(200);
      expect((await h.cartState(h.anonymous)).lines).toEqual([]);
      expect(JSON.stringify([log.mock.calls, warn.mock.calls, telemetry.recordCheckoutEvent.mock.calls])).not.toContain(
        h.anonymous,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("union cleanup caller closure rechecks committed orders before reservation preparation", async () => {
    const h = await unionCleanupHarness();
    const services = h.runtime();
    const ready = services.assertReadyForOrderCreation;
    vi.spyOn(services, "assertReadyForOrderCreation").mockImplementation(async (params) => {
      await services.commandHandler({
        streamId: `checkout.session-${params.sessionId}`,
        context: unionCleanupContext,
        command: {
          type: "RecordOrdersCreated",
          orderIds: ["ord_concurrent" as never],
          orderedLines: whole(...h.ids),
          recordedAt: "2026-09-01T00:00:00Z",
        },
      });
      return ready(params);
    });
    const response = await buildApp(services).fetch(requestFor(h.params.sessionId));
    expect(response.status).toBe(200);
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutInventoryReservations).not.toHaveBeenCalled();
    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
  });
});

describe("direct-header post-claim source authority through the real HTTP path", () => {
  const SOURCE = "anon_raw_marker";
  const OWNER = "acc_synthetic_owner";
  const OTHER = "acc_synthetic_other";

  const sourceLine: CheckoutCartLineRow = { ...readyCartLine, buyer_account_id: SOURCE, line_id: "cli_source" };
  const otherLine: CheckoutCartLineRow = {
    ...readyCartLine,
    buyer_account_id: OTHER,
    line_id: "cli_other_account",
    locked_listing_id: "lst_other",
    seller_options: [{ ...readyCartLine.seller_options[0]!, listing_id: "lst_other" }],
  };

  /**
   * Real Cart runtime, real Checkout Session runtime, real HTTP route.
   *
   * The line double keeps returning the claimed source's line whenever the key
   * is passed down, so a route that forwarded an unauthorized key would visibly
   * put a foreign line into the session.
   */
  function harness() {
    const cartMemory = createInMemoryEventStore();
    const checkpointStore: ProjectionCheckpointStore = {
      loadCheckpoint: async () => ZERO_GLOBAL_POSITION,
      saveCheckpoint: async () => {},
    };
    const cartRuntime = createCheckoutCartRuntime({
      eventStore: cartMemory.eventStore,
      checkpointStore,
      db: { query: vi.fn(async () => ({ rows: [] })) },
    });
    const resolveLines = (accountId: string, presented?: string | null) => [
      ...(accountId === OTHER ? [otherLine] : []),
      ...(presented === SOURCE ? [sourceLine] : []),
    ];
    const cart = {
      ...cartRuntime,
      listAuthorizedCartLines: vi.fn<CheckoutCartServices["listAuthorizedCartLines"]>(async (params) =>
        resolveLines(params.accountId, params.presentedAnonymousCartId),
      ),
      listCartLines: vi.fn<CheckoutCartServices["listCartLines"]>(async (accountId, presented) =>
        resolveLines(String(accountId), presented),
      ),
    } satisfies CheckoutCartServices;
    const sessionMemory = createInMemoryEventStore();
    const sessions = createCheckoutSessionRuntime({
      eventStore: sessionMemory.eventStore,
      checkpointStore,
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });

    return {
      cart,
      cartMemory,
      cartRuntime,
      sessionMemory,
      resolveLines,
      app: buildApp(sessions, createBuyerActor({ accountId: OTHER })),
      claimSourceFor: (accountId: string) =>
        cartRuntime.commandHandler({
          streamId: `checkout.cart-${SOURCE}`,
          context: {
            tenantId: "tnt_synthetic" as never,
            audit: { performedByUserId: "usr_synthetic" as never, forAccountId: accountId as never },
          },
          command: { type: "ClaimCart", sourceOwnerKey: SOURCE, accountId: accountId as never },
        }),
    };
  }

  const startRequest = (readiness: ReturnType<typeof createCartReadinessSnapshot>, headers: Record<string, string>) =>
    new Request("http://checkout.test/account/checkout-sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        source: {
          type: "cart",
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
        },
      }),
    });

  it("reveals no claimed line and appends no event when another Account presents the key directly", async () => {
    const test = harness();
    await test.claimSourceFor(OWNER);
    const accountOnlyReadiness = createCartReadinessSnapshot(test.resolveLines(OTHER));

    const response = await test.app.fetch(
      startRequest(accountOnlyReadiness, { "x-checkout-anonymous-cart-id": SOURCE }),
    );
    const responseText = await response.text();
    const started = test.sessionMemory.allEvents.find((event) => event.eventType === "checkout.session.started");

    expect(response.status).toBe(201);
    expect(responseText).not.toContain(SOURCE);
    expect(responseText).not.toContain("cli_source");
    // The route forwarded the key exactly as before; Cart authority is what
    // removed it, so the session was sourced from the acting Account alone.
    expect(test.cart.listAuthorizedCartLines).toHaveBeenCalledWith({ accountId: OTHER });
    expect(test.cart.listAuthorizedCartLines).not.toHaveBeenCalledWith({
      accountId: OTHER,
      presentedAnonymousCartId: SOURCE,
    });
    expect((started?.payload as { lines: readonly { cartLineId: string }[] }).lines.map((l) => l.cartLineId)).toEqual([
      "cli_other_account",
    ]);
    expect(started?.payload).toMatchObject({ presentedAnonymousCartId: null });
    // No Cart event was appended to the claimed source stream by this request.
    expect((test.cartMemory.streams.get(`checkout.cart-${SOURCE}`) ?? []).map((event) => event.eventType)).toEqual([
      "checkout.cart.claimed-by-account",
    ]);
  });

  it("still sources the presented key for the claimant Account through the same route", async () => {
    const test = harness();
    await test.claimSourceFor(OTHER);
    const unionReadiness = createCartReadinessSnapshot(test.resolveLines(OTHER, SOURCE), undefined, {
      accountId: OTHER,
      presentedAnonymousCartId: SOURCE,
    });

    const response = await test.app.fetch(startRequest(unionReadiness, { "x-checkout-anonymous-cart-id": SOURCE }));
    const started = test.sessionMemory.allEvents.find((event) => event.eventType === "checkout.session.started");

    expect(response.status).toBe(201);
    expect(test.cart.listAuthorizedCartLines).toHaveBeenCalledWith({
      accountId: OTHER,
      presentedAnonymousCartId: SOURCE,
    });
    expect(
      (started?.payload as { lines: readonly { cartLineId: string }[] }).lines.map((l) => l.cartLineId).sort(),
    ).toEqual(["cli_other_account", "cli_source"]);
    // Even on the accepted path the key never reaches the client payload.
    expect(await response.text()).not.toContain(SOURCE);
  });

  it("keeps an unclaimed presented key acceptable, so the refusal is not a blanket header rejection", async () => {
    const test = harness();
    const unionReadiness = createCartReadinessSnapshot(test.resolveLines(OTHER, SOURCE), undefined, {
      accountId: OTHER,
      presentedAnonymousCartId: SOURCE,
    });

    const response = await test.app.fetch(startRequest(unionReadiness, { "x-checkout-anonymous-cart-id": SOURCE }));

    expect(response.status).toBe(201);
    expect(test.cart.listAuthorizedCartLines).toHaveBeenCalledWith({
      accountId: OTHER,
      presentedAnonymousCartId: SOURCE,
    });
  });
});

describe("post-claim source authority from readiness through the started Session", () => {
  const SOURCE = "anon_raw_marker";
  const OWNER = "acc_synthetic_owner";
  const OTHER = "acc_synthetic_other";

  const sourceLine: CheckoutCartLineRow = { ...readyCartLine, buyer_account_id: SOURCE, line_id: "cli_source" };
  const otherLine: CheckoutCartLineRow = {
    ...readyCartLine,
    buyer_account_id: OTHER,
    line_id: "cli_other_account",
    locked_listing_id: "lst_other",
    seller_options: [{ ...readyCartLine.seller_options[0]!, listing_id: "lst_other" }],
  };

  /**
   * Real Cart runtime behind the real Cart and Checkout Session HTTP routes, so
   * the key a caller presents is decided by production code at both requests.
   */
  function composedHarness() {
    const cartMemory = createInMemoryEventStore();
    const sessionMemory = createInMemoryEventStore();
    const checkpointStore: ProjectionCheckpointStore = {
      loadCheckpoint: async () => ZERO_GLOBAL_POSITION,
      saveCheckpoint: async () => {},
    };
    // The real union statement, answered from the owner keys the resolver
    // actually asked for: the claimed source's line stays visible to any read
    // set that still contains it, so an unauthorized key would surface as a
    // foreign session line rather than as nothing at all.
    const cartDb = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("WHERE claim.account_id = $1")) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("WITH requested_owners")) {
          const requested = [values[0], values[1], ...(Array.isArray(values[3]) ? values[3] : [])].filter(
            (value): value is string => typeof value === "string",
          );
          const rows = [
            ...(requested.includes(OTHER) ? [otherLine] : []),
            ...(requested.includes(SOURCE) ? [sourceLine] : []),
          ];
          return { rows, rowCount: rows.length };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      }),
    };
    const cartRuntime = createCheckoutCartRuntime({
      eventStore: cartMemory.eventStore,
      checkpointStore,
      db: cartDb,
    });
    const cart = {
      ...cartRuntime,
      createReadinessSnapshot: vi.fn<CheckoutCartServices["createReadinessSnapshot"]>(
        cartRuntime.createReadinessSnapshot,
      ),
      resolveCartSourceAuthority: vi.fn<CheckoutCartServices["resolveCartSourceAuthority"]>(
        cartRuntime.resolveCartSourceAuthority,
      ),
    } satisfies CheckoutCartServices;
    const sessions = createCheckoutSessionRuntime({
      eventStore: sessionMemory.eventStore,
      checkpointStore,
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });
    const app = createTestApp<CheckoutApiEnv>({
      actor: createBuyerActor({ accountId: OTHER }),
      routes: (application) => {
        application.route("/account", createAccountCartRoutes(cart));
        application.route("/account", createAccountCheckoutSessionRoutes(sessions));
      },
    });
    return {
      app,
      cart,
      cartMemory,
      sessionMemory,
      claimSourceFor: (accountId: string) =>
        cartRuntime.commandHandler({
          streamId: `checkout.cart-${SOURCE}`,
          context: {
            tenantId: "tnt_synthetic" as never,
            audit: { performedByUserId: "usr_synthetic" as never, forAccountId: accountId as never },
          },
          command: { type: "ClaimCart", sourceOwnerKey: SOURCE, accountId: accountId as never },
        }),
    };
  }

  async function startThroughDirectHeader(harness: ReturnType<typeof composedHarness>) {
    const readinessResponse = await harness.app.fetch(
      new Request("http://localhost/account/cart/readiness", {
        method: "POST",
        headers: { "content-type": "application/json", "x-checkout-anonymous-cart-id": SOURCE },
        body: "{}",
      }),
    );
    const readiness = (await readinessResponse.json()) as { readiness: { snapshotId: string; sourceRevision: string } };

    return harness.app.fetch(
      new Request("http://localhost/account/checkout-sessions", {
        method: "POST",
        headers: { "content-type": "application/json", "x-checkout-anonymous-cart-id": SOURCE },
        body: JSON.stringify({
          source: {
            type: "cart",
            readinessSnapshotId: readiness.readiness.snapshotId,
            readinessSourceRevision: readiness.readiness.sourceRevision,
            readinessDecisions: null,
          },
        }),
      }),
    );
  }

  function startedSourcing(memory: ReturnType<typeof createInMemoryEventStore>) {
    const started = memory.allEvents.find((event) => event.eventType === "checkout.session.started")?.payload as
      | { lines: readonly { cartLineId: string }[]; presentedAnonymousCartId: string | null }
      | undefined;
    return {
      lines: [...(started?.lines ?? [])].map((line) => line.cartLineId).sort(),
      presentedAnonymousCartId: started?.presentedAnonymousCartId,
    };
  }

  it("refuses a claimed key at readiness and at start, and no answer or event carries it", async () => {
    const composed = composedHarness();
    await composed.claimSourceFor(OWNER);

    const response = await startThroughDirectHeader(composed);

    expect(response.status).toBe(201);
    // Arrival: the real Cart runtime received the presented key at both requests
    // and decided it against the claimed stream's own aggregate.
    expect(composed.cart.createReadinessSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: OTHER, presentedAnonymousCartId: SOURCE }),
    );
    expect(composed.cart.resolveCartSourceAuthority).toHaveBeenCalledWith({
      actingOwnerKey: OTHER,
      presentedAnonymousCartId: SOURCE,
    });
    // Outcome: refused, so the Session holds only the acting Account's line.
    expect(startedSourcing(composed.sessionMemory)).toEqual({
      lines: ["cli_other_account"],
      presentedAnonymousCartId: null,
    });
    // No foreign Cart event, and no Checkout Session event bound to the claimed source.
    expect((composed.cartMemory.streams.get(`checkout.cart-${SOURCE}`) ?? []).map((event) => event.eventType)).toEqual([
      "checkout.cart.claimed-by-account",
    ]);
    expect(JSON.stringify(composed.sessionMemory.allEvents)).not.toContain(SOURCE);
    // The key never reaches the response.
    const answer = await response.text();
    expect(answer).not.toContain(SOURCE);
    expect(answer).not.toContain("cli_source");
  });
});

describe("confirmation bound-hash conflict", () => {
  const confirmBody = {
    shippingAddress,
    marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
    paymentMethodCategory: "card",
  };

  function confirm(services: CheckoutSessionServices, body: Record<string, unknown>) {
    return buildApp(services).fetch(
      new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  beforeEach(() => {
    mockCreateCheckoutInventoryReservations.mockResolvedValue({ reservations: [], ended: [], unavailableLines: [] });
    mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingApiWriteResult,
    });
    mockCreateCheckoutPaymentThroughPayments.mockResolvedValue(createPaymentResult("pay_1"));
  });

  /** Runs the first confirm through the real route and returns the hashes it bound, as the Session stream keeps them. */
  async function boundByFirstConfirm() {
    const services = createServices();
    expect((await confirm(services, confirmBody)).status).toBe(200);
    const orderHash = vi.mocked(services.recordOrdersCreated).mock.calls[0]?.[0].orderHash ?? null;
    const paymentHash = vi.mocked(services.recordPaymentStarted).mock.calls[0]?.[0].paymentHash ?? null;
    expect(orderHash).toMatch(/^[0-9a-f]{64}$/);
    expect(paymentHash).toMatch(/^[0-9a-f]{64}$/);
    for (const mock of [
      mockCreateCheckoutInventoryReservations,
      mockCreateCheckoutOrdersThroughOrdering,
      mockCreateCheckoutPaymentThroughPayments,
    ]) {
      mock.mockClear();
    }
    return { orderHash, paymentHash };
  }

  function expectZeroOwnerCalls(services: CheckoutSessionServices) {
    expect(services.resumeOrderCartCleanup).not.toHaveBeenCalled();
    expect(services.verifyShippingAddress).not.toHaveBeenCalled();
    expect(services.setShippingAddress).not.toHaveBeenCalled();
    expect(services.assertReadyForOrderCreation).not.toHaveBeenCalled();
    expect(services.recordCheckoutReservations).not.toHaveBeenCalled();
    expect(services.recordOrdersCreated).not.toHaveBeenCalled();
    expect(services.recordPaymentStarted).not.toHaveBeenCalled();
    expect(services.recordOfferSubmitted).not.toHaveBeenCalled();
    expect(mockCreateCheckoutInventoryReservations).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(mockSubmitPurchaseIntentThroughMarketplace).not.toHaveBeenCalled();
  }

  it("confirmation bound-hash conflict: a changed shipping address after orders is 409 with the Session and zero owner calls", async () => {
    const bound = await boundByFirstConfirm();
    const ordered = createSession({ order_ids: ["ord_1"] });
    const services = createServices({
      getSession: vi.fn(async () => ordered),
      getConfirmationBinding: vi.fn(async () => ({ orderHash: bound.orderHash, paymentHash: null })),
    });

    const response = await confirm(services, {
      ...confirmBody,
      shippingAddress: { ...shippingAddress, line1: "200 Changed Street" },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: { code: "checkout_confirmation_changed", message: expect.any(String) },
      session: ordered,
    });
    expect(services.getConfirmationBinding).toHaveBeenCalledWith("chk_1", "acc_buyer");
    expectZeroOwnerCalls(services);
  });

  it("confirmation bound-hash conflict: a changed balance credit after payment start is 409 with the Session and zero owner calls", async () => {
    const bound = await boundByFirstConfirm();
    const paid = createSession({ order_ids: ["ord_1"], payment_id: "pay_1" });
    const services = createServices({
      getSession: vi.fn(async () => paid),
      getConfirmationBinding: vi.fn(async () => bound),
    });

    const response = await confirm(services, { ...confirmBody, requestedBalanceCreditAmount: "5.00" });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "checkout_confirmation_changed" },
      session: paid,
    });
    expectZeroOwnerCalls(services);
  });

  it("confirmation bound-hash conflict: an exact replay returns the first result and starts at most the one payment", async () => {
    const bound = await boundByFirstConfirm();
    const ordersOnly = createServices({
      getSession: vi.fn(async () => createSession({ order_ids: ["ord_1"] })),
      getConfirmationBinding: vi.fn(async () => ({ orderHash: bound.orderHash, paymentHash: null })),
    });

    const afterOrders = await confirm(ordersOnly, confirmBody);

    expect(afterOrders.status).toBe(200);
    await expect(afterOrders.json()).resolves.toMatchObject({ payment_id: "pay_1", order_ids: ["ord_1"] });
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
    expect(ordersOnly.recordOrdersCreated).not.toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
    expect(ordersOnly.recordPaymentStarted).toHaveBeenCalledWith(
      expect.objectContaining({ paymentHash: bound.paymentHash }),
      expect.any(Object),
    );

    mockCreateCheckoutPaymentThroughPayments.mockClear();
    const paid = createServices({
      getSession: vi.fn(async () => createSession({ order_ids: ["ord_1"], payment_id: "pay_1" })),
      getConfirmationBinding: vi.fn(async () => bound),
    });

    const afterPayment = await confirm(paid, confirmBody);

    expect(afterPayment.status).toBe(200);
    await expect(afterPayment.json()).resolves.toEqual({
      payment_id: "pay_1",
      order_ids: ["ord_1"],
      status: "confirmed",
    });
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(paid.recordPaymentStarted).not.toHaveBeenCalled();
  });

  /**
   * chase-sets/chase-sets#10785: the first confirm bound its orders to a preview revision, then its own address
   * write cleared it. The orders keep that revision, which the page posts back to resume their payment.
   */
  async function ordersBoundToRevision(acknowledgedMaterialChanges = false) {
    mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue({
      ...readyBuyNowSupplyPreview(),
      revision: "rev_1",
    });
    const first = createServices();
    expect(
      (await confirm(first, { ...confirmBody, fulfillmentPreviewRevision: "rev_1", acknowledgedMaterialChanges }))
        .status,
    ).toBe(200);
    const recorded = vi.mocked(first.recordOrdersCreated).mock.calls[0]?.[0];
    for (const mock of [
      mockCreateCheckoutInventoryReservations,
      mockCreateCheckoutOrdersThroughOrdering,
      mockCreateCheckoutPaymentThroughPayments,
    ]) {
      mock.mockClear();
    }
    return {
      orderHash: recorded?.orderHash ?? null,
      keptRevision: recorded?.fulfillmentPreviewRevision ?? null,
      keptAcknowledgement: recorded?.acknowledgedMaterialChanges ?? null,
    };
  }

  it.each([false, true])(
    "confirmation bound-hash conflict: a repeat confirm after orders resumes their payment with the revision and acknowledgement %s they kept",
    async (acknowledged) => {
      const { orderHash, keptRevision, keptAcknowledgement } = await ordersBoundToRevision(acknowledged);
      expect(keptRevision).toBe("rev_1");
      expect(keptAcknowledgement).toBe(acknowledged);
      const services = createServices({
        getSession: vi.fn(async () =>
          createSession({
            order_ids: ["ord_1"],
            fulfillment_preview_revision: keptRevision,
            order_acknowledged_material_changes: keptAcknowledgement,
          }),
        ),
        getConfirmationBinding: vi.fn(async () => ({ orderHash, paymentHash: null })),
      });

      const response = await confirm(services, {
        ...confirmBody,
        fulfillmentPreviewRevision: keptRevision,
        acknowledgedMaterialChanges: keptAcknowledgement,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ payment_id: "pay_1", order_ids: ["ord_1"] });
      expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
      expect(services.recordOrdersCreated).not.toHaveBeenCalled();
      expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
    },
  );

  it("confirmation bound-hash conflict: a Session whose orders kept no revision is refused as before", async () => {
    const { orderHash } = await ordersBoundToRevision();
    const ordered = createSession({ order_ids: ["ord_1"], fulfillment_preview_revision: null });
    const services = createServices({
      getSession: vi.fn(async () => ordered),
      getConfirmationBinding: vi.fn(async () => ({ orderHash, paymentHash: null })),
    });

    // The page has no revision to post for it, as before the orders kept one.
    const response = await confirm(services, confirmBody);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "checkout_confirmation_changed" } });
    expectZeroOwnerCalls(services);
  });

  it.each([
    ["revision", { fulfillmentPreviewRevision: "rev_2" }],
    ["acknowledgement", { fulfillmentPreviewRevision: "rev_1", acknowledgedMaterialChanges: true }],
    [
      "shipping address",
      { fulfillmentPreviewRevision: "rev_1", shippingAddress: { ...shippingAddress, line1: "200 Changed Street" } },
    ],
  ])(
    "confirmation bound-hash conflict: a changed %s after orders that kept their revision is still refused",
    async (_part, change) => {
      const { orderHash, keptRevision } = await ordersBoundToRevision();
      const ordered = createSession({ order_ids: ["ord_1"], fulfillment_preview_revision: keptRevision });
      const services = createServices({
        getSession: vi.fn(async () => ordered),
        getConfirmationBinding: vi.fn(async () => ({ orderHash, paymentHash: null })),
      });

      const response = await confirm(services, { ...confirmBody, ...change });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error: { code: "checkout_confirmation_changed", message: expect.any(String) },
        session: ordered,
      });
      expectZeroOwnerCalls(services);
    },
  );

  it("confirmation bound-hash conflict: a part no recorded side effect binds still proceeds", async () => {
    const bound = await boundByFirstConfirm();
    const services = createServices({
      getSession: vi.fn(async () => createSession({ order_ids: ["ord_1"] })),
      getConfirmationBinding: vi.fn(async () => ({ orderHash: bound.orderHash, paymentHash: null })),
    });

    const response = await confirm(services, { ...confirmBody, requestedBalanceCreditAmount: "5.00" });

    expect(response.status).toBe(200);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
    expect(mockCreateCheckoutPaymentThroughPayments.mock.calls[0]?.[3]).toBe("5.00");
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
  });

  it("confirmation bound-hash conflict: a pre-deploy Session with no recorded hashes keeps its shipped result", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession({ order_ids: ["ord_1"], payment_id: "pay_1" })),
      getConfirmationBinding: vi.fn(async () => ({ orderHash: null, paymentHash: null })),
    });

    const response = await confirm(services, {
      ...confirmBody,
      shippingAddress: { ...shippingAddress, line1: "200 Changed Street" },
      requestedBalanceCreditAmount: "5.00",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ payment_id: "pay_1", order_ids: ["ord_1"], status: "confirmed" });
    expect(mockCreateCheckoutPaymentThroughPayments).not.toHaveBeenCalled();
    expect(mockCreateCheckoutOrdersThroughOrdering).not.toHaveBeenCalled();
  });
});

describe("cancel checkout", () => {
  const sessionId = "chk_held";
  const ownerContext = {
    tenantId: "tnt_identity" as never,
    audit: { performedByUserId: "usr_1" as never, forAccountId: "acc_buyer" as never },
  };
  const heldReservations = [
    {
      holdId: "hld_a",
      lineKey: "cli_a",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_a",
      quantity: 2,
      expiresAt: "2099-01-01T00:15:00.000Z",
      extensionCount: 0,
      status: "active",
    },
    {
      holdId: "hld_b",
      lineKey: "cli_b",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_b",
      quantity: 1,
      expiresAt: "2099-01-01T00:15:00.000Z",
      extensionCount: 0,
      status: "active",
    },
  ] as const;

  /**
   * Inventory as the release endpoint sees it: on-hand stock per item and the
   * checkout holds against it. Available quantity is on-hand less active holds,
   * so a released hold is measured as returned stock, not just a status flag.
   */
  function inventoryDouble() {
    const onHand = new Map([
      ["inv_a", 3],
      ["inv_b", 1],
    ]);
    const holds = new Map<string, { inventoryItemId: string; quantity: number; status: string }>(
      heldReservations.map((reservation) => [reservation.holdId, { ...reservation }]),
    );
    const releaseCalls: string[] = [];
    const available = () =>
      Object.fromEntries(
        [...onHand].map(([itemId, quantity]) => [
          itemId,
          quantity -
            [...holds.values()]
              .filter((hold) => hold.inventoryItemId === itemId && hold.status === "active")
              .reduce((sum, hold) => sum + hold.quantity, 0),
        ]),
      );
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const holdId = /checkout-reservations\/([^/]+)\/release/.exec(String(input))?.[1] ?? "";
      const hold = holds.get(holdId);
      if (!hold) {
        return new Response(JSON.stringify({ error: { code: "checkout_reservation_not_found" } }), { status: 404 });
      }
      releaseCalls.push(holdId);
      hold.status = "released";
      return new Response(JSON.stringify({ holdId, ...hold }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    return { available, fetch, releaseCalls };
  }

  async function sessionHarness(extraEvents: readonly Readonly<{ type: string; data: unknown }>[] = []) {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const startedAt = "2099-01-01T00:00:00.000Z";
    const events = [
      {
        type: "checkout.session.started",
        data: {
          sessionId,
          buyerAccountId: "acc_buyer",
          sourceType: "buy-now",
          optimizationGoal: "lowest-total",
          fulfillmentPreviewRevision: null,
          fulfillmentPreviewSnapshot: null,
          cartReadinessSnapshot: null,
          presentedAnonymousCartId: null,
          splitGroupHandoff: null,
          shippingOption: "standard",
          lines: [],
          handoffExpiresAt: null,
          createdAt: startedAt,
        },
      },
      {
        type: "checkout.session.reservations-recorded",
        data: { sessionId, reservations: heldReservations, recordedAt: startedAt },
      },
      ...extraEvents,
    ];
    await eventStore.appendToStream({
      streamId: `checkout.session-${sessionId}`,
      expectedVersion: "no_stream",
      context: ownerContext,
      events: events.map((event) => ({ eventType: event.type, payload: event.data as never })),
    });
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: {} as never,
    });
    const cancelledEvents = () => readAllEvents().filter((event) => event.eventType === "checkout.session.cancelled");
    return { services, cancelledEvents };
  }

  function cancelRequest() {
    return new Request(`http://checkout.test/account/checkout-sessions/${sessionId}/cancel`, { method: "POST" });
  }

  beforeEach(async () => {
    const actual = await vi.importActual<typeof import("../../../support/request-support/checkout-confirmation")>(
      "../../../support/request-support/checkout-confirmation",
    );
    mockReleaseCheckoutInventoryReservations.mockImplementation(actual.releaseCheckoutInventoryReservations);
  });

  afterEach(() => {
    mockReleaseCheckoutInventoryReservations.mockReset();
    vi.unstubAllGlobals();
  });

  it("lets the owner release every reservations-only hold once and answers a repeat as already cancelled", async () => {
    const inventory = inventoryDouble();
    vi.stubGlobal("fetch", inventory.fetch);
    const { services, cancelledEvents } = await sessionHarness();
    const app = buildApp(services);

    expect(inventory.available()).toEqual({ inv_a: 1, inv_b: 0 });

    const first = await app.fetch(cancelRequest());
    expect(first.status).toBe(200);
    await expect(first.json()).resolves.toMatchObject({
      session_id: sessionId,
      status: "cancelled",
      released_reservation_ids: ["hld_a", "hld_b"],
    });
    expect(inventory.available()).toEqual({ inv_a: 3, inv_b: 1 });
    expect(inventory.releaseCalls).toEqual(["hld_a", "hld_b"]);
    expect(cancelledEvents()).toHaveLength(1);
    expect(cancelledEvents()[0]?.payload).toMatchObject({ releasedReservationIds: ["hld_a", "hld_b"] });

    const repeat = await app.fetch(cancelRequest());
    expect(repeat.status).toBe(200);
    await expect(repeat.json()).resolves.toMatchObject({
      session_id: sessionId,
      status: "already-cancelled",
      released_reservation_ids: [],
    });
    expect(inventory.releaseCalls).toEqual(["hld_a", "hld_b"]);
    expect(inventory.available()).toEqual({ inv_a: 3, inv_b: 1 });
    expect(cancelledEvents()).toHaveLength(1);
  });

  it("refuses another account's session without touching its holds", async () => {
    const inventory = inventoryDouble();
    vi.stubGlobal("fetch", inventory.fetch);
    const { services, cancelledEvents } = await sessionHarness();
    const app = buildApp(services, createBuyerActor({ accountId: "acc_other" as never, userId: "usr_other" as never }));

    const response = await app.fetch(cancelRequest());

    expect(response.status).toBe(404);
    expect(inventory.releaseCalls).toEqual([]);
    expect(inventory.available()).toEqual({ inv_a: 1, inv_b: 0 });
    expect(cancelledEvents()).toHaveLength(0);
  });

  const ordersCreated = {
    type: "checkout.session.orders-created",
    data: { sessionId, orderIds: ["ord_1"], recordedAt: "2099-01-01T00:01:00.000Z" },
  };
  const paymentStarted = {
    type: "checkout.session.payment-started",
    data: { sessionId, paymentId: "pay_1", recordedAt: "2099-01-01T00:02:00.000Z" },
  };

  it.each([
    ["orders exist", [ordersCreated]],
    ["payment started", [ordersCreated, paymentStarted]],
  ])("refuses cancel checkout once %s and leaves the holds to Ordering and Payments", async (_label, extra) => {
    const inventory = inventoryDouble();
    vi.stubGlobal("fetch", inventory.fetch);
    const { services, cancelledEvents } = await sessionHarness(extra);
    const app = buildApp(services);

    const response = await app.fetch(cancelRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "checkout_session_not_cancellable" } });
    expect(inventory.releaseCalls).toEqual([]);
    expect(cancelledEvents()).toHaveLength(0);
  });

  it("records no cancellation when a hold release fails, so a retry still releases", async () => {
    const inventory = inventoryDouble();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: { code: "conflict" } }), { status: 409 })),
    );
    const { services, cancelledEvents } = await sessionHarness();
    const app = buildApp(services);

    const failed = await app.fetch(cancelRequest());
    expect(failed.status).toBe(400);
    expect(cancelledEvents()).toHaveLength(0);

    vi.stubGlobal("fetch", inventory.fetch);
    const retried = await app.fetch(cancelRequest());
    expect(retried.status).toBe(200);
    expect(inventory.available()).toEqual({ inv_a: 3, inv_b: 1 });
    expect(cancelledEvents()).toHaveLength(1);
  });
});

// #10798: Pay now sends the address the page preselects, and Ordering recomputes the preview for it,
// so a session's first preview must already be computed for that address.
describe("a session's first preview is computed for the buyer's saved address", () => {
  const savedAddress = {
    shippingAddressId: "adr_home" as never,
    name: "Demo Collector",
    company: null,
    line1: "42 Binder Lane",
    line2: null,
    city: "Evanston",
    state: "IL",
    postalCode: "60201",
    country: "US",
    phone: null,
    email: "collector@chasesets.test",
  };

  beforeEach(() => {
    mockPreviewBuyNowCheckoutSupplyThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
    mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
  });

  function start(services: CheckoutSessionServices, source: Record<string, unknown>) {
    return buildApp(services).fetch(
      new Request("http://checkout.test/account/checkout-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entryAttemptKey: ENTRY_ATTEMPT_KEY, source }),
      }),
    );
  }

  const buyNow = {
    type: "buy-now",
    listingId: "lst_1",
    catalogItemId: "cat_1",
    productId: "cat_1::form:raw",
    itemTitle: "Charizard",
    itemSubtitle: null,
    selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
    productSummary: "Raw",
    quantity: 1,
  };

  it("previews a buy now for the buyer's saved address", async () => {
    const services = createServices({ firstPreviewShippingAddress: vi.fn(async () => savedAddress) });

    expect((await start(services, buyNow)).status).toBe(201);

    expect(services.firstPreviewShippingAddress).toHaveBeenCalledWith("acc_buyer");
    expect(mockPreviewBuyNowCheckoutSupplyThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ shippingAddress: savedAddress }),
    );
  });

  it("previews a buy now without a destination when the buyer has no saved address", async () => {
    const services = createServices();

    expect((await start(services, buyNow)).status).toBe(201);

    expect(mockPreviewBuyNowCheckoutSupplyThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ shippingAddress: null }),
    );
  });

  it("records a cart session's first preview for the buyer's saved address when the session has none", async () => {
    const services = createServices({
      getSession: vi.fn(async () => createSession({ session_id: "chk_cart", shipping_address: null })),
      firstPreviewShippingAddress: vi.fn(async () => savedAddress),
    });

    expect(
      (await start(services, { type: "cart", readinessSnapshotId: "cr_1", readinessSourceRevision: "rev_1" })).status,
    ).toBe(201);

    expect(mockPreviewCheckoutFulfillmentThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ session_id: "chk_cart" }),
      expect.objectContaining({ shippingAddress: savedAddress }),
    );
    expect(services.recordFulfillmentPreview).toHaveBeenCalled();
  });

  it("refuses a cart whose first preview is too large to keep, and starts one whose preview only failed", async () => {
    const cart = { type: "cart", readinessSnapshotId: "cr_1", readinessSourceRevision: "rev_1" };
    const words = "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.";
    const failing = (error: Error) =>
      createServices({
        getSession: vi.fn(async () => createSession({ session_id: "chk_cart", shipping_address: null })),
        recordFulfillmentPreview: vi.fn(async () => {
          throw error;
        }),
      });

    const refused = await start(failing(new CheckoutDomainError(words, "cart_too_large")), cart);
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toEqual({ error: { code: "cart_too_large", message: words } });

    expect((await start(failing(new Error("The preview could not be saved.")), cart)).status).toBe(201);
  });

  it("keeps a cart session's own address for its first preview", async () => {
    const own = { ...savedAddress, shippingAddressId: "adr_session" as never, line1: "7 Session Street" };
    const services = createServices({
      getSession: vi.fn(async () => createSession({ session_id: "chk_cart", shipping_address: own })),
      firstPreviewShippingAddress: vi.fn(async () => savedAddress),
    });

    expect(
      (await start(services, { type: "cart", readinessSnapshotId: "cr_1", readinessSourceRevision: "rev_1" })).status,
    ).toBe(201);

    expect(services.firstPreviewShippingAddress).not.toHaveBeenCalled();
    expect(mockPreviewCheckoutFulfillmentThroughOrdering).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ session_id: "chk_cart" }),
      expect.objectContaining({ shippingAddress: own }),
    );
  });
});

describe("guest contact confirm guard", () => {
  const confirmBody = JSON.stringify({
    paymentMethodCategory: "card",
    shippingAddress,
    marketplaceCheckoutFeeQuoteFingerprint: "marketplace-checkout-fee-v1|card|6.81|0.00|6.81|0.52|7.33|7.33",
  });

  const choices = {
    shippingOption: "expedited",
    authenticityCheckOptIn: { selected: true, quoteFingerprint: "authenticity_quote_1" },
  };

  function confirmRequest(body: string = confirmBody) {
    return new Request("http://checkout.test/account/checkout-sessions/chk_1/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
  }

  function confirmRequestWithChoices() {
    return confirmRequest(JSON.stringify({ ...JSON.parse(confirmBody), ...choices }));
  }

  function guestServices() {
    mockCreateCheckoutInventoryReservations.mockResolvedValue({ reservations: [], ended: [], unavailableLines: [] });
    mockPreviewBuyNowCheckoutSupplyThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
    mockPreviewCheckoutFulfillmentThroughOrdering.mockResolvedValue(readyBuyNowSupplyPreview());
    mockCreateCheckoutOrdersThroughOrdering.mockResolvedValue({
      orderIds: ["ord_1"],
      orderedLines: whole("cli_1"),
      writeResult: orderingWriteResult,
    });
    return createServices({
      getSession: vi.fn(async () => createSession({ buyer_account_id: "acc_guest" })),
      recordOrdersCreated: vi.fn(async ({ sessionId }) => ({
        sessionId,
        session: createSession({ buyer_account_id: "acc_guest", order_ids: ["ord_1"] }),
      })),
    });
  }

  function expectNoCheckoutEffect(services: CheckoutSessionServices) {
    expect(services.getSession).toHaveBeenCalledTimes(0);
    expect(services.resumeOrderCartCleanup).toHaveBeenCalledTimes(0);
    expect(services.setShippingAddress).toHaveBeenCalledTimes(0);
    expect(services.recordCheckoutReservations).toHaveBeenCalledTimes(0);
    expect(services.recordOrdersCreated).toHaveBeenCalledTimes(0);
    expect(services.recordPaymentStarted).toHaveBeenCalledTimes(0);
    expect(mockCreateCheckoutInventoryReservations).toHaveBeenCalledTimes(0);
    expect(mockCreateCheckoutOrdersThroughOrdering).toHaveBeenCalledTimes(0);
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(0);
  }

  useMockReset(
    mockCreateCheckoutInventoryReservations,
    mockCreateCheckoutOrdersThroughOrdering,
    mockCreateCheckoutPaymentThroughPayments,
    mockPreviewBuyNowCheckoutSupplyThroughOrdering,
    mockPreviewCheckoutFulfillmentThroughOrdering,
  );

  it("refuses guest confirm with unbound contact before every side effect", async () => {
    mockReadGuestContactAuthority.mockResolvedValue({ state: "unbound" });
    const services = guestServices();

    const response = await buildApp(services, createGuestBuyerActor()).fetch(confirmRequest());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "guest_contact_required",
        message: "Add your name and email for this checkout before you pay. Nothing was reserved or ordered.",
      },
    });
    expect(mockReadGuestContactAuthority).toHaveBeenCalledTimes(1);
    expectNoCheckoutEffect(services);
  });

  it.each([["rate-limited"], ["unreadable"]] as const)(
    "refuses guest confirm when the contact authority is indeterminate (%s)",
    async (reason) => {
      mockReadGuestContactAuthority.mockResolvedValue({ state: "indeterminate", reason });
      const services = guestServices();

      const response = await buildApp(services, createGuestBuyerActor()).fetch(confirmRequest());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "guest_contact_required" } });
      expectNoCheckoutEffect(services);
    },
  );

  it.each([[null], [{}], [{ contactEmail: "guest@example.com" }], [{ contactName: "Guest Buyer" }]])(
    "refuses guest confirm on an Auth 200 without both contact fields before every side effect (%o)",
    async (ownContact) => {
      const actual = await vi.importActual<typeof import("../../../support/request-support/checkout-confirmation")>(
        "../../../support/request-support/checkout-confirmation",
      );
      mockReadGuestContactAuthority.mockImplementation(async () =>
        actual.guestContactAuthorityFromOwnContact(ownContact),
      );
      const services = guestServices();

      const response = await buildApp(services, createGuestBuyerActor()).fetch(confirmRequestWithChoices());

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "guest_contact_required" } });
      expectNoCheckoutEffect(services);
      expect(services.selectShippingOption).toHaveBeenCalledTimes(0);
      expect(services.selectAuthenticityCheckOptIn).toHaveBeenCalledTimes(0);
    },
  );

  it.each([
    ["unbound", { state: "unbound" }],
    ["rate-limited", { state: "indeterminate", reason: "rate-limited" }],
    ["unreadable", { state: "indeterminate", reason: "unreadable" }],
  ] as const)("writes none of the choices sent with a refused %s guest confirm", async (_name, authority) => {
    mockReadGuestContactAuthority.mockResolvedValue(authority);
    const services = guestServices();

    const response = await buildApp(services, createGuestBuyerActor()).fetch(confirmRequestWithChoices());

    expect(response.status).toBe(409);
    expectNoCheckoutEffect(services);
    expect(services.selectShippingOption).toHaveBeenCalledTimes(0);
    expect(services.selectAuthenticityCheckOptIn).toHaveBeenCalledTimes(0);
  });

  it("writes the choices sent with a bound guest confirm past the guard, then reaches payment", async () => {
    const services = guestServices();
    const guestSession = () => ({ sessionId: "chk_1", session: createSession({ buyer_account_id: "acc_guest" }) });
    vi.mocked(services.selectShippingOption).mockImplementation(async () => guestSession());
    vi.mocked(services.selectAuthenticityCheckOptIn).mockImplementation(async () => guestSession());

    const response = await buildApp(services, createGuestBuyerActor()).fetch(confirmRequestWithChoices());

    expect(response.status).not.toBe(409);
    expect(services.selectShippingOption).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "chk_1", accountId: "acc_guest", shippingOption: "expedited" }),
      expect.anything(),
    );
    expect(services.selectAuthenticityCheckOptIn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "chk_1", selected: true, quoteFingerprint: "authenticity_quote_1" }),
      expect.anything(),
    );
    expect(mockReadGuestContactAuthority.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(services.selectShippingOption).mock.invocationCallOrder[0]!,
    );
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
  });

  it("leaves the authenticity choice out of an offer-intent confirm", async () => {
    const services = guestServices();
    const offerSession = () => ({
      sessionId: "chk_1",
      session: createSession({ buyer_account_id: "acc_guest", source_type: "offer-intent" }),
    });
    vi.mocked(services.getSession).mockImplementation(async () => offerSession().session);
    vi.mocked(services.selectShippingOption).mockImplementation(async () => offerSession());

    await buildApp(services, createGuestBuyerActor()).fetch(confirmRequestWithChoices());

    expect(services.selectShippingOption).toHaveBeenCalledTimes(1);
    expect(services.selectAuthenticityCheckOptIn).toHaveBeenCalledTimes(0);
  });

  it("bound guest confirm still reaches payment", async () => {
    const services = guestServices();

    const response = await buildApp(services, createGuestBuyerActor()).fetch(confirmRequest());

    expect(response.status).not.toBe(409);
    expect(services.getSession).toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
  });

  it("signed-in confirm is not contact-guarded", async () => {
    mockReadGuestContactAuthority.mockResolvedValue({ state: "unbound" });
    const services = guestServices();

    const response = await buildApp(services, createBuyerActor()).fetch(confirmRequest());

    expect(response.status).not.toBe(409);
    expect(mockReadGuestContactAuthority).toHaveBeenCalledTimes(0);
    expect(services.getSession).toHaveBeenCalled();
  });

  it("mutant: a guard that admits guests reaches the effects the unbound case counts as zero", async () => {
    mockRequiresBoundGuestContact.mockReturnValue(false);
    mockReadGuestContactAuthority.mockResolvedValue({ state: "unbound" });
    const services = guestServices();

    await buildApp(services, createGuestBuyerActor()).fetch(confirmRequest());

    expect(services.getSession).toHaveBeenCalled();
    expect(mockCreateCheckoutPaymentThroughPayments).toHaveBeenCalledTimes(1);
  });

  it("mutant: a guard widened to every actor refuses a signed-in confirm", async () => {
    mockRequiresBoundGuestContact.mockReturnValue(true);
    mockReadGuestContactAuthority.mockResolvedValue({ state: "unbound" });
    const services = guestServices();

    const response = await buildApp(services, createBuyerActor()).fetch(confirmRequest());

    expect(response.status).toBe(409);
    expect(services.getSession).toHaveBeenCalledTimes(0);
  });
});

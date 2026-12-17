import {
  createAccountUserTestActor,
  createTestApp,
  type TestActorOverrides,
} from "@chase-sets/bounded-context-runtime/test-support";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { CheckoutApiEnv } from "../../../api";
import { createCheckoutApiClient } from "../../../client";
import type {
  CheckoutObservabilityTelemetry,
  CheckoutObservabilityTelemetryEvent,
} from "../../sessions/api/checkout-observability-telemetry";
import { CheckoutDomainError } from "../../../support/runtime-support/common";
import { createAccountCartRoutes, createGuestCartRoutes } from "./route";
import type { CheckoutCartLineRow } from "../read-model/queries";
import { createCheckoutCartRuntime, type CheckoutCartServices } from "./runtime";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CheckoutCartLineOutcome } from "../../command-attempts/api/contracts";
import { CheckoutCommandAttemptRefusal } from "../../command-attempts/api/cart-attempt";
import {
  cartReadinessDecisionsFromSnapshot,
  createCartReadinessRead,
  createCartReadinessSnapshot,
  validateCartReadinessSnapshot,
} from "../domain/readiness";
import type { CheckoutSessionServices } from "../../sessions/api/runtime";

function buildApp(
  options: Readonly<{
    actor: CheckoutApiEnv["Variables"]["actor"];
    services: CheckoutCartServices;
    checkoutObservabilityTelemetry?: CheckoutObservabilityTelemetry;
    firstPreviewShippingAddress?: CheckoutSessionServices["firstPreviewShippingAddress"];
  }>,
) {
  return createTestApp<CheckoutApiEnv>({
    actor: options.actor,
    routes: (app) => {
      app.route(
        "/account",
        createAccountCartRoutes(
          options.services,
          options.checkoutObservabilityTelemetry,
          options.firstPreviewShippingAddress,
        ),
      );
      app.route("/guest", createGuestCartRoutes(options.services, options.checkoutObservabilityTelemetry));
    },
  });
}

let testAttemptSequence = 0;

/** One distinct attempt id per test request body, as a deliberate submission would mint. */
function nextTestAttemptId() {
  testAttemptSequence += 1;
  return `route-test-attempt-${String(testAttemptSequence).padStart(6, "0")}`;
}

/**
 * Per-command doubles for the route surface. The route reaches Cart only
 * through `executeCartAttempt`; this adapter turns one attempt into the
 * per-command calls below and folds their answers into a committed vector, so
 * each test can assert which owner and command the route asked for.
 */
function createRouteCartCommands() {
  return {
    addLine: vi.fn(
      async (_params: Readonly<Record<string, unknown> & { accountId: string }>, _context: EventStoreContext) => ({
        lineId: "cli_1",
        version: 1,
        status: "added" as "added" | "merged",
      }),
    ),
    addLines: vi.fn(
      async (
        _params: Readonly<{ accountId: string; lines: readonly Record<string, unknown>[] }>,
        _context: EventStoreContext,
      ) => ({
        lines: [
          {
            index: 0,
            lineId: "cli_1" as string | null,
            status: "added" as "added" | "merged" | "failed",
            message: null as string | null,
          },
          {
            index: 1,
            lineId: "cli_2" as string | null,
            status: "merged" as "added" | "merged" | "failed",
            message: null as string | null,
          },
        ],
      }),
    ),
    setLineQuantity: vi.fn(
      async (
        _params: Readonly<{ accountId: string; lineId: string; quantity: number }>,
        _context: EventStoreContext,
      ) => ({
        lineId: "cli_1",
        version: 2,
      }),
    ),
    setLineFulfillment: vi.fn(
      async (
        _params: Readonly<Record<string, unknown> & { accountId: string; lineId: string }>,
        _context: EventStoreContext,
      ) => ({
        lineId: "cli_1",
        version: 4,
      }),
    ),
    removeLine: vi.fn(
      async (_params: Readonly<{ accountId: string; lineId: string }>, _context: EventStoreContext) => ({
        lineId: "cli_1",
        version: 3,
      }),
    ),
  };
}

function createServices() {
  const commands = createRouteCartCommands();
  const executeCartAttempt = vi.fn<CheckoutCartServices["executeCartAttempt"]>(async (request, context) => {
    const vector: CheckoutCartLineOutcome[] = [];
    if (request.kind === "cart.add-lines") {
      const added = await commands.addLines(
        { accountId: request.ownerKey, lines: request.commands.map(({ type: _type, ...line }) => line) },
        context,
      );
      for (const line of added.lines.slice(0, request.commands.length)) {
        vector.push({
          index: line.index,
          command: "add",
          outcome: line.status === "failed" ? "error" : "succeeded",
          lineId: line.lineId,
          status: line.status === "failed" ? null : line.status,
          version: 1,
          message: line.message,
        });
      }
    } else {
      for (const [index, command] of request.commands.entries()) {
        try {
          const { type, ...fields } = command;
          const answer =
            type === "add"
              ? await commands.addLine({ accountId: request.ownerKey, ...fields }, context)
              : type === "quantity"
                ? await commands.setLineQuantity(
                    { accountId: request.ownerKey, ...(fields as { lineId: string; quantity: number }) },
                    context,
                  )
                : type === "fulfillment"
                  ? await commands.setLineFulfillment(
                      { accountId: request.ownerKey, ...(fields as { lineId: string }) },
                      context,
                    )
                  : await commands.removeLine(
                      { accountId: request.ownerKey, ...(fields as { lineId: string }) },
                      context,
                    );
          vector.push({
            index,
            command: type,
            outcome: "succeeded",
            lineId: answer.lineId,
            status:
              type === "add"
                ? (answer as unknown as { status: "added" | "merged" }).status
                : type === "quantity"
                  ? "quantity-updated"
                  : type === "fulfillment"
                    ? "fulfillment-updated"
                    : "removed",
            version: answer.version,
            message: null,
          });
        } catch (error) {
          if (error instanceof CheckoutDomainError && error.message === "Cart is owned by a different account.") {
            throw error;
          }
          vector.push({
            index,
            command: command.type,
            outcome: "error",
            lineId: null,
            status: null,
            version: 0,
            message: error instanceof Error ? error.message : "refused",
          });
        }
      }
    }
    return {
      replayed: false,
      result: {
        schemaVersion: 1,
        kind: request.kind,
        fingerprint: "0".repeat(64),
        actorBinding: { kind: request.ownerKey.startsWith("anon_") ? "anonymous" : "account", digest: "0".repeat(64) },
        target: request.target,
        requestHash: request.requestHash,
        ownerStatus: "committed",
        vector,
      },
    };
  });
  const services = {
    commandHandler: vi.fn() as never,
    executeCartAttempt,
    lookupCartAttempt: vi.fn<CheckoutCartServices["lookupCartAttempt"]>(),
    claimCart: vi.fn(async () => ({ version: 1 })),
    listCartLines: vi.fn(async () => []),
    resolveCartSourceAuthority: vi.fn<CheckoutCartServices["resolveCartSourceAuthority"]>(async () => ({
      status: "accepted",
      acceptedVia: "possession",
    })),
    listAuthorizedCartLines: vi.fn<CheckoutCartServices["listAuthorizedCartLines"]>(async () => []),
    listClaimedOwnerKeys: vi.fn(async () => []),
    mergeCartIntoAccount: vi.fn<CheckoutCartServices["mergeCartIntoAccount"]>(async () => ({ mergedLineCount: 0 })),
    createReadinessSnapshot: vi.fn<CheckoutCartServices["createReadinessSnapshot"]>(async () => ({
      schemaVersion: "checkout.cart-readiness.v1",
      source: "cart",
      sourceRevision: "cr_source",
      snapshotId: "cr_ready",
      status: "ready",
      lineCount: 1,
      includedLineIds: ["cli_1"],
      unresolvedLineIds: [],
      lineOutcomes: [{ lineId: "cli_1", outcome: "checkout", reason: "ready" }],
      optimization: {
        available: false,
        decision: "none",
        proposedLineId: null,
        proposedListingId: null,
        currentListingId: null,
        savingsAmount: null,
        currency: "USD",
      },
      fulfillmentGroups: [],
      customerSafeFacts: ["Ready for checkout."],
      linePresentations: [],
    })),
    readCart: vi.fn<CheckoutCartServices["readCart"]>(async () => ({
      lines: [],
      readiness: createCartReadinessRead([]),
    })),
    projectors: [],
  } satisfies CheckoutCartServices;
  return Object.assign(services, commands);
}

function accountCartActor(overrides: TestActorOverrides = {}): NonNullable<CheckoutApiEnv["Variables"]["actor"]> {
  return createAccountUserTestActor({
    sessionId: "ses_1",
    userId: "usr_1",
    accountId: "acc_buyer",
    membershipId: "mbr_1",
    permissions: ["orders.view", "orders.manage"],
    ...overrides,
  }) as NonNullable<CheckoutApiEnv["Variables"]["actor"]>;
}

function guestCheckoutActor(): NonNullable<CheckoutApiEnv["Variables"]["actor"]> {
  return createAccountUserTestActor({
    sessionId: "guest:tok_1",
    userId: "usr_guest_checkout",
    accountId: "acc_guest",
    membershipId: "guest:tok_1",
    roleKey: "guest-buyer",
    permissions: ["guest-checkout.manage"],
  }) as NonNullable<CheckoutApiEnv["Variables"]["actor"]>;
}

function cartLine(index: number) {
  return {
    line_id: `cli_${index}`,
    catalog_catalog_item_id: `cat_${index}`,
    product_id: `cat_${index}::form=raw`,
    quantity: 1,
    fulfillment_mode: "optimize",
    locked_listing_id: null,
    seller_preference_id: null,
  };
}

/**
 * A complete internal Cart line row, typed against the real read-model shape.
 *
 * Route reads project rows onto the public contract, so a hand-shrunk stub
 * would exercise a row the projection can never produce. Deriving from the real
 * type keeps these tests honest about what the boundary actually receives.
 */
function internalCartLineRow(overrides: Partial<CheckoutCartLineRow> = {}): CheckoutCartLineRow {
  return {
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
        product_measure_snapshot: { measureVersion: "pm_1" },
      },
    ],
    created_at: "2026-09-05T00:00:00.000Z",
    updated_at: "2026-09-05T00:00:00.000Z",
    ...overrides,
  };
}

function collectCheckoutObservabilityEvents() {
  const events: CheckoutObservabilityTelemetryEvent[] = [];
  const telemetry: CheckoutObservabilityTelemetry = {
    recordCheckoutEvent: vi.fn((event) => {
      events.push(event);
    }),
  };

  return { events, telemetry };
}

describe("cart delivered quotes", () => {
  const previewCheckoutFulfillment = vi.fn();
  const previewCheckoutStatus = vi.fn();
  const forwarded = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/api/marketplace/account/purchases/checkout/preview") {
      return Response.json(await previewCheckoutFulfillment(JSON.parse(String(init?.body))));
    }
    if (url.pathname === "/api/marketplace/account/checkout/preview-status") {
      return Response.json(await previewCheckoutStatus(Object.fromEntries(url.searchParams)));
    }
    throw new Error("Unexpected cart preview request");
  });
  const address = {
    name: "Buyer",
    line1: "123 Test St",
    line2: null,
    city: "Portland",
    state: "OR",
    postalCode: "97201",
    country: "US",
  };
  const original = internalCartLineRow();
  const withCandidate = internalCartLineRow({
    seller_options: [
      ...original.seller_options,
      {
        ...original.seller_options[0]!,
        listing_id: "lst_lower",
        seller_account_id: "acc_other",
        price_amount: "21.00",
      },
    ],
  });
  const saved = vi.fn<CheckoutSessionServices["firstPreviewShippingAddress"]>();
  const url = "http://checkout.test/account/cart/delivered-quote";

  function setup(lines = [withCandidate], actor: CheckoutApiEnv["Variables"]["actor"] = accountCartActor()) {
    const services = createServices();
    const readiness = createCartReadinessRead(lines);
    services.readCart.mockResolvedValue({ lines, readiness });
    const { events, telemetry } = collectCheckoutObservabilityEvents();
    const app = buildApp({
      services,
      actor,
      firstPreviewShippingAddress: saved,
      checkoutObservabilityTelemetry: telemetry,
    });
    return {
      events,
      app,
      services,
      readiness,
      read: () => app.fetch(new Request(url, { headers: { "x-checkout-anonymous-cart-id": "anon_cart_1" } })),
    };
  }

  function preview(listingId = "lst_1", shipping = "2.00", total = "28.00") {
    const alternative = listingId === "lst_lower";
    const sellerAccountId = alternative ? "acc_other" : "acc_seller";
    const itemSubtotalAmount = alternative ? "21.00" : "25.00";
    const amounts = { itemSubtotalAmount, salesTaxAmount: "1.00", totalAmount: total };
    return {
      readyLineKeys: ["cli_1"],
      unavailableLineKeys: [],
      unavailableLines: [],
      materialChangeReasons: [],
      totals: { ...amounts, shippingAmount: shipping },
      sellerGroups: [
        {
          ...amounts,
          sellerAccountId,
          shippingChargeAmount: shipping,
          deliveryEstimate: { earliestDate: "2026-12-21", latestDate: "2026-12-23" },
          lines: [
            {
              lineKey: "cli_1",
              listingId,
              sellerAccountId,
              inventoryItemId: "inv_private",
              productId: "cat_1::",
              catalogItemId: "cat_1",
              quantity: 1,
              priceState: "locked",
              materialChangeReasons: [],
              estimatedUnitPriceAmount: itemSubtotalAmount,
              estimatedLineTotalAmount: itemSubtotalAmount,
            },
          ],
        },
      ],
    };
  }

  function fee(amount: string, feeAmount: string, gross: string) {
    return {
      amount,
      can_start_payment: true,
      currency_code: "usd",
      order_ids: [],
      payment_method_quotes: [],
      unavailable_reasons: [],
      unavailable_reason_details: [],
      wallet_credit: { requested_amount: "0.00", applied_amount: "0.00", external_amount: amount },
      marketplace_checkout_fee: {
        payment_method_category: "card",
        external_basis_amount: amount,
        marketplace_checkout_fee_amount: feeAmount,
        marketplace_checkout_fee_reduction_amount: "0.00",
        policy_version: "policy-v1",
        quoted_at: "2026-12-15T00:00:00Z",
        total_amount: gross,
        processor_amount: "0.99",
        quote_fingerprint: "private-fingerprint",
      },
    };
  }

  beforeEach(() => {
    saved.mockReset().mockResolvedValue(address);
    previewCheckoutFulfillment.mockReset();
    previewCheckoutStatus.mockReset();
    forwarded.mockClear();
    vi.stubGlobal("fetch", forwarded);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("quotes both checkout locks at the buyer's saved destination and compares gross totals, not item or processor amounts", async () => {
    previewCheckoutFulfillment
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(preview("lst_lower", "4.00", "26.00"));
    previewCheckoutStatus
      .mockResolvedValueOnce(fee("28.00", "1.00", "29.00"))
      .mockResolvedValueOnce(fee("26.00", "0.94", "26.94"));
    const { services, readiness, read } = setup();
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await response.json();
    expect(services.readCart).toHaveBeenCalledWith({ accountId: "acc_buyer", presentedAnonymousCartId: "anon_cart_1" });
    expect(saved).toHaveBeenCalledExactlyOnceWith("acc_buyer");
    for (const [index, listingId] of ["lst_1", "lst_lower"].entries()) {
      expect(previewCheckoutFulfillment).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          sourceType: "cart-checkout",
          shippingOption: "standard",
          shippingAddress: address,
          optimizationGoal: "lowest-total",
          lines: [
            expect.objectContaining({
              cartLineId: "cli_1",
              listingId,
              lockedListingId: listingId,
              fulfillmentMode: "locked-listing",
              quantity: 1,
            }),
          ],
        }),
      );
    }
    expect(previewCheckoutStatus.mock.calls.map(([params]) => params)).toEqual(
      ["28.00", "26.00"].map((amount) => ({
        amount,
        currencyCode: "usd",
        paymentMethodCategory: "card",
        requestedBalanceCreditAmount: "0.00",
      })),
    );
    expect(body).toMatchObject({
      readiness: {
        savings: { currency: "USD", amount: "2.06" },
        declined: { optimization: { available: true, savingsAmount: "2.06" } },
        accepted: { snapshotId: readiness.accepted!.snapshotId },
      },
      deliveredQuote: {
        sourceRevision: readiness.declined.sourceRevision,
        destination: "first-saved",
        comparison: "lower",
        savings: { state: "estimated", amount: "2.06" },
        current: {
          snapshotId: readiness.declined.snapshotId,
          items: { state: "exact", amount: "25.00" },
          shipping: { state: "exact", amount: "2.00" },
          tax: { state: "estimated", amount: "1.00" },
          fees: { state: "estimated", amount: "1.00" },
          deliveredTotal: { state: "estimated", amount: "29.00" },
          sellers: [
            {
              groupId: readiness.declined.fulfillmentGroups[0]!.groupId,
              deliveryEstimate: { latestDate: "2026-12-23" },
              deliveredTotal: { amount: "29.00" },
            },
          ],
        },
        alternative: {
          snapshotId: readiness.accepted!.snapshotId,
          shipping: { amount: "4.00" },
          deliveredTotal: { amount: "26.94" },
        },
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/123 Test St|inv_private|private-fingerprint/);
    expect(services.executeCartAttempt).not.toHaveBeenCalled();
  });

  it.each([
    ["6.00", "28.00", "29.00"],
    ["8.00", "30.00", "31.00"],
  ])(
    "suppresses a cheaper listing with %s shipping when delivered cost is equal or greater",
    async (shipping, total, gross) => {
      previewCheckoutFulfillment
        .mockResolvedValueOnce(preview())
        .mockResolvedValueOnce(preview("lst_lower", shipping, total));
      previewCheckoutStatus
        .mockResolvedValueOnce(fee("28.00", "1.00", "29.00"))
        .mockResolvedValueOnce(fee(total, "1.00", gross));
      const body = await (await setup().read()).json();
      expect(body).toMatchObject({
        readiness: {
          savings: null,
          accepted: null,
          declined: { optimization: { available: false, savingsAmount: null } },
        },
        deliveredQuote: { comparison: "not-lower", alternative: null, savings: { state: "unavailable", amount: null } },
      });
    },
  );

  it("splits only one estimated fee across sellers and keeps the rounding remainder", async () => {
    const other = internalCartLineRow({
      line_id: "cli_2",
      locked_listing_id: "lst_lower",
      seller_options: [withCandidate.seller_options[1]!],
    });
    const group = preview("lst_lower", "4.00", "26.00").sellerGroups[0]!;
    // Ordering assigns line keys by product after sorting drafts by seller.
    const current = preview().sellerGroups[0]!;
    current.lines[0]!.lineKey = "cli_2";
    previewCheckoutFulfillment.mockResolvedValueOnce({
      ...preview(),
      readyLineKeys: ["cli_1", "cli_2"],
      sellerGroups: [current, group],
      totals: { itemSubtotalAmount: "46.00", shippingAmount: "6.00", salesTaxAmount: "2.00", totalAmount: "54.00" },
    });
    previewCheckoutStatus.mockResolvedValueOnce(fee("54.00", "1.01", "55.01"));
    const body = await (await setup([original, other]).read()).json();
    expect(previewCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({
      deliveredQuote: {
        comparison: "no-candidate",
        current: {
          deliveredTotal: { amount: "55.01" },
          sellers: [
            { fees: { amount: "0.52", state: "estimated" }, deliveredTotal: { amount: "28.52" } },
            { fees: { amount: "0.49", state: "estimated" }, deliveredTotal: { amount: "26.49" } },
          ],
        },
      },
    });
  });

  it("combines a seller's two shipping origins, their full delivery window and a single fee", async () => {
    const other = internalCartLineRow({
      line_id: "cli_2",
      locked_listing_id: "lst_lower",
      seller_options: [{ ...withCandidate.seller_options[1]!, seller_account_id: "acc_seller" }],
    });
    const second = preview("lst_lower", "4.00", "26.00").sellerGroups[0]!;
    second.sellerAccountId = second.lines[0]!.sellerAccountId = "acc_seller";
    second.lines[0]!.lineKey = "cli_2";
    second.deliveryEstimate = { earliestDate: "2026-12-24", latestDate: "2026-12-28" };
    previewCheckoutFulfillment.mockResolvedValueOnce({
      ...preview(),
      readyLineKeys: ["cli_1", "cli_2"],
      sellerGroups: [second, ...preview().sellerGroups],
      totals: { itemSubtotalAmount: "46.00", shippingAmount: "6.00", salesTaxAmount: "2.00", totalAmount: "54.00" },
    });
    previewCheckoutStatus.mockResolvedValueOnce(fee("54.00", "1.01", "55.01"));
    const { read, readiness } = setup([original, other]);
    const body = await (await read()).json();
    expect(previewCheckoutStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: "54.00" }));
    expect(body.deliveredQuote.current.sellers).toEqual([
      {
        groupId: readiness.loaded.fulfillmentGroups[0]!.groupId,
        items: { state: "exact", amount: "46.00" },
        shipping: { state: "exact", amount: "6.00" },
        tax: { state: "estimated", amount: "2.00" },
        fees: { state: "estimated", amount: "1.01" },
        deliveredTotal: { state: "estimated", amount: "55.01" },
        deliveryEstimate: { earliestDate: "2026-12-21", latestDate: "2026-12-28" },
      },
    ]);
  });

  it("replays a non-saving cart without a hidden decline or optimization telemetry", async () => {
    previewCheckoutFulfillment
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(preview("lst_lower", "8.00", "30.00"));
    previewCheckoutStatus
      .mockResolvedValueOnce(fee("28.00", "1.00", "29.00"))
      .mockResolvedValueOnce(fee("30.00", "1.00", "31.00"));
    const { app, services, read, events } = setup();
    services.createReadinessSnapshot.mockImplementation(async ({ decisions }) =>
      createCartReadinessSnapshot([withCandidate], decisions),
    );
    const { readiness, deliveredQuote } = await (await read()).json();
    const current = readiness.declined;
    expect(current).toEqual(readiness.loaded);
    expect(current.optimization).toEqual({
      available: false,
      decision: "none",
      proposedLineId: null,
      proposedListingId: null,
      currentListingId: null,
      savingsAmount: null,
      currency: null,
    });
    expect(deliveredQuote.current.snapshotId).toBe(current.snapshotId);
    const decisions = cartReadinessDecisionsFromSnapshot(current);
    expect(decisions.optimization).toBeNull();
    expect(validateCartReadinessSnapshot([withCandidate], { ...current, decisions }).valid).toBe(true);
    const replay = await app.request("/account/cart/readiness", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(decisions),
    });
    expect(await replay.json()).toEqual({ readiness: current });
    expect(events).toEqual([]);

    for (const decision of ["accepted", "declined"] as const) {
      const explicit = { optimization: { decision, lineId: "cli_1", listingId: "lst_lower" } };
      const response = await app.request("/account/cart/readiness", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(explicit),
      });
      const snapshot = (await response.json()).readiness;
      expect(cartReadinessDecisionsFromSnapshot(snapshot).optimization).toEqual(explicit.optimization);
      expect(validateCartReadinessSnapshot([withCandidate], { ...snapshot, decisions: explicit }).valid).toBe(true);
    }
    expect(events.map((event) => event.scenarioState)).toEqual(["optimization-accepted", "optimization-declined"]);
  });

  it("rejects a guest-checkout actor before looking up the cart or saved address", async () => {
    const { services, read } = setup([original], guestCheckoutActor());
    expect((await read()).status).toBe(403);
    expect(services.readCart).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    expect(forwarded).not.toHaveBeenCalled();
  });

  it.each(["address", "ordering", "payments"] as const)(
    "bounds the entire quote when %s ignores cancellation",
    async (stage) => {
      vi.useFakeTimers();
      const stalled = () => new Promise<never>(() => {});
      if (stage === "address") saved.mockImplementationOnce(stalled);
      if (stage === "ordering") previewCheckoutFulfillment.mockImplementation(stalled);
      if (stage === "payments") {
        previewCheckoutFulfillment
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 2_000));
            return preview();
          })
          .mockResolvedValueOnce(preview("lst_lower", "4.00", "26.00"));
        previewCheckoutStatus.mockImplementation(stalled);
      }
      const { read } = setup();
      const pending = read();
      await vi.advanceTimersByTimeAsync(2_999);
      expect(forwarded).toHaveBeenCalledTimes(stage === "address" ? 0 : stage === "ordering" ? 2 : 4);
      const signals = forwarded.mock.calls.map(([, init]) => init?.signal);
      for (const signal of signals) expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const body = await (await pending).json();
      for (const signal of signals) expect(signal?.aborted).toBe(true);
      expect(body).toMatchObject({
        readiness: { accepted: null, savings: null, declined: { optimization: { decision: "none" } } },
        deliveredQuote: {
          current: { unavailableReason: "quote-timeout", deliveredTotal: { state: "unavailable", amount: null } },
          alternative: null,
          comparison: "unavailable",
          savings: { state: "unavailable", amount: null },
        },
      });
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("reconciles split fee records for the same locked listing without dropping or double-counting units", async () => {
    const two = internalCartLineRow({
      quantity: 2,
      seller_options: [{ ...original.seller_options[0]!, available_quantity: 2 }],
    });
    const split = preview();
    const group = split.sellerGroups[0]!;
    group.lines.push({ ...group.lines[0]!, lineKey: "lst_1", priceState: "available" });
    group.itemSubtotalAmount = split.totals.itemSubtotalAmount = "50.00";
    group.totalAmount = split.totals.totalAmount = "53.00";
    previewCheckoutFulfillment.mockResolvedValue(split);
    previewCheckoutStatus.mockResolvedValue(fee("53.00", "1.00", "54.00"));
    expect(await (await setup([two]).read()).json()).toMatchObject({
      deliveredQuote: { current: { deliveredTotal: { amount: "54.00" } } },
    });
    expect(await (await setup([original]).read()).json()).toMatchObject({
      deliveredQuote: { current: { unavailableReason: "fulfillment-unavailable", deliveredTotal: { amount: null } } },
    });
    expect(previewCheckoutStatus).toHaveBeenCalledTimes(1);
  });

  it("does not price an incomplete candidate or promote the item-only discount", async () => {
    previewCheckoutFulfillment
      .mockResolvedValueOnce(preview())
      .mockRejectedValueOnce(new Error("candidate unavailable"));
    previewCheckoutStatus.mockResolvedValueOnce(fee("28.00", "1.00", "29.00"));
    expect(await (await setup().read()).json()).toMatchObject({
      readiness: { savings: null, accepted: null, declined: { optimization: { available: false } } },
      deliveredQuote: {
        current: { deliveredTotal: { amount: "29.00" } },
        comparison: "unavailable",
        alternative: null,
      },
    });
    expect(previewCheckoutStatus).toHaveBeenCalledTimes(1);
  });

  it("lets the typed client opt into pricing without adding a quote to ordinary reads", async () => {
    const { app } = setup();
    const client = createCheckoutApiClient({
      baseUrl: "http://checkout.test",
      fetch: async (input, init) => app.fetch(new Request(input, init)),
    });
    expect(await client.getCart()).not.toHaveProperty("deliveredQuote");
    expect(saved).not.toHaveBeenCalled();
    saved.mockResolvedValueOnce(null);
    const cart = await client.getCartWithDeliveredQuote();
    expect(cart.deliveredQuote.current.unavailableReason).toBe("destination-required");
    expect(cart.deliveredQuote.sourceRevision).toBe(cart.readiness.declined.sourceRevision);
  });

  it("refuses unauthenticated reads before address or cart access", async () => {
    const { services, read } = setup([original], null);
    expect((await read()).status).toBe(401);
    expect(services.readCart).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
  });

  it("does not send a placeholder destination or substitute a zero quote", async () => {
    saved
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...address, country: "CA" })
      .mockRejectedValueOnce(new Error("unavailable"));
    for (const unavailableReason of ["destination-required", "destination-unavailable", "destination-unavailable"]) {
      const body = await (await setup().read()).json();
      expect(body).toMatchObject({
        readiness: { accepted: null, savings: null },
        deliveredQuote: {
          destination: "unavailable",
          comparison: "unavailable",
          current: {
            unavailableReason,
            items: { amount: "25.00" },
            shipping: { state: "unavailable", amount: null },
            deliveredTotal: { state: "unavailable", amount: null },
          },
        },
      });
    }
    expect(previewCheckoutFulfillment).not.toHaveBeenCalled();
    expect(previewCheckoutStatus).not.toHaveBeenCalled();
  });

  it("rejects partial, stale, inconsistent and failed Ordering reads before fee pricing", async () => {
    const stale = preview();
    stale.sellerGroups[0]!.lines[0]!.listingId = "lst_replaced";
    const inconsistent = preview();
    inconsistent.totals.salesTaxAmount = "0.00";
    previewCheckoutFulfillment
      .mockResolvedValueOnce({ ...preview(), unavailableLineKeys: ["cli_1"] })
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(inconsistent)
      .mockRejectedValueOnce(new Error("ordering failed"));
    for (let i = 0; i < 4; i++) {
      const body = await (await setup([original]).read()).json();
      expect(body).toMatchObject({
        deliveredQuote: { current: { unavailableReason: "fulfillment-unavailable", deliveredTotal: { amount: null } } },
      });
    }
    expect(previewCheckoutStatus).not.toHaveBeenCalled();
  });

  it("keeps the authoritative shipping and tax but never substitutes an order total for a missing or mismatched fee quote", async () => {
    previewCheckoutFulfillment.mockResolvedValue(preview());
    previewCheckoutStatus
      .mockRejectedValueOnce(new Error("payment failed"))
      .mockResolvedValueOnce(fee("27.00", "1.00", "28.00"));
    for (let i = 0; i < 2; i++) {
      const body = await (await setup([original]).read()).json();
      expect(body).toMatchObject({
        deliveredQuote: {
          current: {
            unavailableReason: "fees-unavailable",
            shipping: { amount: "2.00" },
            tax: { amount: "1.00" },
            fees: { state: "unavailable", amount: null },
            deliveredTotal: { state: "unavailable", amount: null },
          },
        },
      });
    }
  });
});

describe("checkout cart routes", () => {
  it("counts cart item quantities instead of raw cart lines", async () => {
    const services = createServices();
    const lines = [
      internalCartLineRow({ line_id: "cli_1", quantity: 2 }),
      internalCartLineRow({ line_id: "cli_2", quantity: 3 }),
    ];
    vi.mocked(services.readCart).mockResolvedValue({ lines, readiness: createCartReadinessRead(lines) });
    const app = buildApp({
      actor: accountCartActor(),
      services,
    });

    const response = await app.fetch(new Request("http://checkout.test/account/cart"));

    await expect(response.json()).resolves.toMatchObject({
      count: 5,
    });
  });

  it("returns the cart readiness projection with the cart read", async () => {
    const services = createServices();
    const line = internalCartLineRow({ quantity: 1 });
    vi.mocked(services.readCart).mockResolvedValue({ lines: [line], readiness: createCartReadinessRead([line]) });
    const app = buildApp({ actor: accountCartActor(), services });

    const response = await app.fetch(new Request("http://checkout.test/account/cart"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      count: 1,
      readiness: {
        loaded: { status: "ready", includedLineIds: ["cli_1"] },
        declined: { status: "ready", includedLineIds: ["cli_1"] },
        accepted: null,
        lineListingIds: { cli_1: "lst_1" },
        blockedLineCount: 0,
        estimatedSubtotal: { amount: "25.00", currency: "USD" },
        savings: null,
      },
    });
  });

  it("uses the same readiness response contract for a guest cart read", async () => {
    const services = createServices();
    const line = internalCartLineRow({ buyer_account_id: "anon_cart_1", quantity: 1 });
    vi.mocked(services.readCart).mockResolvedValue({ lines: [line], readiness: createCartReadinessRead([line]) });
    const app = buildApp({ actor: null, services });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/cart", {
        headers: { "x-checkout-anonymous-cart-id": "anon_cart_1" },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      count: 1,
      readiness: {
        loaded: { status: "ready" },
        declined: { status: "ready" },
        accepted: null,
        lineListingIds: { cli_1: "lst_1" },
      },
    });
    expect(services.readCart).toHaveBeenCalledWith({ accountId: "anon_cart_1" });
  });

  it("returns explicit presentation facts for account and guest seven-reason and pricing controls", async () => {
    const base = internalCartLineRow();
    const exactUsd = { state: "exact", amount: "25.00", currency: "USD" };
    const cases = [
      { name: "empty", lines: [] as CheckoutCartLineRow[], expected: [] },
      {
        name: "ready",
        lines: [base],
        expected: [
          { lineId: "cli_1", reason: "ready", fulfillmentAvailable: true, listingId: "lst_1", price: exactUsd },
        ],
      },
      {
        name: "unresolved",
        lines: [internalCartLineRow({ availability_state: "unavailable" })],
        expected: [
          { lineId: "cli_1", reason: "unavailable", fulfillmentAvailable: false, listingId: "lst_1", price: exactUsd },
        ],
      },
      {
        name: "waiting-for-supply",
        lines: [internalCartLineRow({ availability_state: "waiting-for-supply", seller_options: [] })],
        expected: [
          {
            lineId: "cli_1",
            reason: "waiting-for-supply",
            fulfillmentAvailable: false,
            listingId: "lst_1",
            price: null,
          },
        ],
      },
      {
        name: "changed",
        lines: [internalCartLineRow({ availability_state: "changed" })],
        expected: [
          { lineId: "cli_1", reason: "changed", fulfillmentAvailable: false, listingId: "lst_1", price: exactUsd },
        ],
      },
      {
        name: "shipping-measure-missing",
        lines: [
          internalCartLineRow({ seller_options: [{ ...base.seller_options[0]!, product_measure_snapshot: null }] }),
        ],
        expected: [
          {
            lineId: "cli_1",
            reason: "shipping-measure-missing",
            fulfillmentAvailable: false,
            listingId: "lst_1",
            price: exactUsd,
          },
        ],
      },
      {
        name: "unassigned-fulfillment",
        lines: [internalCartLineRow({ fulfillment_mode: "optimize", locked_listing_id: null, seller_options: [] })],
        expected: [
          {
            lineId: "cli_1",
            reason: "unassigned-fulfillment",
            fulfillmentAvailable: false,
            listingId: null,
            price: null,
          },
        ],
      },
      {
        name: "snapshot-fallback",
        lines: [
          internalCartLineRow({
            seller_options: [],
            selected_listing_id: "lst_1",
            selected_listing_price_amount: "25.00",
            selected_listing_price_currency_code: "USD",
            selected_listing_stream_version: 9,
          }),
        ],
        expected: [
          {
            lineId: "cli_1",
            reason: "waiting-for-supply",
            fulfillmentAvailable: false,
            listingId: "lst_1",
            price: exactUsd,
          },
        ],
      },
      {
        name: "priced-Smart-Match",
        lines: [internalCartLineRow({ fulfillment_mode: "optimize", locked_listing_id: null })],
        expected: [
          {
            lineId: "cli_1",
            reason: "ready",
            fulfillmentAvailable: true,
            listingId: "lst_1",
            price: { state: "indicative", amount: "25.00", currency: "USD" },
          },
        ],
      },
      {
        name: "unpriced-invalid-stream",
        lines: [
          internalCartLineRow({ seller_options: [{ ...base.seller_options[0]!, listing_stream_version: null }] }),
        ],
        expected: [
          {
            lineId: "cli_1",
            reason: "unassigned-fulfillment",
            fulfillmentAvailable: false,
            listingId: "lst_1",
            price: null,
          },
        ],
      },
      {
        name: "mixed-currency",
        lines: [
          base,
          internalCartLineRow({
            line_id: "cli_eur",
            locked_listing_id: "lst_eur",
            seller_options: [
              {
                ...base.seller_options[0]!,
                listing_id: "lst_eur",
                price_currency_code: "EUR",
              },
            ],
          }),
        ],
        expected: [
          {
            lineId: "cli_1",
            reason: "currency-mismatch",
            fulfillmentAvailable: true,
            listingId: "lst_1",
            price: exactUsd,
          },
          {
            lineId: "cli_eur",
            reason: "currency-mismatch",
            fulfillmentAvailable: true,
            listingId: "lst_eur",
            price: { state: "exact", amount: "25.00", currency: "EUR" },
          },
        ],
      },
      {
        name: "optimization",
        lines: [
          internalCartLineRow({
            locked_listing_id: "lst_expensive",
            seller_options: [
              { ...base.seller_options[0]!, listing_id: "lst_expensive", price_amount: "30.00" },
              { ...base.seller_options[0]!, listing_id: "lst_lower", price_amount: "24.00" },
            ],
          }),
        ],
        expected: [
          {
            lineId: "cli_1",
            reason: "ready",
            fulfillmentAvailable: true,
            listingId: "lst_expensive",
            price: { state: "exact", amount: "30.00", currency: "USD" },
          },
        ],
      },
    ];

    for (const routeKind of ["account", "guest"] as const) {
      for (const testCase of cases) {
        const services = createServices();
        const readiness = createCartReadinessRead(testCase.lines.map((line) => line));
        vi.mocked(services.readCart).mockResolvedValue({ lines: testCase.lines, readiness });
        const app = buildApp({ actor: routeKind === "account" ? accountCartActor() : null, services });
        const response = await app.fetch(
          new Request(`http://checkout.test/${routeKind}/cart`, {
            headers: routeKind === "guest" ? { "x-checkout-anonymous-cart-id": "anon_cart_1" } : undefined,
          }),
        );
        expect(response.status, `${routeKind} ${testCase.name}`).toBe(200);
        const body = (await response.json()) as { readiness: unknown };
        const neutral = {
          ...readiness.loaded,
          optimization: {
            available: false,
            decision: "none",
            proposedLineId: null,
            proposedListingId: null,
            currentListingId: null,
            savingsAmount: null,
            currency: null,
          },
        };
        expect(body.readiness, `${routeKind} ${testCase.name}`).toEqual({
          ...readiness,
          loaded: neutral,
          declined: neutral,
          accepted: null,
          savings: null,
        });
        expect(body.readiness, `${routeKind} ${testCase.name} explicit facts`).toMatchObject({
          loaded: { linePresentations: testCase.expected },
          declined: { linePresentations: testCase.expected },
        });
      }
    }
  });

  it("lets guest checkout actors read their merged account cart", async () => {
    const services = createServices();
    const lines = [internalCartLineRow({ line_id: "cli_1" })];
    vi.mocked(services.readCart).mockResolvedValue({ lines, readiness: createCartReadinessRead(lines) });
    const app = buildApp({
      actor: guestCheckoutActor(),
      services,
    });

    const response = await app.fetch(new Request("http://checkout.test/account/cart"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      count: 1,
    });
    expect(services.readCart).toHaveBeenCalledWith({ accountId: "acc_guest" });
  });

  it("adds a browsed marketplace item to the current account cart", async () => {
    const services = createServices();
    const app = buildApp({
      actor: accountCartActor(),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          itemSubtitle: "Base Set 4/102 Holo Rare",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Form: Raw",
          quantity: 2,
        }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      id: "cli_1",
      version: 1,
      status: "added",
    });
    expect(services.addLine).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form=raw",
        quantity: 2,
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_buyer",
          performedByUserId: "usr_1",
        }),
      }),
    );
  });

  it("passes a complete EUR selected Listing snapshot through the real route and Cart domain", async () => {
    const memory = createInMemoryEventStore();
    const services = createCheckoutCartRuntime({
      eventStore: memory.eventStore,
      checkpointStore: {} as never,
      db: {
        query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
          if (sql.includes("FROM checkout_catalog_items")) {
            return {
              rows: [
                {
                  catalog_item_id: String(values[0]),
                  language_code: "en",
                  title: "Charizard",
                  subtitle: null,
                  status: "active",
                  product_schema: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (sql.includes("WITH requested_owners AS")) {
            return { rows: [], rowCount: 0 };
          }
          throw new Error(`Unexpected query: ${sql}`);
        }),
      },
    });
    const app = buildApp({
      actor: accountCartActor(),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::",
          itemTitle: "Charizard",
          selectedOptions: [],
          productSummary: "Form: Raw",
          quantity: 1,
          fulfillmentMode: "locked-listing",
          lockedListingId: "lst_card_vault",
          sellerPreferenceId: "lst_card_vault",
          selectedListingSnapshot: {
            listingId: "lst_card_vault",
            sellerAccountId: "acc_card_vault",
            sellerDisplayName: "Card Vault",
            sellerSlug: "card-vault",
            priceAmount: "389.00",
            priceCurrencyCode: "EUR",
            listingStreamVersion: 11,
            source: "discovery.item-detail.add-to-cart",
          },
        }),
      }),
    );

    expect(response.status).toBe(201);
    const [event] = await memory.eventStore.readStream({ streamId: "checkout.cart-acc_buyer" });
    expect(event).toMatchObject({
      eventType: "checkout.cart.line-added",
      payload: {
        lockedListingId: "lst_card_vault",
        selectedListingSnapshot: {
          listingId: "lst_card_vault",
          sellerAccountId: "acc_card_vault",
          sellerDisplayName: "Card Vault",
          sellerSlug: "card-vault",
          priceAmount: "389.00",
          priceCurrencyCode: "EUR",
          listingStreamVersion: 11,
          source: "discovery.item-detail.add-to-cart",
        },
      },
    });
  });

  it("creates a signed-in cart readiness snapshot with customer decisions", async () => {
    const services = createServices();
    const app = buildApp({
      actor: accountCartActor({ permissions: [] }),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          optimization: { decision: "declined", lineId: "cli_1", listingId: "lst_lower" },
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      readiness: { snapshotId: "cr_ready", status: "ready" },
    });
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
      accountId: "acc_buyer",
      decisions: {
        lineOutcomes: [],
        optimization: { decision: "declined", lineId: "cli_1", listingId: "lst_lower" },
      },
    });
  });

  it("passes a normalized presented anonymous cart key without exposing it in the response or telemetry", async () => {
    const services = createServices();
    const { events, telemetry } = collectCheckoutObservabilityEvents();
    const app = buildApp({
      actor: accountCartActor({ permissions: [] }),
      services,
      checkoutObservabilityTelemetry: telemetry,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart/readiness", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-cart-id": "  anon_raw_marker  ",
          "x-account-id": "acc_attacker",
        },
        body: JSON.stringify({ attemptId: nextTestAttemptId(), accountId: "acc_attacker" }),
      }),
    );
    const responseText = await response.text();

    expect(response.status).toBe(200);
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
      accountId: "acc_buyer",
      presentedAnonymousCartId: "anon_raw_marker",
      decisions: { lineOutcomes: [], optimization: null },
    });
    expect(responseText).not.toContain("anon_raw_marker");
    expect(JSON.stringify(events)).not.toContain("anon_raw_marker");
  });

  it.each(["   ", "cart_not_anonymous"])(
    "keeps Account readiness account-only for malformed anonymous header %j",
    async (headerValue) => {
      const services = createServices();
      const app = buildApp({ actor: accountCartActor({ permissions: [] }), services });

      const response = await app.fetch(
        new Request("http://checkout.test/account/cart/readiness", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-cart-id": headerValue,
          },
          body: JSON.stringify({ attemptId: nextTestAttemptId() }),
        }),
      );

      expect(response.status).toBe(200);
      expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
        accountId: "acc_buyer",
        decisions: { lineOutcomes: [], optimization: null },
      });
    },
  );

  it("does not resolve readiness without an actor or request context", async () => {
    const unauthenticatedServices = createServices();
    const unauthenticated = buildApp({ actor: null, services: unauthenticatedServices });
    const request = () =>
      new Request("http://checkout.test/account/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": "anon_raw_marker" },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      });

    expect((await unauthenticated.fetch(request())).status).toBe(401);
    expect(unauthenticatedServices.createReadinessSnapshot).not.toHaveBeenCalled();

    const missingContextServices = createServices();
    const missingContext = new Hono<CheckoutApiEnv>();
    missingContext.use("*", async (c, next) => {
      c.set("actor", accountCartActor({ permissions: [] }));
      c.set("context", null);
      await next();
    });
    missingContext.route("/account", createAccountCartRoutes(missingContextServices));

    expect((await missingContext.fetch(request())).status).toBe(401);
    expect(missingContextServices.createReadinessSnapshot).not.toHaveBeenCalled();
  });

  it("creates a guest checkout account cart readiness snapshot after anonymous cart merge", async () => {
    const services = createServices();
    const app = buildApp({
      actor: guestCheckoutActor(),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      readiness: { snapshotId: "cr_ready", status: "ready" },
    });
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
      accountId: "acc_guest",
      decisions: {
        lineOutcomes: [],
        optimization: null,
      },
    });
  });

  it("emits redacted readiness telemetry when fulfillment is unresolved before checkout", async () => {
    const services = createServices();
    vi.mocked(services.createReadinessSnapshot).mockResolvedValue({
      schemaVersion: "checkout.cart-readiness.v1",
      source: "cart",
      sourceRevision: "cr_source_sensitive",
      snapshotId: "cr_unassigned_sensitive",
      status: "needs-resolution",
      lineCount: 1,
      includedLineIds: [],
      unresolvedLineIds: ["cli_unassigned_sensitive"],
      lineOutcomes: [
        {
          lineId: "cli_unassigned_sensitive",
          outcome: "checkout",
          reason: "unassigned-fulfillment",
        },
      ],
      optimization: {
        available: false,
        decision: "none",
        proposedLineId: null,
        proposedListingId: null,
        currentListingId: null,
        savingsAmount: null,
        currency: "USD",
      },
      fulfillmentGroups: [],
      customerSafeFacts: ["Some cart items need attention before checkout."],
      linePresentations: [],
    });
    const { events, telemetry } = collectCheckoutObservabilityEvents();
    const app = buildApp({
      actor: accountCartActor({
        sessionId: "ses_sensitive",
        accountId: "acc_buyer_sensitive",
        permissions: [],
      }),
      services,
      checkoutObservabilityTelemetry: telemetry,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      }),
    );

    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      eventName: "checkout.readiness.unassigned_fulfillment",
      telemetryClass: "readiness",
      alertClass: "support-alert",
      entrySource: "buy-cart-readiness",
      actorMode: "signed-in",
      scenarioState: "unassigned-fulfillment",
      visibleState: "cart-readiness-recovery-visible",
      sideEffectStatus: "not-attempted",
      readinessContract: "checkout.cart-readiness.v1",
      readinessSnapshotState: "needs-resolution",
      sourceRevisionState: "current",
      performanceBudgetId: "buy-cart-readiness-evaluation",
      providerCategory: "fulfillment",
      downstreamStatus: "not-started",
      capabilityDecision: "blocked",
      operatorSignalRequired: true,
    });
    expect(JSON.stringify(events)).not.toContain("acc_buyer_sensitive");
    expect(JSON.stringify(events)).not.toContain("ses_sensitive");
    expect(JSON.stringify(events)).not.toContain("cr_unassigned_sensitive");
    expect(JSON.stringify(events)).not.toContain("cr_source_sensitive");
    expect(JSON.stringify(events)).not.toContain("cli_unassigned_sensitive");
  });

  it.each(["accepted", "declined"] as const)(
    "emits redacted readiness telemetry for guest optimization %s before checkout",
    async (decision) => {
      const services = createServices();
      vi.mocked(services.createReadinessSnapshot).mockResolvedValue({
        schemaVersion: "checkout.cart-readiness.v1",
        source: "cart",
        sourceRevision: "cr_source_optimization",
        snapshotId: "cr_optimization_sensitive",
        status: "ready",
        lineCount: 1,
        includedLineIds: ["cli_optimized_sensitive"],
        unresolvedLineIds: [],
        lineOutcomes: [
          {
            lineId: "cli_optimized_sensitive",
            outcome: "checkout",
            reason: "ready",
          },
        ],
        optimization: {
          available: true,
          decision,
          proposedLineId: "cli_optimized_sensitive",
          proposedListingId: "lst_lower_sensitive",
          currentListingId: "lst_current_sensitive",
          savingsAmount: "4.00",
          currency: "USD",
        },
        fulfillmentGroups: [
          {
            groupId: "cfg_sensitive",
            lineIds: ["cli_optimized_sensitive"],
            listingIds: ["lst_current_sensitive"],
            sellerAccountId: "acc_seller_sensitive",
            sellerDisplayName: "Card Vault",
            itemCount: 1,
            packageCount: 1,
            deliveryPromise: null,
            shippingAmount: null,
            supportReference: "CSG-SENSITIVE",
            downstreamReferenceStatus: "not-started",
          },
        ],
        customerSafeFacts: ["Ready for checkout.", "Save $4.00 by changing fulfillment before checkout."],
        linePresentations: [],
      });
      const { events, telemetry } = collectCheckoutObservabilityEvents();
      const app = buildApp({
        actor: null,
        services,
        checkoutObservabilityTelemetry: telemetry,
      });

      const response = await app.fetch(
        new Request("http://checkout.test/guest/cart/readiness", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-cart-id": "anon_cart_sensitive",
          },
          body: JSON.stringify({
            attemptId: nextTestAttemptId(),
            optimization: {
              decision,
              lineId: "cli_optimized_sensitive",
              listingId: "lst_lower_sensitive",
            },
          }),
        }),
      );

      expect(response.status).toBe(200);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventName: "checkout.readiness.optimization_decision",
        telemetryClass: "readiness",
        alertClass: "event-only",
        entrySource: "buy-cart-readiness",
        actorMode: "guest",
        scenarioState: `optimization-${decision}`,
        visibleState: "cart-readiness-optimization-visible",
        sideEffectStatus: "not-attempted",
        readinessContract: "checkout.cart-readiness.v1",
        readinessSnapshotState: "ready",
        supportReferencePresent: true,
        performanceBudgetId: "buy-cart-readiness-evaluation",
        providerCategory: "fulfillment",
        downstreamStatus: "not-started",
        capabilityDecision: "enabled",
        operatorSignalRequired: false,
      });
      expect(JSON.stringify(events)).not.toContain("anon_cart_sensitive");
      expect(JSON.stringify(events)).not.toContain("cr_optimization_sensitive");
      expect(JSON.stringify(events)).not.toContain("cr_source_optimization");
      expect(JSON.stringify(events)).not.toContain("cli_optimized_sensitive");
      expect(JSON.stringify(events)).not.toContain("lst_lower_sensitive");
      expect(JSON.stringify(events)).not.toContain("lst_current_sensitive");
      expect(JSON.stringify(events)).not.toContain("acc_seller_sensitive");
      expect(JSON.stringify(events)).not.toContain("CSG-SENSITIVE");
    },
  );

  it("allows signed-in buyers without order-management permissions to use their account cart", async () => {
    const services = createServices();
    const app = buildApp({
      actor: accountCartActor({ roleKey: "viewer", permissions: [] }),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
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
        accountId: "acc_buyer",
        productId: "cat_charizard::form=raw",
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_buyer",
          performedByUserId: "usr_1",
        }),
      }),
    );
  });

  it("adds signed-out marketplace intent to an anonymous cart owner", async () => {
    const services = createServices();
    const app = buildApp({
      actor: null,
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/cart", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-cart-id": "anon_cart_1",
        },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          itemSubtitle: "Base Set 4/102 Holo Rare",
          selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
          productSummary: "Form: Raw",
          quantity: 2,
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.addLine).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "anon_cart_1",
        catalogItemId: "cat_charizard",
        productId: "cat_charizard::form=raw",
        quantity: 2,
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_guest_checkout",
          performedByUserId: "usr_guest_checkout",
        }),
      }),
    );
  });

  // The guest line limit is decided by the attempt against the cart's own
  // evolved state (see cart-attempt tests); the route's job is to pass the limit
  // and map the attempt's refusal onto the unchanged localized 400 body.
  it("passes the device line limit to every guest capture attempt and maps its refusal", async () => {
    const services = createServices();
    services.executeCartAttempt.mockRejectedValue(
      new CheckoutCommandAttemptRefusal("Anonymous carts may hold at most 50 lines.", "anonymous_cart_limit_exceeded"),
    );
    const app = buildApp({ actor: null, services });

    for (const [path, body, forwardedFor] of [
      [
        "/guest/cart",
        { catalogItemId: "cat_new", productId: "cat_new::form=raw", itemTitle: "New card", quantity: 1 },
        "203.0.113.101",
      ],
      [
        "/guest/cart/bulk",
        { lines: [{ catalogItemId: "cat_new_1", productId: "cat_new_1::form=raw", itemTitle: "New 1", quantity: 1 }] },
        "203.0.113.103",
      ],
    ] as const) {
      const response = await app.fetch(
        new Request(`http://checkout.test${path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-cart-id": "anon_cart_limit",
            "x-forwarded-for": forwardedFor,
          },
          body: JSON.stringify({ attemptId: nextTestAttemptId(), ...body }),
        }),
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: "anonymous_cart_limit_exceeded" } });
    }
    expect(services.executeCartAttempt.mock.calls.map(([request]) => request.newLineLimit)).toEqual([50, 50]);
    expect(services.addLine).not.toHaveBeenCalled();
    expect(services.addLines).not.toHaveBeenCalled();
  });

  it("never applies the guest line limit to signed-in account capture", async () => {
    const services = createServices();
    const app = buildApp({ actor: accountCartActor(), services });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          catalogItemId: "cat_charizard",
          productId: "cat_charizard::form=raw",
          itemTitle: "Charizard",
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.executeCartAttempt.mock.calls[0]?.[0].newLineLimit).toBeUndefined();
  });

  it("rate limits repeated anonymous Buy Cart capture requests", async () => {
    const services = createServices();
    const app = buildApp({
      actor: null,
      services,
    });

    let response = new Response(null, { status: 500 });
    for (let index = 0; index < 31; index += 1) {
      response = await app.fetch(
        new Request("http://checkout.test/guest/cart", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-checkout-anonymous-cart-id": "anon_cart_rate_limited",
            "x-forwarded-for": "203.0.113.104",
          },
          body: JSON.stringify({
            attemptId: nextTestAttemptId(),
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

  it("creates a guest cart readiness snapshot from the anonymous cart owner", async () => {
    const services = createServices();
    const app = buildApp({
      actor: null,
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/cart/readiness", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-cart-id": "anon_cart_1",
        },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          lineOutcomes: [{ lineId: "cli_waiting", outcome: "save-for-later" }],
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(services.createReadinessSnapshot).toHaveBeenCalledWith({
      accountId: "anon_cart_1",
      decisions: {
        lineOutcomes: [{ lineId: "cli_waiting", outcome: "save-for-later" }],
        optimization: null,
      },
    });
  });

  it("adds multiple browsed marketplace products to the current account cart", async () => {
    const services = createServices();
    const app = buildApp({
      actor: accountCartActor(),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          lines: [
            {
              catalogItemId: "cat_charizard",
              productId: "cat_charizard::form=raw",
              itemTitle: "Charizard",
              selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
              quantity: 1,
            },
            {
              catalogItemId: "cat_blastoise",
              productId: "cat_blastoise::form=raw",
              itemTitle: "Blastoise",
              selectedOptions: [{ dimensionId: "form", optionId: "raw" }],
              quantity: 1,
            },
          ],
        }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "completed",
      requestedLineCount: 2,
      addedLineCount: 1,
      mergedLineCount: 1,
      failedLineCount: 0,
    });
    expect(services.addLines).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        lines: expect.arrayContaining([
          expect.objectContaining({
            catalogItemId: "cat_charizard",
            quantity: 1,
          }),
        ]),
      }),
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_buyer",
          performedByUserId: "usr_1",
        }),
      }),
    );
  });

  it("merges an anonymous cart into a guest checkout account", async () => {
    const services = createServices();
    const app = buildApp({
      actor: guestCheckoutActor(),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/cart/merge-to-account", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-cart-id": "anon_cart_1",
        },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      }),
    );

    expect(response.status).toBe(200);
    expect(services.mergeCartIntoAccount).toHaveBeenCalledWith(
      {
        sourceOwnerId: "anon_cart_1",
        targetAccountId: "acc_guest",
      },
      expect.objectContaining({
        audit: expect.objectContaining({
          forAccountId: "acc_guest",
          performedByUserId: "usr_guest_checkout",
        }),
      }),
    );
  });

  it("emits one fixed redacted event when a best-effort cart merge fails", async () => {
    const services = createServices();
    vi.mocked(services.mergeCartIntoAccount).mockRejectedValue(
      new Error("anon_raw_merge_marker secret_cookie=abc account=acc_private\nstack provider payload"),
    );
    const recordCheckoutEvent = vi.fn<CheckoutObservabilityTelemetry["recordCheckoutEvent"]>();
    const app = buildApp({
      actor: guestCheckoutActor(),
      services,
      checkoutObservabilityTelemetry: { recordCheckoutEvent },
    });
    const request = new Request("http://checkout.test/guest/cart/merge-to-account?secret=url-secret", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie: "chase_sets_guest_checkout=secret-token",
        "x-checkout-anonymous-cart-id": "anon_cart_secret",
      },
      body: JSON.stringify({ attemptId: nextTestAttemptId(), providerPayload: "secret-body" }),
    });

    const response = await app.fetch(request);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "cart_merge_failed",
        message: "Request failed.",
      },
    });
    expect(recordCheckoutEvent).toHaveBeenCalledOnce();
    expect(recordCheckoutEvent).toHaveBeenCalledWith({
      eventName: "checkout.entry.cart_merge_best_effort_failed",
      telemetryClass: "checkout-entry",
      alertClass: "event-only",
      operatorSignalRequired: false,
      entrySource: "cart",
      actorMode: "guest",
      scenarioState: "reconciliation",
      visibleState: "entry-continues",
      sideEffectStatus: "merge-failed",
      readinessContract: null,
      readinessSnapshotState: null,
      sourceRevisionState: null,
      freshWriteReceiptPresence: null,
      supportReferencePresent: false,
      performanceBudgetId: null,
      providerCategory: null,
      riskCategory: null,
      downstreamStatus: null,
      capabilityDecision: null,
      freshStateScanResult: null,
    });
    expect(JSON.stringify(recordCheckoutEvent.mock.calls)).not.toMatch(
      /anon_raw_merge_marker|secret|cookie|anon_cart|acc_private|url-secret|providerPayload|stack/i,
    );
  });

  it("does not emit merge-failure telemetry when the copy succeeds", async () => {
    const services = createServices();
    const recordCheckoutEvent = vi.fn<CheckoutObservabilityTelemetry["recordCheckoutEvent"]>();
    const app = buildApp({
      actor: accountCartActor(),
      services,
      checkoutObservabilityTelemetry: { recordCheckoutEvent },
    });

    const response = await app.fetch(
      new Request("http://checkout.test/guest/cart/merge-to-account", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-checkout-anonymous-cart-id": "anon_cart_1",
        },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      }),
    );

    expect(response.status).toBe(200);
    expect(recordCheckoutEvent).not.toHaveBeenCalled();
  });

  it("locks an account cart line to a selected seller listing", async () => {
    const services = createServices();
    const app = buildApp({
      actor: accountCartActor(),
      services,
    });

    const response = await app.fetch(
      new Request("http://checkout.test/account/cart/cli_1/fulfillment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          attemptId: nextTestAttemptId(),
          fulfillmentMode: "locked-listing",
          lockedListingId: "lst_card_vault",
        }),
      }),
    );

    expect(response.status).toBe(200);
    expect(services.setLineFulfillment).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        lineId: "cli_1",
        fulfillmentMode: "locked-listing",
        lockedListingId: "lst_card_vault",
      }),
      expect.anything(),
    );
  });
});

describe("guest cart routes on a claimed anonymous key", () => {
  const CLAIMED_SOURCE = "anon_synthetic_claimed";
  const REFUSAL = "Cart is owned by a different account.";

  function refusingServices() {
    const services = createServices();
    for (const method of ["addLine", "addLines", "setLineQuantity", "setLineFulfillment", "removeLine"] as const) {
      vi.mocked(services[method]).mockRejectedValue(new CheckoutDomainError(REFUSAL));
    }
    return services;
  }

  const mutations = [
    ["quantity", "/guest/cart/cli_claimed/quantity", { quantity: 2 }],
    ["fulfillment", "/guest/cart/cli_claimed/fulfillment", { fulfillmentMode: "optimize" }],
    ["removal", "/guest/cart/cli_claimed/remove", {}],
    ["add", "/guest/cart", { catalogItemId: "cat_1", productId: "cat_1::", quantity: 1 }],
  ] as const;

  it.each(mutations)("returns the existing 400 refusal body for %s", async (_surface, path, body) => {
    const services = refusingServices();
    const app = buildApp({ actor: null, services });

    const response = await app.request(
      new Request(`http://checkout.test${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": CLAIMED_SOURCE },
        body: JSON.stringify({ attemptId: nextTestAttemptId(), ...body }),
      }),
    );

    expect(response.status).toBe(400);
    // The existing validation shape: no new error code is introduced.
    expect(await response.json()).toEqual({ error: { code: "validation_failed", message: REFUSAL } });
  });

  it("returns the ownership refusal from the real runtime for a claimed guest bulk add", async () => {
    const source = CLAIMED_SOURCE as AccountId;
    const claimant = "acc_synthetic_claimant";
    const memory = createInMemoryEventStore();
    const runtime = createCheckoutCartRuntime({
      eventStore: memory.eventStore,
      checkpointStore: {} as never,
      db: {
        query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
          if (sql.includes("FROM checkout_catalog_items")) {
            return {
              rows: [
                {
                  catalog_item_id: values[0],
                  language_code: "en",
                  title: "New",
                  subtitle: null,
                  status: "active",
                  product_schema: null,
                },
              ],
              rowCount: 1,
            };
          }
          if (sql.includes("WITH requested_owners") || sql.includes("WHERE claim.account_id = $1")) {
            return { rows: [], rowCount: 0 };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        }),
      },
    });
    const context = {
      tenantId: "tnt_synthetic",
      audit: { performedByUserId: "usr_synthetic", forAccountId: claimant },
    } as never;
    const streamId = `checkout.cart-${source}`;

    const seedCommand: Extract<
      Parameters<CheckoutCartServices["commandHandler"]>[0]["command"],
      { type: "AddCartLine" }
    > = {
      type: "AddCartLine",
      buyerAccountId: source,
      lineId: "cli_existing",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      itemTitle: "Existing",
      itemSubtitle: null,
      itemImageUrl: null,
      selectedOptions: [],
      productSummary: null,
      quantity: 1,
    };

    await runtime.commandHandler({
      streamId,
      context,
      command: seedCommand,
    });
    await runtime.commandHandler({
      streamId,
      context,
      command: { type: "ClaimCart", sourceOwnerKey: source, accountId: claimant },
    });
    const app = new Hono();
    app.route("/guest", createGuestCartRoutes(runtime));

    const response = await app.request("/guest/cart/bulk", {
      method: "POST",
      headers: { "content-type": "application/json", "x-checkout-anonymous-cart-id": source },
      body: JSON.stringify({
        attemptId: nextTestAttemptId(),
        lines: [
          {
            catalogItemId: "cat_2",
            productId: "cat_2::",
            itemTitle: "New",
            itemSubtitle: null,
            itemImageUrl: null,
            selectedOptions: [],
            productSummary: null,
            quantity: 1,
          },
        ],
      }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "validation_failed", message: REFUSAL } });
    expect((memory.streams.get(streamId) ?? []).map((event) => event.eventType)).toEqual([
      "checkout.cart.line-added",
      "checkout.cart.claimed-by-account",
    ]);
  });

  it("refuses identically however the caller obtained the key", async () => {
    const services = refusingServices();
    const app = buildApp({ actor: null, services });
    // The guest routes have exactly one ingress for the anonymous key: the
    // `x-checkout-anonymous-cart-id` header the marketplace fills from the
    // retained cookie. A key copied straight into that header is the same
    // input, so the refusal cannot depend on how it was obtained.
    const responses = await Promise.all(
      ["retained-cookie-value", "hand-supplied-value"].map(async () =>
        app.request(
          new Request("http://checkout.test/guest/cart/cli_claimed/quantity", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": CLAIMED_SOURCE },
            body: JSON.stringify({ attemptId: nextTestAttemptId(), quantity: 2 }),
          }),
        ),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([400, 400]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      { error: { code: "validation_failed", message: REFUSAL } },
      { error: { code: "validation_failed", message: REFUSAL } },
    ]);
    // The acting owner key the service authorizes against is the presented key.
    expect(vi.mocked(services.setLineQuantity).mock.calls.map(([params]) => params.accountId)).toEqual([
      CLAIMED_SOURCE,
      CLAIMED_SOURCE,
    ]);
  });

  it("keeps unclaimed guest mutations on their existing success responses", async () => {
    const services = createServices();
    const app = buildApp({ actor: null, services });

    const quantity = await app.request(
      new Request("http://checkout.test/guest/cart/cli_1/quantity", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": "anon_unclaimed" },
        body: JSON.stringify({ attemptId: nextTestAttemptId(), quantity: 3 }),
      }),
    );
    const removal = await app.request(
      new Request("http://checkout.test/guest/cart/cli_1/remove", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": "anon_unclaimed" },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      }),
    );

    expect(await quantity.json()).toMatchObject({ id: "cli_1", version: 2, status: "quantity-updated" });
    expect(await removal.json()).toMatchObject({ id: "cli_1", version: 3, status: "removed" });
    expect(vi.mocked(services.setLineQuantity).mock.calls[0]?.[0]).toMatchObject({
      accountId: "anon_unclaimed",
      lineId: "cli_1",
      quantity: 3,
    });
  });
});

describe("post-claim cart reads through the real Cart runtime", () => {
  const CLAIMED_SOURCE = "anon_synthetic_claimed";
  const UNCLAIMED_SOURCE = "anon_synthetic_unclaimed";
  const OWNER = "acc_synthetic_owner";
  const OTHER = "acc_synthetic_other";

  const projectedLine = (ownerId: string, lineId: string) =>
    internalCartLineRow({ buyer_account_id: ownerId, line_id: lineId, item_title: `Title ${lineId}` });

  /**
   * A real Cart runtime over a real in-memory event store, with the claimed
   * source stream genuinely claimed by an appended event.
   *
   * The line-page double deliberately does hold lines for the claimed source,
   * so every read below would return them if authority were skipped. A guard
   * that passed here only because the projection happened to be empty would
   * prove nothing.
   */
  function claimedCartHarness() {
    const memory = createInMemoryEventStore();
    // Timing-relevant work, recorded in order: an aggregate read and a
    // projection read are the only I/O a guest cart read performs, so an
    // inequality here is exactly the extra-query oracle AC3 forbids.
    const work: string[] = [];
    const unreadableStreams = new Set<string>();
    const runtime = createCheckoutCartRuntime({
      eventStore: {
        ...memory.eventStore,
        readStream: async (input: Parameters<typeof memory.eventStore.readStream>[0]) => {
          work.push("aggregate-read");
          if (unreadableStreams.has(input.streamId)) {
            unreadableStreams.delete(input.streamId);
            throw new Error("event store unavailable");
          }
          return memory.eventStore.readStream(input);
        },
      },
      checkpointStore: {} as never,
      db: {
        query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
          if (sql.includes("WHERE claim.account_id = $1")) {
            work.push("claim-lookup");
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("WITH requested_owners")) {
            work.push("projection-query");
            const requested = [values[0], values[1], ...(Array.isArray(values[3]) ? values[3] : [])].filter(
              (value): value is string => typeof value === "string",
            );
            const rows = [
              ...(requested.includes(CLAIMED_SOURCE) ? [projectedLine(CLAIMED_SOURCE, "cli_claimed")] : []),
              ...(requested.includes(UNCLAIMED_SOURCE) ? [projectedLine(UNCLAIMED_SOURCE, "cli_unclaimed")] : []),
              ...(requested.includes(OTHER) ? [projectedLine(OTHER, "cli_other_account")] : []),
            ];
            return { rows, rowCount: rows.length };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        }),
      },
    });
    const context = {
      tenantId: "tnt_synthetic",
      audit: { performedByUserId: "usr_synthetic", forAccountId: OWNER },
    } as never;

    return {
      memory,
      runtime,
      work,
      resetWork: () => {
        work.length = 0;
      },
      makeStreamUnreadableOnce: (ownerKey: string) => unreadableStreams.add(`checkout.cart-${ownerKey}`),
      seedClaim: async () =>
        runtime.commandHandler({
          streamId: `checkout.cart-${CLAIMED_SOURCE}`,
          context,
          command: { type: "ClaimCart", sourceOwnerKey: CLAIMED_SOURCE, accountId: OWNER as AccountId },
        }),
      guestApp: () => {
        const app = new Hono();
        app.route("/guest", createGuestCartRoutes(runtime));
        return app;
      },
      accountApp: (accountId: string) => buildApp({ actor: accountCartActor({ accountId }), services: runtime }),
    };
  }

  it("returns the existing empty guest cart payload for a claimed key, byte-equal to the no-key control", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();

    const claimed = await app.request("/guest/cart", {
      headers: { "x-checkout-anonymous-cart-id": CLAIMED_SOURCE },
    });
    const noKey = await app.request("/guest/cart");
    const claimedBody = await claimed.text();

    expect([claimed.status, noKey.status]).toEqual([200, 200]);
    expect(claimedBody).toBe(await noKey.text());
    expect(JSON.parse(claimedBody)).toMatchObject({
      items: [],
      count: 0,
      readiness: { loaded: { status: "blocked" } },
    });
  });

  it("still reads an unclaimed key by possession, so the claimed refusal is not a vacuous empty read", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();

    const response = await app.request("/guest/cart", {
      headers: { "x-checkout-anonymous-cart-id": UNCLAIMED_SOURCE },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      count: 1,
      items: [{ line_id: "cli_unclaimed" }],
    });
  });

  it("returns guest readiness for a claimed key structurally equal to valid unclaimed-empty readiness", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();

    const readiness = async (ownerKey: string) =>
      app.request("/guest/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": ownerKey },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      });

    const refused = await readiness(CLAIMED_SOURCE);
    // A key that never existed is the honest valid-unclaimed-and-empty control:
    // it holds no lines and carries no claim.
    const unclaimedEmpty = await readiness("anon_synthetic_absent");
    const refusedBody = await refused.text();

    expect([refused.status, unclaimedEmpty.status]).toEqual([200, 200]);
    expect(refusedBody).toBe(await unclaimedEmpty.text());
    const body = JSON.parse(refusedBody) as { readiness: { status: string; includedLineIds: readonly string[] } };
    expect(body.readiness.status).toBe("blocked");
    expect(body.readiness.includedLineIds).toEqual([]);
  });

  it("keeps the existing HTTP 400 for missing and malformed readiness headers", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();

    for (const headers of [
      {} as Record<string, string>,
      { "x-checkout-anonymous-cart-id": "" },
      { "x-checkout-anonymous-cart-id": "cart_synthetic_claimed" },
      { "x-checkout-anonymous-cart-id": "  " },
    ]) {
      const response = await app.request("/guest/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      });

      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("anonymous_cart_required");
    }
  });

  it("excludes a foreign claimed key from Account readiness and leaves only the acting Account cart", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.accountApp(OTHER);

    const readiness = async (headers: Record<string, string>) =>
      app.request(
        new Request("http://checkout.test/account/cart/readiness", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ attemptId: nextTestAttemptId() }),
        }),
      );

    const withForeignKey = await readiness({ "x-checkout-anonymous-cart-id": CLAIMED_SOURCE });
    const accountOnly = await readiness({});
    const accountOnlyBody = await accountOnly.text();

    expect([withForeignKey.status, accountOnly.status]).toEqual([200, 200]);
    // Identical to the Account-only snapshot: same included lines, same
    // snapshot id, and the same source revision -- so the presented key
    // contributed nothing at all, not merely no visible line.
    expect(await withForeignKey.text()).toBe(accountOnlyBody);
    const body = JSON.parse(accountOnlyBody) as { readiness: { includedLineIds: readonly string[] } };
    expect(body.readiness.includedLineIds).toEqual(["cli_other_account"]);
  });

  it("lets the claimant Account read the claimed source it owns", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();

    const authority = await harness.runtime.resolveCartSourceAuthority({
      actingOwnerKey: OWNER,
      presentedAnonymousCartId: CLAIMED_SOURCE,
    });
    const lines = await harness.runtime.listAuthorizedCartLines({
      accountId: OWNER,
      presentedAnonymousCartId: CLAIMED_SOURCE,
    });

    expect(authority).toEqual({ status: "accepted", acceptedVia: "account" });
    expect(lines.map((line) => line.line_id)).toEqual(["cli_claimed"]);
  });

  it("publishes no cart owner marker on any account or guest cart payload", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const guest = harness.guestApp();
    const account = harness.accountApp(OTHER);

    const guestBody = await (
      await guest.request("/guest/cart", { headers: { "x-checkout-anonymous-cart-id": UNCLAIMED_SOURCE } })
    ).text();
    const accountBody = await (
      await account.request(new Request("http://checkout.test/account/cart", { method: "GET" }))
    ).text();

    for (const body of [guestBody, accountBody]) {
      expect(body).not.toContain("buyer_account_id");
      expect(body).not.toContain("anon_raw_marker");
      expect(body).not.toContain(CLAIMED_SOURCE);
      expect(body).not.toContain(UNCLAIMED_SOURCE);
      // The cookie-clear classification is internal metadata for #5737 alone:
      // it is not a public response field and not an error code.
      expect(body).not.toContain("clearRetainedAnonymousCartCookie");
      expect(body).not.toContain("acceptedVia");
    }
    // Both payloads still carry real line detail, so the absence above is an
    // owner-field omission rather than an empty response.
    expect(JSON.parse(guestBody)).toMatchObject({
      items: [{ line_id: "cli_unclaimed", item_title: "Title cli_unclaimed" }],
    });
    expect(JSON.parse(accountBody)).toMatchObject({ items: [{ line_id: "cli_other_account" }] });
  });

  /**
   * Byte-equal responses are not enough on their own: a refusal that skipped
   * the projection read would still be distinguishable by the work performed.
   * These controls freeze every non-governing fact and vary only the presented
   * key's authority, then compare status, headers, body bytes and the ordered
   * I/O trace together.
   */
  const headerPairs = (response: Response) =>
    [...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).sort();

  it("performs identical read work for a refused claimed guest cart and a valid unclaimed-empty one", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();
    const read = async (ownerKey: string) => {
      harness.resetWork();
      const response = await app.request("/guest/cart", {
        headers: { "x-checkout-anonymous-cart-id": ownerKey },
      });
      return { response, body: await response.text(), work: [...harness.work] };
    };

    const refused = await read(CLAIMED_SOURCE);
    const unclaimedEmpty = await read("anon_synthetic_absent");

    expect(refused.work).toEqual(unclaimedEmpty.work);
    expect(refused.work).toEqual(["aggregate-read", "projection-query"]);
    expect(refused.response.status).toBe(unclaimedEmpty.response.status);
    expect(headerPairs(refused.response)).toEqual(headerPairs(unclaimedEmpty.response));
    expect(refused.body).toBe(unclaimedEmpty.body);
    expect(JSON.parse(refused.body)).toMatchObject({
      items: [],
      count: 0,
      readiness: { loaded: { status: "blocked" }, declined: { status: "blocked" } },
    });
  });

  it("performs identical read work for refused and valid unclaimed-empty guest readiness", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();
    const read = async (ownerKey: string) => {
      harness.resetWork();
      const response = await app.request("/guest/cart/readiness", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-checkout-anonymous-cart-id": ownerKey },
        body: JSON.stringify({ attemptId: nextTestAttemptId() }),
      });
      return { response, body: await response.text(), work: [...harness.work] };
    };

    const refused = await read(CLAIMED_SOURCE);
    const unclaimedEmpty = await read("anon_synthetic_absent");

    expect(refused.work).toEqual(unclaimedEmpty.work);
    expect(refused.work).toEqual(["aggregate-read", "projection-query"]);
    expect(refused.response.status).toBe(unclaimedEmpty.response.status);
    expect(headerPairs(refused.response)).toEqual(headerPairs(unclaimedEmpty.response));
    expect(refused.body).toBe(unclaimedEmpty.body);
  });

  it("keeps the unclaimed-nonempty positive control on the same read work, so equality is not vacuous", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();

    harness.resetWork();
    const response = await app.request("/guest/cart", {
      headers: { "x-checkout-anonymous-cart-id": UNCLAIMED_SOURCE },
    });
    const body = await response.text();

    // Same two reads as the refused control, and a real line comes back --
    // so the equal-work claim is about the work, not about doing none.
    expect(harness.work).toEqual(["aggregate-read", "projection-query"]);
    expect(response.status).toBe(200);
    expect(JSON.parse(body)).toMatchObject({ count: 1, items: [{ line_id: "cli_unclaimed" }] });
  });

  it("derives account and keyed guest readiness from their non-empty real-runtime cart lines", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();

    const guestResponse = await harness.guestApp().request("/guest/cart", {
      headers: { "x-checkout-anonymous-cart-id": UNCLAIMED_SOURCE },
    });
    const guestBody = (await guestResponse.json()) as {
      items: Parameters<typeof createCartReadinessRead>[0];
      readiness: unknown;
    };
    expect(guestBody.items).toHaveLength(1);
    expect(guestBody.readiness).toEqual(createCartReadinessRead(guestBody.items));
    expect(guestBody.readiness).toMatchObject({
      loaded: { linePresentations: [{ lineId: guestBody.items[0]!.line_id, reason: expect.any(String) }] },
      declined: { linePresentations: [{ lineId: guestBody.items[0]!.line_id, reason: expect.any(String) }] },
    });

    const accountResponse = await harness
      .accountApp(OTHER)
      .request(new Request("http://checkout.test/account/cart", { method: "GET" }));
    const accountBody = (await accountResponse.json()) as {
      items: Parameters<typeof createCartReadinessRead>[0];
      readiness: unknown;
    };
    expect(accountBody.items).toHaveLength(1);
    expect(accountBody.readiness).toEqual(createCartReadinessRead(accountBody.items));
    expect(accountBody.readiness).toMatchObject({
      loaded: { linePresentations: [{ lineId: accountBody.items[0]!.line_id, reason: expect.any(String) }] },
      declined: { linePresentations: [{ lineId: accountBody.items[0]!.line_id, reason: expect.any(String) }] },
    });
  });

  it("keeps an indeterminate guest read on the same work and response, and re-decides on retry", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();
    const read = async (ownerKey: string) => {
      harness.resetWork();
      const response = await app.request("/guest/cart", {
        headers: { "x-checkout-anonymous-cart-id": ownerKey },
      });
      return { response, body: await response.text(), work: [...harness.work] };
    };

    const unclaimedEmpty = await read("anon_synthetic_absent");
    harness.makeStreamUnreadableOnce(UNCLAIMED_SOURCE);
    const indeterminate = await read(UNCLAIMED_SOURCE);
    const retry = await read(UNCLAIMED_SOURCE);

    // A store failure is not a refusal and not an oracle: same status, headers,
    // body bytes and work as a valid unclaimed-empty read, nothing cached, and
    // the next attempt resolves the cart normally.
    expect(indeterminate.work).toEqual(unclaimedEmpty.work);
    expect(indeterminate.response.status).toBe(unclaimedEmpty.response.status);
    expect(headerPairs(indeterminate.response)).toEqual(headerPairs(unclaimedEmpty.response));
    expect(indeterminate.body).toBe(unclaimedEmpty.body);
    expect(indeterminate.body).not.toContain("clearRetainedAnonymousCartCookie");
    expect(JSON.parse(retry.body)).toMatchObject({ count: 1, items: [{ line_id: "cli_unclaimed" }] });
  });

  it("goes red against a bypass that skips the projection read once authority is refused", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();
    const app = harness.guestApp();

    harness.resetWork();
    await app.request("/guest/cart", { headers: { "x-checkout-anonymous-cart-id": CLAIMED_SOURCE } });
    const refusedWork = [...harness.work];
    // The mutant: short-circuit to [] the moment authority is not accepted.
    const shortCircuited = refusedWork.filter((entry) => entry !== "projection-query");

    expect(refusedWork).toContain("projection-query");
    expect(shortCircuited).not.toEqual(refusedWork);
  });

  it("would surface the claimed lines if the read authority guard were bypassed", async () => {
    const harness = claimedCartHarness();
    await harness.seedClaim();

    // The bypass mutant: read the same source through the raw union instead of
    // the authorized read. It returns the claimed line, which is exactly what
    // every guarded read above must never return.
    const bypassed = await harness.runtime.listCartLines(CLAIMED_SOURCE);
    const guarded = await harness.runtime.listAuthorizedCartLines({ accountId: CLAIMED_SOURCE });

    expect(bypassed.map((line) => line.line_id)).toEqual(["cli_claimed"]);
    expect(guarded).toEqual([]);
  });
});

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  appendFreshWriteToken,
  encodeFreshWriteReceipt,
} from "@chase-sets/http/responses";

const { mockCreateAccountPayment, mockCreatePaymentsRequestApiClient, mockGetCheckoutStatus } = vi.hoisted(() => {
  const mockCreateAccountPayment = vi.fn();
  const mockGetCheckoutStatus = vi.fn();
  return {
    mockCreateAccountPayment,
    mockGetCheckoutStatus,
    mockCreatePaymentsRequestApiClient: vi.fn(() => ({
      createAccountPayment: mockCreateAccountPayment,
      getCheckoutStatus: mockGetCheckoutStatus,
    })),
  };
});

const {
  mockCreateCheckoutReservation,
  mockCreateCheckoutReservations,
  mockReleaseCheckoutReservation,
  mockReadAttempt,
  mockCreateInventoryRequestApiClient,
} = vi.hoisted(() => {
  const mockCreateCheckoutReservation = vi.fn();
  // An Inventory of the release before answers 404, and Checkout then asks line by line.
  const mockCreateCheckoutReservations = vi.fn(
    async (_body: { checkoutSessionId: string; lines: readonly Record<string, unknown>[] }): Promise<unknown> => {
      throw Object.assign(new Error("API error 404"), { status: 404, body: null });
    },
  );
  const mockReleaseCheckoutReservation = vi.fn();
  const mockReadAttempt = vi.fn();
  return {
    mockCreateCheckoutReservation,
    mockCreateCheckoutReservations,
    mockReleaseCheckoutReservation,
    mockReadAttempt,
    mockCreateInventoryRequestApiClient: vi.fn((_request: Request, _options?: { mutationAttemptId?: string }) => ({
      createCheckoutReservation: mockCreateCheckoutReservation,
      createCheckoutReservations: mockCreateCheckoutReservations,
      releaseCheckoutReservation: mockReleaseCheckoutReservation,
      getMutationAttempt: mockReadAttempt,
    })),
  };
});

vi.mock("@chase-sets/payments/server", async () => {
  const actual = await vi.importActual<typeof import("@chase-sets/payments/server")>("@chase-sets/payments/server");

  return {
    ...actual,
    createPaymentsRequestApiClient: mockCreatePaymentsRequestApiClient,
    hasPaymentsFreshReadAfterWriteSource: (source: unknown) =>
      typeof source === "object" && source !== null && "commandReceipt" in source,
  };
});

const { mockBindGuestCheckoutContact, mockCreateInternalAuthRequestApiClient, mockGetGuestCheckoutContact } =
  vi.hoisted(() => {
    const mockBindGuestCheckoutContact = vi.fn();
    const mockGetGuestCheckoutContact = vi.fn();
    return {
      mockBindGuestCheckoutContact,
      mockGetGuestCheckoutContact,
      mockCreateInternalAuthRequestApiClient: vi.fn((_request: Request) => ({
        bindGuestCheckoutContact: mockBindGuestCheckoutContact,
        getGuestCheckoutContact: mockGetGuestCheckoutContact,
      })),
    };
  });

vi.mock("@chase-sets/auth/server", () => ({
  createInternalAuthRequestApiClient: mockCreateInternalAuthRequestApiClient,
}));

vi.mock("@chase-sets/ordering/server", () => ({
  createOrderingRequestApiClient: vi.fn(),
}));

vi.mock("@chase-sets/inventory/server", () => ({
  CHECKOUT_RESERVATIONS_PER_REQUEST: 50,
  createInventoryRequestApiClient: mockCreateInventoryRequestApiClient,
  inventoryMutationAttemptFromSource: (source: string, operation: string) => `iat_${source}/${operation}`,
}));

vi.mock("@chase-sets/marketplace/server", () => ({
  createMarketplaceRequestApiClient: vi.fn(),
  MarketplaceApiError: class MarketplaceApiError extends Error {
    status = 400;
    body: unknown = null;
  },
}));

import {
  bindGuestContactThroughAuth,
  createCheckoutInventoryReservations,
  createCheckoutPaymentThroughPayments,
  readGuestContactAuthorityThroughAuth,
  releaseCheckoutInventoryReservations,
  requiresBoundGuestContact,
  type CheckoutInventoryReservation,
} from "./checkout-confirmation";
import type { CheckoutSessionRow } from "../../features/sessions/read-model/queries";

function paymentsApiError(status: number, code: string, message: string) {
  return Object.assign(new Error(message), {
    status,
    body: {
      error: {
        code,
        message,
      },
    },
  });
}

describe("checkout confirmation request support", () => {
  it("issue-7169-ac2 preserves the opaque line attempt before Checkout saves a response", async () => {
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [],
    });
    mockCreateCheckoutReservation.mockResolvedValue(checkoutHold({ holdId: "hld_first" }));
    await holdRecordedPreview(session);
    await holdRecordedPreview(session);
    const attempts = mockCreateInventoryRequestApiClient.mock.calls
      .map((call) => call[1]?.mutationAttemptId)
      .filter(Boolean);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
  });

  it("issue-7169-ac9 reads the exact receipt after response loss without another write", async () => {
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [],
    });
    const first = checkoutHold({ holdId: "hld_first" });
    mockCreateCheckoutReservation.mockRejectedValue(new TypeError("response lost"));
    mockReadAttempt.mockResolvedValue({ version: 1, family: "hold-create", result: first });
    expect(await holdRecordedPreview(session)).toEqual({
      reservations: [first],
      ended: [],
      unavailableLines: [],
    });
    expect(mockCreateCheckoutReservation).toHaveBeenCalledTimes(1);
    expect(mockReadAttempt).toHaveBeenCalledTimes(1);
  });

  it("releases with the resolved session ID and no body seller", async () => {
    const reservation = {
      holdId: "hld_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      lineKey: "cli_1",
      quantity: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      extensionCount: 0,
      status: "active" as const,
    };
    const request = new Request("https://checkout.test");
    const actual = await vi.importActual<typeof import("@chase-sets/inventory/server")>("@chase-sets/inventory/server");
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ ...reservation, status: "released" }), {
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetch);
    mockReleaseCheckoutReservation.mockImplementationOnce(
      actual.createInventoryRequestApiClient(request, { mutationAttemptId: "attempt_1" }).releaseCheckoutReservation,
    );
    const released = await releaseCheckoutInventoryReservations(
      request,
      checkoutSessionForReservationTests({
        session_id: "chk_resolved",
        checkout_reservations: [reservation, { ...reservation, holdId: "hld_inactive", status: "released" }],
      }),
    );
    expect(mockCreateInventoryRequestApiClient).toHaveBeenCalledWith(
      request,
      expect.objectContaining({ mutationAttemptId: expect.any(String) }),
    );
    expect(mockReleaseCheckoutReservation).toHaveBeenCalledExactlyOnceWith("hld_1", {
      checkoutSessionId: "chk_resolved",
      lineKey: "cli_1",
    });
    expect(released).toEqual([{ ...reservation, status: "released" }]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("/api/inventory/checkout-reservations/hld_1/release"),
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      checkoutSessionId: "chk_resolved",
      lineKey: "cli_1",
    });
  });

  it("replays a stale release under the same Inventory mutation attempt so a repeat cannot release twice", async () => {
    const reservation = {
      holdId: "hld_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      lineKey: "cli_1",
      quantity: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      extensionCount: 0,
      status: "active" as const,
    };
    mockReleaseCheckoutReservation.mockResolvedValue({ ...reservation, status: "released" });
    const session = checkoutSessionForReservationTests({
      session_id: "chk_repeat",
      checkout_reservations: [reservation],
    });

    await releaseCheckoutInventoryReservations(new Request("https://checkout.test"), session);
    await releaseCheckoutInventoryReservations(new Request("https://checkout.test"), session);

    const attemptIds = mockCreateInventoryRequestApiClient.mock.calls.map(
      (call) => (call[1] as { mutationAttemptId: string }).mutationAttemptId,
    );
    expect(attemptIds).toHaveLength(2);
    expect(new Set(attemptIds).size).toBe(1);
  });

  it("looks a release up after a 500, and calls a hold released only when Inventory says so", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const reservation = checkoutHold();
    const session = checkoutSessionForReservationTests({ checkout_reservations: [reservation] });
    const release = () => releaseCheckoutInventoryReservations(new Request("https://checkout.test"), session);
    const answers = (status: number) =>
      mockReleaseCheckoutReservation.mockRejectedValue(
        Object.assign(new Error(`API error ${status}`), { status, body: { error: { code: "said" } } }),
      );

    answers(500);
    mockReadAttempt.mockResolvedValueOnce({
      family: "hold-release",
      result: { ...reservation, status: "released" },
    });
    await expect(release()).resolves.toMatchObject([{ holdId: reservation.holdId, status: "released" }]);

    mockReadAttempt.mockResolvedValueOnce(null);
    await expect(release()).rejects.toThrow("Try again in a moment.");
    expect(mockReadAttempt).toHaveBeenCalledTimes(2);

    answers(409);
    await expect(release()).rejects.toMatchObject({ status: 409 });
    expect(mockReadAttempt).toHaveBeenCalledTimes(2);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.clearAllMocks();
    mockCreateAccountPayment.mockReset();
    mockGetCheckoutStatus.mockReset();
    mockCreatePaymentsRequestApiClient.mockClear();
    mockCreateCheckoutReservation.mockReset();
    mockReleaseCheckoutReservation.mockReset();
    mockReadAttempt.mockReset();
    mockCreateInventoryRequestApiClient.mockClear();
  });

  it("sends a stable checkout source reference so payment retries reuse the existing payment", async () => {
    mockCreateAccountPayment.mockResolvedValue({ payment_id: "pay_existing" });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");

    const payment = await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1", "ord_2"],
      "4.00",
      "saved-card",
      " quote_1 ",
      "inst_1",
      true,
      "/account/payments/:paymentId",
    );

    expect(payment).toEqual({ payment_id: "pay_existing" });
    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledWith(request);
    expect(mockCreateAccountPayment).toHaveBeenCalledWith({
      orderIds: ["ord_1", "ord_2"],
      sourceContext: "checkout",
      sourceReferenceId: "chk_1",
      requestedBalanceCreditAmount: "4.00",
      paymentMethodCategory: "saved-card",
      marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
      savedCheckoutInstrumentId: "inst_1",
      savePaymentMethodForFuture: true,
      returnUrlPath: "/account/payments/:paymentId",
      agenticPayment: undefined,
    });
  });

  it("surfaces the Payments single-flight result as the existing checkout payment", async () => {
    mockCreateAccountPayment.mockResolvedValue({
      payment_id: "pay_existing",
      status: "pending-confirmation",
      source_context: "checkout",
      source_reference_id: "chk_1",
    });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");

    const payment = await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
    );

    expect(payment).toEqual({
      payment_id: "pay_existing",
      status: "pending-confirmation",
      source_context: "checkout",
      source_reference_id: "chk_1",
    });
    expect(mockCreateAccountPayment).toHaveBeenCalledTimes(1);
  });

  it("retries existing-order payment creation when freshness metadata is missing and order input is still pending", async () => {
    mockCreateAccountPayment
      .mockRejectedValueOnce(
        paymentsApiError(
          400,
          "order_not_payment_ready",
          "Order ord_1 is not eligible for payment in status pending-reservation.",
        ),
      )
      .mockResolvedValue({ payment_id: "pay_retry_without_source" });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");

    const payment = await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      undefined,
      { maxAttempts: 2, delayMs: 0 },
    );

    expect(payment).toEqual({ payment_id: "pay_retry_without_source" });
    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledWith(request);
    expect(mockGetCheckoutStatus).not.toHaveBeenCalled();
    expect(mockCreateAccountPayment).toHaveBeenCalledTimes(2);
  });

  it("fresh-reads Payments checkout status before payment creation after same-request order creation", async () => {
    mockGetCheckoutStatus.mockResolvedValue({ orderIds: ["ord_1"] });
    mockCreateAccountPayment.mockResolvedValue({ payment_id: "pay_fresh" });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");
    const orderCreationWriteResult = {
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
    };

    await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      orderCreationWriteResult,
    );

    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledTimes(1);
    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledWith(request, {
      afterWriteSource: orderCreationWriteResult,
    });
    expect(mockGetCheckoutStatus).toHaveBeenCalledWith({
      orderIds: ["ord_1"],
      requestedBalanceCreditAmount: null,
      paymentMethodCategory: "card",
    });
    expect(mockGetCheckoutStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateAccountPayment.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("retries payment start when the same-request order input is still reservation-pending", async () => {
    mockGetCheckoutStatus
      .mockRejectedValueOnce(
        paymentsApiError(
          400,
          "order_not_payment_ready",
          "Order ord_1 is not eligible for payment in status pending-reservation.",
        ),
      )
      .mockResolvedValue({ orderIds: ["ord_1"] });
    mockCreateAccountPayment.mockResolvedValue({ payment_id: "pay_fresh" });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");
    const orderCreationWriteResult = {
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
    };

    await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      orderCreationWriteResult,
      { maxAttempts: 2, delayMs: 0 },
    );

    expect(mockGetCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(mockCreateAccountPayment).toHaveBeenCalledTimes(1);
  });

  it("covers the chained reservation handoff before surfacing payment-start recovery", async () => {
    vi.useFakeTimers();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      mockGetCheckoutStatus.mockRejectedValueOnce(
        paymentsApiError(
          400,
          "order_not_payment_ready",
          "Order ord_1 is not eligible for payment in status pending-reservation.",
        ),
      );
    }
    mockGetCheckoutStatus.mockResolvedValue({ orderIds: ["ord_1"] });
    mockCreateAccountPayment.mockResolvedValue({ payment_id: "pay_ready" });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");
    const orderCreationWriteResult = {
      commandReceipt: {
        commitEventIds: ["evt_order_created"],
        commitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      },
    };

    const paymentPromise = createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      orderCreationWriteResult,
    );
    await vi.runAllTimersAsync();

    await expect(paymentPromise).resolves.toEqual({ payment_id: "pay_ready" });
    expect(mockGetCheckoutStatus).toHaveBeenCalledTimes(9);
    expect(mockCreateAccountPayment).toHaveBeenCalledTimes(1);
  });

  it("retries payment creation when Payments catches a pending order input after the status read", async () => {
    mockGetCheckoutStatus.mockResolvedValue({ orderIds: ["ord_1"] });
    mockCreateAccountPayment
      .mockRejectedValueOnce(
        paymentsApiError(
          400,
          "order_not_payment_ready",
          "Order ord_1 is not eligible for payment in status pending-reservation.",
        ),
      )
      .mockResolvedValue({ payment_id: "pay_retry" });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm");
    const orderCreationWriteResult = {
      commandReceipt: {
        commitEventIds: ["evt_order_created"],
        commitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      },
    };

    const payment = await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
      null,
      orderCreationWriteResult,
      { maxAttempts: 2, delayMs: 0 },
    );

    expect(payment).toEqual({ payment_id: "pay_retry" });
    expect(mockGetCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(mockCreateAccountPayment).toHaveBeenCalledTimes(2);
  });

  it("fresh-reads Payments checkout status before payment creation when retry request carries afterWrite", async () => {
    mockGetCheckoutStatus.mockResolvedValue({ orderIds: ["ord_1"] });
    mockCreateAccountPayment.mockResolvedValue({ payment_id: "pay_retry" });
    const request = new Request(
      `https://checkout.test${appendFreshWriteToken(
        "/account/checkout-sessions/chk_1/confirm",
        {
          commitPositions: [
            {
              sourceContextName: "ordering",
              maxGlobalPosition: "42",
              eventIds: ["evt_order_created"],
            },
          ],
          commitEventIds: ["evt_order_created"],
        },
        Date.now(),
      )}`,
    );

    await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
    );

    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledTimes(1);
    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledWith(request);
    expect(mockGetCheckoutStatus).toHaveBeenCalledWith({
      orderIds: ["ord_1"],
      requestedBalanceCreditAmount: null,
      paymentMethodCategory: "card",
    });
    expect(mockGetCheckoutStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateAccountPayment.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("forwards header-carried retry freshness to Payments checkout status", async () => {
    mockGetCheckoutStatus.mockResolvedValue({ orderIds: ["ord_1"] });
    mockCreateAccountPayment.mockResolvedValue({ payment_id: "pay_retry" });
    const encodedReceipt = encodeFreshWriteReceipt({
      observedAtMs: Date.now(),
      sources: [
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
    });
    const request = new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm", {
      headers: {
        [CHASE_SETS_READ_AFTER_WRITE_HEADER]: encodedReceipt,
        [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: "checkout",
      },
    });

    await createCheckoutPaymentThroughPayments(
      request,
      "chk_1",
      ["ord_1"],
      null,
      "card",
      "quote_1",
      null,
      false,
      "/account/payments/:paymentId",
    );

    expect(mockCreatePaymentsRequestApiClient).toHaveBeenCalledTimes(1);
    const paymentsApiClientCalls = mockCreatePaymentsRequestApiClient.mock.calls as unknown as Array<
      [Request, { headers?: HeadersInit }?]
    >;
    const options = paymentsApiClientCalls[0]?.[1];
    const headers = new Headers(options?.headers);
    expect(headers.get(CHASE_SETS_READ_AFTER_WRITE_HEADER)).toBe(encodedReceipt);
    expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("payments");
    expect(mockGetCheckoutStatus).toHaveBeenCalledWith({
      orderIds: ["ord_1"],
      requestedBalanceCreditAmount: null,
      paymentMethodCategory: "card",
    });
    expect(mockGetCheckoutStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateAccountPayment.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
  });

  it("reuses current checkout inventory reservations already recorded on the session", async () => {
    const reservation = {
      holdId: "hld_existing",
      lineKey: "cli_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      extensionCount: 0,
      status: "active" as const,
    };
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [reservation],
    });

    const result = await holdRecordedPreview(session);

    expect(result).toEqual({ reservations: [reservation], ended: [], unavailableLines: [] });
    expect(mockCreateInventoryRequestApiClient).not.toHaveBeenCalled();
    expect(mockCreateCheckoutReservation).not.toHaveBeenCalled();
  });

  it("holds an item once for all its units when their fees split it over several lines", async () => {
    mockCreateCheckoutReservation.mockResolvedValue(checkoutHold({ holdId: "hld_both" }));
    const split = checkoutReservationPreviewLine("cli_1");
    const result = await holdRecordedPreview(
      checkoutSessionForReservationTests({
        fulfillment_preview_snapshot: checkoutReservationPreview([
          split,
          checkoutReservationPreviewLine("cli_2", { inventoryItemId: "inv_2" }),
          split,
        ]),
      }),
    );

    expect(result.reservations).toHaveLength(2);
    expect(
      mockCreateCheckoutReservation.mock.calls.map(([input]) => [input.lineKey, input.inventoryItemId, input.quantity]),
    ).toEqual([
      ["cli_1", "inv_1", 2],
      ["cli_2", "inv_2", 1],
    ]);
  });

  it("collects unavailable checkout reservation lines without dropping successful holds", async () => {
    const reservation = {
      holdId: "hld_created",
      lineKey: "cli_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      extensionCount: 0,
      status: "active" as const,
    };
    mockCreateCheckoutReservation.mockResolvedValueOnce(reservation).mockRejectedValueOnce(
      Object.assign(new Error("Holds cannot exceed the available quantity for an inventory item."), {
        status: 409,
        body: {
          error: {
            code: "checkout_reservation_unavailable",
            message: "Holds cannot exceed the available quantity for an inventory item.",
          },
        },
      }),
    );

    const result = await holdRecordedPreview(checkoutSessionForReservationTests());

    expect(result).toEqual({
      reservations: [reservation],
      ended: [],
      unavailableLines: [
        {
          lineKey: "cli_2",
          sellerAccountId: "acc_second_seller",
          inventoryItemId: "inv_2",
          catalogItemId: "cat_blastoise",
          productId: "prod_blastoise",
          itemTitle: "Blastoise",
          productSummary: "Raw",
          quantity: 1,
          reason: "reserved-by-another-buyer",
        },
      ],
    });
    expect(mockCreateCheckoutReservation).toHaveBeenNthCalledWith(1, {
      checkoutSessionId: "chk_1",
      lineKey: "cli_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      reservationAttempt: 1,
    });
    expect(mockCreateCheckoutReservation).toHaveBeenNthCalledWith(2, {
      checkoutSessionId: "chk_1",
      lineKey: "cli_2",
      sellerAccountId: "acc_second_seller",
      inventoryItemId: "inv_2",
      quantity: 1,
      reservationAttempt: 1,
    });
  });

  it("does not reuse elapsed checkout reservations when reserving again", async () => {
    mockCreateCheckoutReservation.mockResolvedValue({
      holdId: "hld_second_attempt",
      lineKey: "cli_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: "2099-01-01T00:00:00.000Z",
      extensionCount: 0,
      status: "active",
    });
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [
        {
          holdId: "hld_elapsed",
          lineKey: "cli_1",
          sellerAccountId: "acc_seller",
          inventoryItemId: "inv_1",
          quantity: 1,
          expiresAt: "2000-01-01T00:00:00.000Z",
          extensionCount: 0,
          status: "active",
        },
      ],
    });

    await holdRecordedPreview(session);

    expect(mockCreateCheckoutReservation).toHaveBeenCalledWith(
      expect.objectContaining({
        checkoutSessionId: "chk_1",
        lineKey: "cli_1",
        reservationAttempt: 2,
      }),
    );
  });

  it("releases a hold for another quantity before it holds the right one", async () => {
    mockReleaseCheckoutReservation.mockResolvedValue({ status: "released" });
    mockCreateCheckoutReservation.mockResolvedValue(checkoutHold({ holdId: "hld_one" }));
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [checkoutHold({ holdId: "hld_two", quantity: 2 })],
    });

    const result = await holdRecordedPreview(session);

    expect(result.reservations.map((hold) => hold.holdId)).toEqual(["hld_one"]);
    expect(mockReleaseCheckoutReservation.mock.calls.map(([holdId]) => holdId)).toEqual(["hld_two"]);
    expect(mockReleaseCheckoutReservation.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateCheckoutReservation.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("releases the hold of a line that is no longer ordered", async () => {
    mockReleaseCheckoutReservation.mockResolvedValue({ status: "released" });
    const kept = checkoutHold({ holdId: "hld_kept" });
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [
        kept,
        checkoutHold({ holdId: "hld_removed", lineKey: "cli_2", inventoryItemId: "inv_2" }),
      ],
    });

    expect(await holdRecordedPreview(session)).toEqual({
      reservations: [kept],
      ended: [checkoutHold({ holdId: "hld_removed", lineKey: "cli_2", inventoryItemId: "inv_2", status: "released" })],
      unavailableLines: [],
    });
    expect(mockReleaseCheckoutReservation.mock.calls.map(([holdId]) => holdId)).toEqual(["hld_removed"]);
    expect(mockCreateCheckoutReservation).not.toHaveBeenCalled();
  });

  it("says what became of earlier holds when nothing takes their place", async () => {
    mockReleaseCheckoutReservation.mockResolvedValue({ status: "released" });
    mockCreateCheckoutReservation.mockRejectedValue(
      Object.assign(new Error("None left."), {
        status: 409,
        body: { error: { code: "checkout_reservation_unavailable", message: "None left." } },
      }),
    );
    const session = checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      checkout_reservations: [
        checkoutHold({ holdId: "hld_lapsed", expiresAt: "2000-01-01T00:00:00.000Z" }),
        checkoutHold({ holdId: "hld_two", quantity: 2 }),
      ],
    });

    const result = await holdRecordedPreview(session);

    expect(result.reservations).toEqual([]);
    expect(result.unavailableLines).toHaveLength(1);
    expect(result.ended.map(({ holdId, status }) => [holdId, status])).toEqual([
      ["hld_lapsed", "expired"],
      ["hld_two", "released"],
    ]);
  });

  it("follows the receipt of a lapsed hold with a new hold", async () => {
    // The first confirm placed a hold and never saved it. The buyer came back after its time was up.
    mockCreateCheckoutReservation
      .mockResolvedValueOnce(checkoutHold({ holdId: "hld_lapsed", expiresAt: "2000-01-01T00:00:00.000Z" }))
      .mockResolvedValueOnce(checkoutHold({ holdId: "hld_next" }));

    const result = await holdRecordedPreview(
      checkoutSessionForReservationTests({
        fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      }),
    );

    expect(result.reservations.map((hold) => hold.holdId)).toEqual(["hld_next"]);
    expect(mockCreateCheckoutReservation.mock.calls.map(([input]) => input.reservationAttempt)).toEqual([1, 2]);
    const attempts = mockCreateInventoryRequestApiClient.mock.calls.map((call) => call[1]?.mutationAttemptId);
    expect(new Set(attempts).size).toBe(2);
  });

  it("gives up when every answer is about a hold that has ended", async () => {
    mockCreateCheckoutReservation.mockResolvedValue(checkoutHold({ status: "released" }));

    const result = await holdRecordedPreview(
      checkoutSessionForReservationTests({
        fulfillment_preview_snapshot: checkoutReservationPreview([checkoutReservationPreviewLine("cli_1")]),
      }),
    );

    expect(result).toMatchObject({
      reservations: [],
      failure: { error: expect.objectContaining({ message: expect.stringContaining("Nothing was ordered.") }) },
    });
    expect(mockCreateCheckoutReservation).toHaveBeenCalledTimes(5);
  });

  it("says which holds stand when a later line fails", async () => {
    const kept = checkoutHold({ holdId: "hld_kept", lineKey: "cli_3", inventoryItemId: "inv_3" });
    const refused = Object.assign(new Error("Refused."), { status: 400, body: { error: { code: "bad_request" } } });
    mockCreateCheckoutReservation
      .mockResolvedValueOnce(checkoutHold({ holdId: "hld_placed" }))
      .mockRejectedValueOnce(refused);

    const result = await holdRecordedPreview(
      checkoutSessionForReservationTests({
        fulfillment_preview_snapshot: checkoutReservationPreview([
          checkoutReservationPreviewLine("cli_1"),
          checkoutReservationPreviewLine("cli_2", { inventoryItemId: "inv_2" }),
          checkoutReservationPreviewLine("cli_3", { inventoryItemId: "inv_3" }),
        ]),
        checkout_reservations: [kept],
      }),
    );

    expect(result.failure).toEqual({ error: refused });
    expect(result.reservations.map((hold) => hold.holdId).sort()).toEqual(["hld_kept", "hld_placed"]);
  });
});

describe("holding many lines at a time", () => {
  type Asked = { lineKey: string; mutationAttemptId: string; reservationAttempt: number };
  type Answer = { outcome: string; reservation?: unknown; error?: unknown };
  const unavailable = Object.assign(new Error("None left."), {
    status: 409,
    body: { error: { code: "checkout_reservation_unavailable", message: "None left." } },
  });
  const held = (line: Asked, overrides: Partial<CheckoutInventoryReservation> = {}): Answer => ({
    outcome: "held",
    reservation: checkoutHold({ holdId: `hld_${line.lineKey}`, lineKey: line.lineKey, ...overrides }),
  });
  const cart = (count: number) =>
    checkoutSessionForReservationTests({
      fulfillment_preview_snapshot: checkoutReservationPreview(
        Array.from({ length: count }, (_, n) =>
          checkoutReservationPreviewLine(`cli_${n}`, { inventoryItemId: `inv_${n}` }),
        ),
      ),
    });
  /** Answers each request with the next of these, and the last one for all that follow. */
  function answering(...answers: ((lines: readonly Asked[]) => unknown)[]) {
    const asked: string[][] = [];
    mockCreateCheckoutReservations.mockImplementation(async ({ checkoutSessionId, lines }) => {
      expect(checkoutSessionId).toBe("chk_1");
      asked.push(lines.map((line) => String(line.lineKey)));
      return answers[Math.min(asked.length, answers.length) - 1]!(lines as unknown as Asked[]);
    });
    return asked;
  }

  afterEach(() => {
    mockCreateCheckoutReservations.mockReset();
    mockCreateCheckoutReservation.mockReset();
    mockReadAttempt.mockReset();
  });

  it("asks for 50 lines in a request, and only for lines without a hold", async () => {
    const asked = answering((lines) => lines.map((line) => held(line)));
    const session = cart(121);
    const kept = checkoutHold({ holdId: "hld_kept", lineKey: "cli_3", inventoryItemId: "inv_3" });

    const result = await holdRecordedPreview({ ...session, checkout_reservations: [kept] });

    expect(asked.map((lines) => lines.length)).toEqual([50, 50, 20]);
    expect(asked.flat()).not.toContain("cli_3");
    expect(result.reservations.map((hold) => hold.lineKey)).toEqual(Array.from({ length: 121 }, (_, n) => `cli_${n}`));
    expect(result.reservations[3]).toBe(kept);
    expect(result).toMatchObject({ unavailableLines: [] });
    expect(result.failure).toBeUndefined();
    expect(mockCreateCheckoutReservation).not.toHaveBeenCalled();
  });

  it("asks again for lines Inventory had no time for, and reports them neither held nor refused", async () => {
    const asked = answering(
      ([first]) => [held(first!), { outcome: "not-tried" }, { outcome: "not-tried" }, { outcome: "not-tried" }],
      ([first, second]) => [
        held(first!),
        { outcome: "refused", error: unavailable },
        ...(second ? [{ outcome: "not-tried" }] : []),
      ],
    );
    mockCreateCheckoutReservation.mockImplementation(async (line: Asked) => held(line).reservation);

    const result = await holdRecordedPreview(cart(4));

    expect(asked).toEqual([
      ["cli_0", "cli_1", "cli_2", "cli_3"],
      ["cli_1", "cli_2", "cli_3"],
    ]);
    expect(result.reservations.map((hold) => hold.lineKey)).toEqual(["cli_0", "cli_1", "cli_3"]);
    expect(result.unavailableLines.map((line) => line.lineKey)).toEqual(["cli_2"]);
    expect(result.failure).toBeUndefined();
  });

  it("counts a line that was not tried as neither held nor refused when a line before it fails", async () => {
    const refused = Object.assign(new Error("Refused."), {
      status: 409,
      body: { error: { code: "validation_failed" } },
    });
    answering(([first]) => [held(first!), { outcome: "refused", error: refused }, { outcome: "not-tried" }]);

    const result = await holdRecordedPreview(cart(3));

    expect(result.reservations.map((hold) => hold.lineKey)).toEqual(["cli_0"]);
    expect(result.unavailableLines).toEqual([]);
    expect(result.failure).toEqual({ error: refused });
  });

  it.each([
    ["an answer lost on the way", new TypeError("fetch failed")],
    ["a request that ran out of time", new DOMException("The operation timed out.", "TimeoutError")],
    ["a server that failed", Object.assign(new Error("Bad gateway"), { status: 502, body: null })],
  ])("sends the same attempts once more after %s", async (_name, error) => {
    const attempts: string[][] = [];
    const note = (lines: readonly Asked[]) => attempts.push(lines.map((line) => line.mutationAttemptId));
    answering(
      (lines) => {
        note(lines);
        throw error;
      },
      (lines) => {
        note(lines);
        return lines.map((line) => held(line));
      },
    );

    const result = await holdRecordedPreview(cart(3));

    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toEqual(attempts[0]);
    expect(new Set(attempts[0]).size).toBe(3);
    expect(result.reservations).toHaveLength(3);
    expect(result.failure).toBeUndefined();
  });

  it("stops when a second answer is lost, and keeps the holds it knows of", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const asked = answering(
      (lines) => lines.map((line) => held(line)),
      () => {
        throw new TypeError("fetch failed");
      },
    );

    const result = await holdRecordedPreview(cart(60));

    expect(asked).toHaveLength(3);
    expect(result.reservations).toHaveLength(50);
    expect(result.unavailableLines).toEqual([]);
    expect(result.failure).toEqual({
      error: expect.objectContaining({ message: expect.stringContaining("Nothing was ordered.") }),
    });
    vi.restoreAllMocks();
  });

  it("records what a request held whose answers were both lost", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let lines: readonly Asked[] = [];
    answering((asked) => {
      lines = asked;
      throw new TypeError("fetch failed");
    });
    mockReadAttempt.mockImplementation(async (attemptId: string) => {
      const line = lines.find((asked) => asked.mutationAttemptId === attemptId)!;
      if (line.lineKey === "cli_1") return null;
      return { family: "hold-create", result: held(line).reservation };
    });

    const result = await holdRecordedPreview(cart(3));

    expect(result.reservations.map((hold) => hold.lineKey)).toEqual(["cli_0", "cli_2"]);
    expect(result.unavailableLines).toEqual([]);
    expect(result.failure).toBeDefined();
    vi.restoreAllMocks();
  });

  it.each(["unconfirmed", "refused"])("records what a lost answer held when the repeat is %s", async (outcome) => {
    let lines: readonly Asked[] = [];
    answering(
      (asked) => {
        lines = asked;
        throw new TypeError("fetch failed");
      },
      () => [{ outcome, error: new Error("Refused.") }, { outcome: "not-tried" }, { outcome: "not-tried" }],
    );
    mockReadAttempt.mockImplementation(async (attemptId: string) => ({
      family: "hold-create",
      result: held(lines.find((asked) => asked.mutationAttemptId === attemptId)!).reservation,
    }));

    const result = await holdRecordedPreview(cart(3));

    expect(result.reservations.map((hold) => hold.lineKey)).toEqual(["cli_0", "cli_1", "cli_2"]);
    expect(result.failure).toBeDefined();
  });

  it("asks once more for a line Inventory could not tell about, and never calls it refused", async () => {
    const unknown = ([first, ...rest]: readonly Asked[]) => [
      held(first!),
      ...rest.map((_line, n) => ({ outcome: n === 0 ? "unconfirmed" : "not-tried" })),
    ];
    const asked = answering(unknown, (lines) => lines.map((line) => held(line)));
    const found = await holdRecordedPreview(cart(3));
    expect(asked).toEqual([
      ["cli_0", "cli_1", "cli_2"],
      ["cli_1", "cli_2"],
    ]);
    expect(found.reservations).toHaveLength(3);
    expect(found.failure).toBeUndefined();

    const again = answering(unknown, ([first, ...rest]) => [
      { outcome: "unconfirmed" },
      ...[first, ...rest].slice(1).map(() => ({ outcome: "not-tried" })),
    ]);
    mockReadAttempt.mockResolvedValue(null);
    const lost = await holdRecordedPreview(cart(3));
    expect(again).toHaveLength(2);
    expect(lost.reservations.map((hold) => hold.lineKey)).toEqual(["cli_0"]);
    expect(lost.unavailableLines).toEqual([]);
    expect(lost.failure).toBeDefined();
  });

  it("does not ask forever when Inventory tries nothing", async () => {
    const asked = answering((lines) => lines.map(() => ({ outcome: "not-tried" })));

    const result = await holdRecordedPreview(cart(3));

    expect(asked).toHaveLength(1);
    expect(result).toMatchObject({ reservations: [], unavailableLines: [], failure: {} });
  });

  it("follows the receipt of a lapsed hold with a new attempt", async () => {
    const seen: Asked[][] = [];
    answering(
      (lines) => {
        seen.push([...lines]);
        return [
          held(lines[0]!, { holdId: "hld_lapsed", expiresAt: "2000-01-01T00:00:00.000Z" }),
          held(lines[1]!),
          { outcome: "not-tried" },
        ];
      },
      (lines) => {
        seen.push([...lines]);
        return lines.map((line) => held(line, { holdId: `hld_next_${line.lineKey}` }));
      },
    );

    const result = await holdRecordedPreview(cart(3));

    expect(seen[1]!.map((line) => [line.lineKey, line.reservationAttempt])).toEqual([
      ["cli_0", 2],
      ["cli_2", 1],
    ]);
    expect(seen[1]![0]!.mutationAttemptId).not.toBe(seen[0]![0]!.mutationAttemptId);
    expect(result.reservations.map((hold) => hold.holdId)).toEqual(["hld_next_cli_0", "hld_cli_1", "hld_next_cli_2"]);
  });

  it("asks an older Inventory line by line, under the attempts a batch would name", async () => {
    let batched: string[] = [];
    answering((lines) => {
      batched = lines.map((line) => line.mutationAttemptId);
      throw Object.assign(new Error("API error 404"), { status: 404, body: null });
    });
    mockCreateInventoryRequestApiClient.mockClear();
    mockCreateCheckoutReservation.mockImplementation(async (line: Asked) => held(line).reservation);

    const result = await holdRecordedPreview(cart(3));

    expect(result.reservations).toHaveLength(3);
    expect(mockCreateCheckoutReservations).toHaveBeenCalledTimes(1);
    expect(mockCreateInventoryRequestApiClient.mock.calls.flatMap((call) => call[1]?.mutationAttemptId ?? [])).toEqual(
      batched,
    );
  });
});

function holdRecordedPreview(session: CheckoutSessionRow) {
  const preview = session.fulfillment_preview_snapshot;
  if (!preview) throw new Error("This session has no recorded preview.");
  return createCheckoutInventoryReservations(new Request("https://checkout.test"), session, preview);
}

function checkoutHold(overrides: Partial<CheckoutInventoryReservation> = {}): CheckoutInventoryReservation {
  return {
    holdId: "hld_1",
    lineKey: "cli_1",
    sellerAccountId: "acc_seller",
    inventoryItemId: "inv_1",
    quantity: 1,
    expiresAt: "2099-01-01T00:00:00.000Z",
    extensionCount: 0,
    status: "active",
    ...overrides,
  };
}

function checkoutSessionForReservationTests(overrides: Partial<CheckoutSessionRow> = {}): CheckoutSessionRow {
  return {
    session_id: "chk_1",
    buyer_account_id: "acc_buyer",
    source_type: "cart",
    optimization_goal: "lowest-total",
    fulfillment_preview_revision: "preview_1",
    fulfillment_preview_snapshot: checkoutReservationPreview([
      checkoutReservationPreviewLine("cli_1"),
      checkoutReservationPreviewLine("cli_2", {
        sellerAccountId: "acc_second_seller",
        inventoryItemId: "inv_2",
        catalogItemId: "cat_blastoise",
        productId: "prod_blastoise",
        itemTitle: "Blastoise",
      }),
    ]),
    shipping_option: "standard",
    shipping_address_id: null,
    shipping_address: null,
    lines: [],
    order_ids: [],
    order_write_commit_positions: [],
    checkout_reservations: [],
    payment_id: null,
    submitted_offer_id: null,
    handoff_expires_at: null,
    created_at: "2026-04-29T00:00:00.000Z",
    updated_at: "2026-04-29T00:00:00.000Z",
    ...overrides,
  };
}

function checkoutReservationPreviewLine(
  lineKey: string,
  overrides: Partial<{
    sellerAccountId: string;
    inventoryItemId: string;
    catalogItemId: string;
    productId: string;
    itemTitle: string;
  }> = {},
) {
  return {
    lineKey,
    sellerAccountId: overrides.sellerAccountId ?? "acc_seller",
    inventoryItemId: overrides.inventoryItemId ?? "inv_1",
    catalogItemId: overrides.catalogItemId ?? "cat_charizard",
    productId: overrides.productId ?? "prod_charizard",
    itemTitle: overrides.itemTitle ?? "Charizard",
    productSummary: "Raw",
    quantity: 1,
    listingId: `lst_${lineKey}`,
    estimatedUnitPriceAmount: "10.00",
    estimatedLineTotalAmount: "10.00",
    priceState: "available" as const,
    materialChangeReasons: [],
  };
}

function checkoutReservationPreview(
  lines: readonly ReturnType<typeof checkoutReservationPreviewLine>[],
): NonNullable<CheckoutSessionRow["fulfillment_preview_snapshot"]> {
  return {
    revision: "preview_1",
    optimizationGoal: "lowest-total",
    readyLineKeys: lines.map((line) => line.lineKey),
    unavailableLineKeys: [],
    sellerGroups: [
      {
        sellerAccountId: "acc_seller",
        sellerDisplayName: "Card Vault",
        itemSubtotalAmount: "10.00",
        shippingChargeAmount: "0.00",
        salesTaxAmount: "0.00",
        totalAmount: "10.00",
        deliveryEstimate: {
          earliestDate: "2026-05-01",
          latestDate: "2026-05-03",
          minimumTransitDays: 2,
          maximumTransitDays: 4,
          handlingDays: 1,
          serviceLevel: "standard",
          packageCount: 1,
          shipFromRegion: "IL",
          promiseOwner: "fulfillment",
          promiseSource: "fulfillment-promise-policy",
          promiseConfidence: "estimated",
          cutoffTimeLocal: "17:00",
          packingStartDate: "2026-04-30",
          carrierHandoffDate: "2026-05-01",
          basis: "seller-location",
        },
        postageRequirements: {
          policyVersion: "operator-postage-v1",
          parcelRequired: false,
          parcelReasons: [],
          signatureRequired: false,
          signatureReasons: [],
          insuranceRequired: false,
          insuranceReasons: [],
          insuredValueAmount: null,
          shippingEvidenceTier: "tracking",
        },
        lines,
      },
    ],
    totals: {
      itemSubtotalAmount: "10.00",
      shippingAmount: "0.00",
      salesTaxAmount: "0.00",
      totalAmount: "10.00",
      packageCount: 1,
    },
    unavailableLines: [],
    materialChangeReasons: [],
  };
}

describe("guest contact authority through Auth", () => {
  function authError(status: number, code?: string) {
    return Object.assign(new Error(`Auth API error ${status}`), {
      status,
      body: code ? { error: { code, message: code } } : { error: "refused" },
    });
  }

  afterEach(() => {
    mockBindGuestCheckoutContact.mockReset();
    mockGetGuestCheckoutContact.mockReset();
    mockCreateInternalAuthRequestApiClient.mockClear();
  });

  it("asks only guest buyers for a bound contact", () => {
    expect(requiresBoundGuestContact({ roleKey: "guest-buyer" })).toBe(true);
    expect(requiresBoundGuestContact({ roleKey: "owner" })).toBe(false);
    expect(requiresBoundGuestContact(null)).toBe(false);
  });

  it("reads a bound contact through the internal Auth client", async () => {
    mockGetGuestCheckoutContact.mockResolvedValue({ contactEmail: "guest@example.com", contactName: "Guest Buyer" });
    const request = new Request("https://checkout.test");

    await expect(readGuestContactAuthorityThroughAuth(request)).resolves.toEqual({
      state: "bound",
      contactEmail: "guest@example.com",
      contactName: "Guest Buyer",
    });
    expect(mockCreateInternalAuthRequestApiClient).toHaveBeenCalledWith(request);
  });

  it.each([
    [{ contactEmail: null, contactName: null }],
    [{ contactEmail: "guest@example.com", contactName: null }],
    [{ contactEmail: "", contactName: "Guest Buyer" }],
  ])("maps a 200 with a missing value to unbound (%o)", async (body) => {
    mockGetGuestCheckoutContact.mockResolvedValue(body);

    await expect(readGuestContactAuthorityThroughAuth(new Request("https://checkout.test"))).resolves.toEqual({
      state: "unbound",
    });
  });

  it.each([
    [null],
    [{}],
    [{ contactEmail: "guest@example.com" }],
    [{ contactName: "Guest Buyer" }],
    [{ contactEmail: {}, contactName: true }],
    [["guest@example.com", "Guest Buyer"]],
    ["guest@example.com"],
  ])("maps a 200 without both string-or-null fields to indeterminate unreadable (%o)", async (body) => {
    mockGetGuestCheckoutContact.mockResolvedValue(body);

    await expect(readGuestContactAuthorityThroughAuth(new Request("https://checkout.test"))).resolves.toEqual({
      state: "indeterminate",
      reason: "unreadable",
    });
  });

  it("maps a 429 to indeterminate rate-limited and anything else to indeterminate unreadable", async () => {
    mockGetGuestCheckoutContact.mockRejectedValueOnce(authError(429));
    await expect(readGuestContactAuthorityThroughAuth(new Request("https://checkout.test"))).resolves.toEqual({
      state: "indeterminate",
      reason: "rate-limited",
    });

    for (const failure of [authError(401), authError(503), new TypeError("fetch failed")]) {
      mockGetGuestCheckoutContact.mockRejectedValueOnce(failure);
      await expect(readGuestContactAuthorityThroughAuth(new Request("https://checkout.test"))).resolves.toEqual({
        state: "indeterminate",
        reason: "unreadable",
      });
    }
  });

  it("binds the lowercased trimmed email and the trimmed name through the internal client", async () => {
    mockBindGuestCheckoutContact.mockResolvedValue({
      accountId: "acc_guest",
      contactEmail: "guest@example.com",
      contactName: "Guest Buyer",
    });

    await expect(
      bindGuestContactThroughAuth(new Request("https://checkout.test"), {
        email: "  Guest@Example.COM ",
        displayName: "  Guest Buyer ",
      }),
    ).resolves.toEqual({
      outcome: "bound",
      authority: { state: "bound", contactEmail: "guest@example.com", contactName: "Guest Buyer" },
    });
    expect(mockBindGuestCheckoutContact).toHaveBeenCalledWith({
      email: "guest@example.com",
      displayName: "Guest Buyer",
    });
  });

  it("refuses an empty name or email without spending Auth's contact limiter", async () => {
    for (const input of [
      { email: "guest@example.com", displayName: " " },
      { email: "", displayName: "Guest Buyer" },
      { email: "not-an-email", displayName: "Guest Buyer" },
    ]) {
      await expect(bindGuestContactThroughAuth(new Request("https://checkout.test"), input)).resolves.toEqual({
        outcome: "invalid",
      });
    }
    expect(mockBindGuestCheckoutContact).not.toHaveBeenCalled();
  });

  it.each([[null], [{}], [{ contactEmail: "guest@example.com" }], [{ contactEmail: {}, contactName: true }]])(
    "never continues on a malformed bind success (%o)",
    async (body) => {
      mockBindGuestCheckoutContact.mockResolvedValue(body);

      await expect(
        bindGuestContactThroughAuth(new Request("https://checkout.test"), {
          email: "guest@example.com",
          displayName: "Guest Buyer",
        }),
      ).resolves.toEqual({ outcome: "retry-later" });
    },
  );

  it.each([
    [authError(409, "account_sign_in_required"), "sign-in-required"],
    [authError(409, "guest_contact_locked"), "locked"],
    [authError(400, "guest_contact_required"), "invalid"],
    [authError(429), "retry-later"],
    [authError(503), "retry-later"],
  ] as const)("maps a bind refusal to its outcome (%#)", async (failure, outcome) => {
    mockBindGuestCheckoutContact.mockRejectedValue(failure);

    await expect(
      bindGuestContactThroughAuth(new Request("https://checkout.test"), {
        email: "guest@example.com",
        displayName: "Guest Buyer",
      }),
    ).resolves.toEqual({ outcome });
  });
});

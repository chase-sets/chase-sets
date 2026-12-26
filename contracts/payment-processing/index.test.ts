import { describe, expect, it } from "vitest";
import {
  parseProcessorSetupSessionCancellationResult,
  processorRefundUpdate,
  type PaymentProcessorGateway,
  type PaymentProcessorWebhookEvent,
} from ".";

describe("payment processing contract", () => {
  it("keeps the processor port provider-neutral", () => {
    const gateway = {
      getPublicConfiguration: () => ({
        processorName: "stripe",
        publishableKey: null,
        confirmationExperience: "processor-managed-form",
        dynamicPaymentMethods: true,
        sensitivePaymentDetailsHandledByProcessor: true,
      }),
      createPaymentSession: async () => ({
        processorName: "stripe",
        processorPaymentKind: "checkout-session",
        processorPaymentReference: "pi_test",
        processorClientSecret: null,
        processorRedirectUrl: null,
        processorStatus: "requires_payment_method",
      }),
      createCustomer: async () => ({
        processorName: "stripe",
        providerCustomerReference: "cus_test",
      }),
      createSetupSession: async () => ({
        processorName: "stripe",
        processorSetupKind: "checkout-setup-session",
        processorSetupReference: "cs_setup_test",
        processorClientSecret: null,
        processorRedirectUrl: "https://checkout.stripe.test/setup",
        processorStatus: "open",
      }),
      retrieveSetupSessionResult: async () => ({
        processorName: "stripe",
        processorSetupReference: "cs_setup_test",
        processorStatus: "complete",
        setupIntentReference: "seti_test",
        savedPaymentMethod: null,
      }),
      cancelSetupSession: async () => ({ outcome: "already-terminal", processorStatus: "canceled" }),
      retrieveSavedPaymentMethod: async () => null,
      detachSavedPaymentMethod: async () => null,
      closePayment: async () => null,
      cancelPayment: async (processorPaymentReference: string) => ({
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        processorStatus: "canceled",
        outcome: "cancelled",
        occurredAt: "2026-07-12T00:00:00.000Z",
      }),
      retrievePaymentResult: async () => null,
      createRefund: async () => ({
        processorName: "stripe",
        processorRefundReference: "re_test",
        processorStatus: "succeeded",
      }),
      parseWebhook: async () => null,
    } satisfies PaymentProcessorGateway;

    expect(gateway.getPublicConfiguration().processorName).toBe("stripe");
    expect(gateway.getPublicConfiguration()).toMatchObject({
      confirmationExperience: "processor-managed-form",
      dynamicPaymentMethods: true,
      sensitivePaymentDetailsHandledByProcessor: true,
    });
  });

  it.each([
    { outcome: "cancelled", processorStatus: "canceled" },
    { outcome: "already-terminal", processorStatus: "canceled" },
    { outcome: "not-found" },
    { outcome: "refused", reason: "invalid-reference", httpStatus: null },
    { outcome: "refused", reason: "transport-failure", httpStatus: null },
    { outcome: "refused", reason: "provider-rejected", httpStatus: 409 },
    { outcome: "refused", reason: "unexpected-status", httpStatus: 200 },
  ])("round-trips the closed setup-session cancellation shape %#", (value) => {
    expect(parseProcessorSetupSessionCancellationResult(value)).toStrictEqual(value);
  });

  it("accepts both explicitly terminal processor statuses", () => {
    expect(
      parseProcessorSetupSessionCancellationResult({ outcome: "already-terminal", processorStatus: "succeeded" }),
    ).toStrictEqual({ outcome: "already-terminal", processorStatus: "succeeded" });
  });

  it.each([
    null,
    [],
    {},
    { outcome: "cancelled" },
    { outcome: "cancelled", processorStatus: "canceled", diagnostic: "optional text" },
    { outcome: "cancelled", processorStatus: "succeeded" },
    { outcome: "already-terminal" },
    { outcome: "already-terminal", processorStatus: "processing" },
    { outcome: "not-found", processorSetupReference: "seti_must_not_escape" },
    { outcome: "missing-outcome" },
    { outcome: "refused", reason: "missing-reason" },
    { outcome: "refused", reason: "new-reason", httpStatus: null },
    { outcome: "refused", reason: "invalid-reference", httpStatus: 400 },
    { outcome: "refused", reason: "transport-failure", httpStatus: 503 },
    { outcome: "refused", reason: "provider-rejected", httpStatus: null },
    { outcome: "refused", reason: "provider-rejected", httpStatus: 409.5 },
    { outcome: "refused", reason: "provider-rejected", httpStatus: 99 },
    { outcome: "refused", reason: "provider-rejected", httpStatus: 600 },
    { outcome: "refused", reason: "unexpected-status", httpStatus: null },
    { outcome: "refused", reason: "unexpected-status", httpStatus: 201 },
    { outcome: "refused", reason: "unexpected-status", httpStatus: 200, error: { message: "raw" } },
  ])("refuses non-contract setup-session cancellation value %#", (value) => {
    expect(parseProcessorSetupSessionCancellationResult(value)).toBeNull();
  });
});

describe("refund updates from the processor", () => {
  const refundEvent = (patch: Partial<PaymentProcessorWebhookEvent> = {}): PaymentProcessorWebhookEvent => ({
    eventId: "evt_synthetic",
    kind: "payment-refunded",
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference: "pi_synthetic",
    providerObjectReference: "re_synthetic",
    processorRefundReference: "re_synthetic",
    refundId: "rfd_synthetic",
    amount: "4.00",
    currencyCode: "usd",
    internalPaymentId: "pay_synthetic" as never,
    processorStatus: "succeeded",
    failureCode: null,
    failureMessage: null,
    occurredAt: "2026-06-01T00:00:00.000Z",
    ...patch,
  });

  it("reads one refund with its own ids, amount and status", () => {
    expect(processorRefundUpdate(refundEvent())).toStrictEqual({
      eventId: "evt_synthetic",
      processorName: "stripe",
      refundId: "rfd_synthetic",
      processorRefundReference: "re_synthetic",
      processorPaymentReference: "pi_synthetic",
      internalPaymentId: "pay_synthetic",
      amount: "4.00",
      currencyCode: "usd",
      status: "succeeded",
      failureReason: null,
      occurredAt: "2026-06-01T00:00:00.000Z",
    });
  });

  it.each([
    ["failed", "failed"],
    ["canceled", "cancelled"],
    ["cancelled", "cancelled"],
  ] as const)("carries the processor's reason for a %s refund", (processorStatus, status) => {
    expect(processorRefundUpdate(refundEvent({ processorStatus, failureCode: "insufficient_funds" }))).toMatchObject({
      status,
      failureReason: "insufficient_funds",
    });
  });

  it.each([
    ["pending", "pending"],
    ["requires_action", "unknown"],
    ["something_new", "unknown"],
  ] as const)("reads a %s refund as %s, with no failure reason", (processorStatus, status) => {
    expect(processorRefundUpdate(refundEvent({ processorStatus, failureCode: "insufficient_funds" }))).toMatchObject({
      status,
      failureReason: null,
    });
  });

  it("falls back to the provider object when the refund reference is not set apart", () => {
    expect(
      processorRefundUpdate(refundEvent({ processorRefundReference: null, refundId: null, internalPaymentId: null })),
    ).toMatchObject({ processorRefundReference: "re_synthetic", refundId: null, internalPaymentId: null });
  });

  it("reads nothing from another kind of event or from a refund without a reference", () => {
    expect(processorRefundUpdate(refundEvent({ kind: "payment-captured" }))).toBeNull();
    expect(
      processorRefundUpdate(refundEvent({ processorRefundReference: null, providerObjectReference: null })),
    ).toBeNull();
  });
});

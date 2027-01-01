import { parseProcessorSetupSessionCancellationResult } from "./index";
import type {
  CreateProcessorCustomerInput,
  CreateProcessorPaymentInput,
  CreateProcessorRefundInput,
  CreateProcessorSetupSessionInput,
  PaymentProcessorGateway,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentReconciliationResult,
  ProcessorSavedPaymentMethod,
  ProcessorSetupSessionCancellationResult,
} from "./index";

type FakeWebhookEnvelope = Readonly<{
  eventId?: string;
  kind: PaymentProcessorWebhookEvent["kind"];
  processorPaymentReference: string;
  processorStatus: string;
  failureCode?: string | null;
  failureMessage?: string | null;
  occurredAt: string;
}>;

export type FakePaymentProcessorGatewayOptions = Readonly<{
  publishableKey?: string | null;
  paymentResults?: Readonly<Record<string, ProcessorPaymentReconciliationResult | null>>;
  paymentResultsByPaymentId?: Readonly<Record<string, ProcessorPaymentReconciliationResult | null>>;
  setupSessionStatuses?: Readonly<Record<string, string | null>>;
}>;

function createPaymentReference(input: CreateProcessorPaymentInput) {
  return `cs_seed_${input.paymentId}`;
}

function createRefundReference(input: CreateProcessorRefundInput) {
  return `re_seed_${input.refundId}`;
}

function fakeSavedPaymentMethod(
  providerReference: string,
  customerReference = "cus_seed",
): ProcessorSavedPaymentMethod {
  return {
    processorName: "stripe",
    providerCustomerReference: customerReference,
    providerReference,
    paymentMethodCategory: providerReference.includes("bank") ? "bank-account" : "card",
    displayLabel: providerReference.includes("bank") ? "Bank account ending in 6789" : "Visa ending in 4242",
    readiness: "ready",
    allowRedisplay: "always",
    removed: false,
  };
}

export function createFakePaymentProcessorGateway(
  options: FakePaymentProcessorGatewayOptions = {},
): PaymentProcessorGateway {
  const paymentResults = new Map(Object.entries(options.paymentResults ?? {}));
  const paymentResultsByPaymentId = new Map(Object.entries(options.paymentResultsByPaymentId ?? {}));
  const setupSessionStatuses = new Map<string, string | null>([
    ["seti_gateway_contract", "requires_payment_method"],
    ...Object.entries(options.setupSessionStatuses ?? {}),
  ]);

  const cancellationResult = (value: unknown): ProcessorSetupSessionCancellationResult => {
    const parsed = parseProcessorSetupSessionCancellationResult(value);
    if (!parsed) {
      throw new Error("Fake payment processor produced an invalid setup-session cancellation result.");
    }
    return parsed;
  };

  return {
    getPublicConfiguration() {
      return {
        processorName: "stripe",
        publishableKey: options.publishableKey ?? "pk_seed_offline",
        confirmationExperience: "processor-managed-form",
        dynamicPaymentMethods: true,
        sensitivePaymentDetailsHandledByProcessor: true,
      };
    },
    async createCustomer(input: CreateProcessorCustomerInput) {
      return {
        processorName: "stripe",
        providerCustomerReference: `cus_seed_${input.accountId.replaceAll(/[^a-zA-Z0-9]+/g, "_")}`,
      };
    },
    async createSetupSession(input: CreateProcessorSetupSessionInput) {
      const embedded = input.uiMode === "embedded";
      const processorSetupReference = embedded
        ? `seti_setup_seed_${input.accountId}`
        : `cs_setup_seed_${input.accountId}`;
      if (embedded) {
        setupSessionStatuses.set(processorSetupReference, "requires_payment_method");
      }
      return {
        processorName: "stripe",
        processorSetupKind: embedded ? "setup-intent" : "checkout-setup-session",
        processorSetupReference,
        processorClientSecret: embedded
          ? `seti_setup_seed_${input.accountId}_secret_seed`
          : `cs_setup_seed_${input.accountId}_secret_seed`,
        processorRedirectUrl: embedded ? null : `https://checkout.stripe.test/setup/${input.accountId}`,
        processorStatus: embedded ? "requires_payment_method" : "open",
      };
    },
    async retrieveSetupSessionResult(processorSetupReference) {
      return {
        processorName: "stripe",
        processorSetupReference,
        processorStatus: "complete",
        setupIntentReference: `seti_${processorSetupReference}`,
        savedPaymentMethod: fakeSavedPaymentMethod(`pm_${processorSetupReference}`, "cus_seed"),
      };
    },
    async cancelSetupSession(processorSetupReference) {
      const reference = processorSetupReference.trim();
      if (!reference || !reference.startsWith("seti_")) {
        return cancellationResult({ outcome: "refused", reason: "invalid-reference", httpStatus: null });
      }
      if (!setupSessionStatuses.has(reference)) {
        return cancellationResult({ outcome: "not-found" });
      }

      const status = setupSessionStatuses.get(reference);
      if (status === "canceled" || status === "succeeded") {
        return cancellationResult({ outcome: "already-terminal", processorStatus: status });
      }
      if (status !== "requires_payment_method" && status !== "requires_confirmation" && status !== "requires_action") {
        return cancellationResult({ outcome: "refused", reason: "unexpected-status", httpStatus: 200 });
      }

      // There is no await between observing and changing state, so only one
      // concurrent caller can own the effective eligible -> canceled transition.
      setupSessionStatuses.set(reference, "canceled");
      return cancellationResult({ outcome: "cancelled", processorStatus: "canceled" });
    },
    async retrieveSavedPaymentMethod(providerReference) {
      return fakeSavedPaymentMethod(providerReference);
    },
    async detachSavedPaymentMethod(providerReference) {
      return {
        ...fakeSavedPaymentMethod(providerReference),
        providerCustomerReference: null,
        readiness: "removed",
        removed: true,
      };
    },
    async createPaymentSession(input) {
      if (input.confirmationTokenId) {
        if (!input.creationDispatch) throw new Error("Synthetic inline Payment requires a dispatch claim.");
        const expires = await input.creationDispatch.claim(input.idempotencyKey!, null);
        if (!(Date.now() < expires)) throw new Error("Synthetic inline Payment claim expired.");
      }
      const paymentIntent = Boolean(input.savedCheckoutInstrument || input.confirmationTokenId);
      const processorPaymentReference = paymentIntent ? `pi_seed_${input.paymentId}` : createPaymentReference(input);
      const processorPaymentKind = paymentIntent ? "payment-intent" : "checkout-session";
      const processorStatus = input.savedCheckoutInstrument ? "succeeded" : "open";
      const result: ProcessorPaymentReconciliationResult = {
        processorName: "stripe",
        processorPaymentKind,
        processorPaymentReference,
        processorStatus,
        outcome: processorStatus === "succeeded" ? "captured" : "pending",
        occurredAt: new Date().toISOString(),
        internalPaymentId: input.paymentId,
        amount: input.amount,
        currencyCode: input.currencyCode,
      };
      paymentResults.set(processorPaymentReference, result);
      paymentResultsByPaymentId.set(input.paymentId, result);

      return {
        processorName: "stripe",
        processorPaymentKind,
        processorPaymentReference,
        processorClientSecret: input.savedCheckoutInstrument
          ? `pi_seed_${input.paymentId}_secret_seed`
          : `cs_seed_${input.paymentId}_secret_seed`,
        processorRedirectUrl: null,
        processorStatus,
        outcome: result.outcome,
        internalPaymentId: input.paymentId,
        amount: input.amount,
        currencyCode: input.currencyCode,
      };
    },
    async retrievePaymentResult(processorPaymentReference) {
      return paymentResults.get(processorPaymentReference) ?? null;
    },
    async cancelPayment(processorPaymentReference) {
      const existing = paymentResults.get(processorPaymentReference);
      const cancelled: ProcessorPaymentReconciliationResult = {
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference,
        processorStatus: "canceled",
        outcome: "cancelled",
        occurredAt: new Date().toISOString(),
        internalPaymentId: existing?.internalPaymentId ?? null,
      };
      paymentResults.set(processorPaymentReference, cancelled);
      return cancelled;
    },
    async retrievePaymentResultByPaymentId(paymentId) {
      return paymentResultsByPaymentId.get(paymentId) ?? null;
    },
    async closePayment(processorPaymentReference) {
      const existing = paymentResults.get(processorPaymentReference);
      if (!existing) return null;
      const result =
        existing.outcome === "pending"
          ? { ...existing, processorStatus: "canceled", outcome: "cancelled" as const }
          : existing;
      paymentResults.set(processorPaymentReference, result);
      return { closed: result.outcome === "cancelled", result };
    },
    async createRefund(input) {
      if (input.reason.trim().toLowerCase().includes("fail")) {
        throw new Error("Seeded refund failure.");
      }

      return {
        processorName: "stripe",
        processorRefundReference: createRefundReference(input),
        processorStatus: "succeeded",
      };
    },
    async parseWebhook(input) {
      if (!input.rawBody.trim()) {
        return null;
      }

      const body = JSON.parse(input.rawBody) as FakeWebhookEnvelope;
      return {
        eventId: body.eventId ?? `evt_seed_${body.kind}_${body.processorPaymentReference}`,
        kind: body.kind,
        processorName: "stripe",
        processorPaymentKind: "checkout-session",
        processorPaymentReference: body.processorPaymentReference,
        internalPaymentId: null,
        processorStatus: body.processorStatus,
        failureCode: body.failureCode ?? null,
        failureMessage: body.failureMessage ?? null,
        occurredAt: body.occurredAt,
      };
    },
  };
}

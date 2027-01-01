import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryFunction, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ProviderAdapterError } from "@chase-sets/http/provider-errors";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type {
  PaymentProcessorGateway,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentReconciliationResult,
  ProcessorRefundLookup,
} from "@chase-sets/payment-processing";
import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import { buildPaymentsApi } from "../../../api";
import { createPaymentsServices } from "../../../support/runtime-support/services";
import {
  MarketplaceCheckoutFeePolicyUnavailableError,
  quoteMarketplaceCheckoutFee,
} from "../../payments/api/marketplace-checkout-fee-policy";
import { PaymentsDomainError } from "../../../support/runtime-support/common";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../tests/test-support/checkout-processing-fee-policy";
import type { SavedCheckoutInstrumentRow } from "../../payments/read-model/queries";
import { createWalletFundingRuntime, type WalletFundingRuntimeDeps } from "./runtime";
import { defaultWalletFundingLimits, decodeWalletFundingLimits } from "./limits-policy";
import type { PrepaidRefundAuthority, PrepaidRefundReservation } from "./prepaid-refund-authority";
import { decideWalletFunding, initialWalletFundingState, type WalletFundingId } from "../domain/domain";
import { refundIntent } from "../domain/refund-operation";
import { createWalletFundingRoutes } from "./route";
import {
  createAccountPaymentRoutes,
  createPaymentProviderModeRoutes,
  type PaymentsApiEnv,
} from "../../payments/api/route";

const context: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
};
const at = "2026-09-27T00:00:00.000Z";
const fundingId: WalletFundingId = "wfp_synthetic";
const identity = {
  accountId: "acc_synthetic" as const,
  fundingId,
  refundId: "wfr_synthetic",
  amount: "2.00",
  currencyCode: "usd" as const,
};

function refundWebhook(patch: Partial<PaymentProcessorWebhookEvent> = {}): PaymentProcessorWebhookEvent {
  return {
    eventId: "evt_synthetic_refund_observation",
    kind: "payment-refunded",
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    internalPaymentId: fundingId,
    processorPaymentReference: "pi_synthetic",
    processorRefundReference: "re_synthetic",
    refundId: identity.refundId,
    amount: identity.amount,
    currencyCode: "usd",
    processorStatus: "failed",
    occurredAt: at,
    failureCode: null,
    failureMessage: null,
    ...patch,
  };
}

const confirmation = {
  processorName: "stripe" as const,
  processorPaymentKind: "payment-intent" as const,
  processorPaymentReference: "pi_synthetic",
  processorClientSecret: "synthetic-client-secret",
  processorRedirectUrl: null,
  processorStatus: "requires_payment_method",
};
/** What the processor says of the 10.00 funding every test here pays for: 10.61 with its fee. */
function providerResult(
  outcome: ProcessorPaymentReconciliationResult["outcome"],
  processorStatus: string,
  patch: Partial<ProcessorPaymentReconciliationResult> = {},
): ProcessorPaymentReconciliationResult {
  return {
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference: "pi_synthetic",
    processorStatus,
    outcome,
    amount: "10.61",
    currencyCode: "usd",
    occurredAt: at,
    ...patch,
  };
}

/** Lists the fundings a pool stored and did not release, which a start looks for. All else is the pool's own. */
function listingReservations(pool: PgTransactionalPool): PgTransactionalPool {
  const started = new Map<unknown, unknown>();
  const released = new Map<unknown, unknown>();
  const listing =
    (rest: PgQueryFunction): PgQueryFunction =>
    async <Row>(sql: string, values: readonly unknown[] = []) => {
      const answer = await rest<Row>(sql, values);
      if (sql.startsWith("INSERT INTO payments_wallet_funding_creation_reservations"))
        started.set(values[0], values[2]);
      if (sql.includes("SET released = true")) {
        if (started.has(values[0])) released.set(values[0], started.get(values[0]));
        started.delete(values[0]);
      }
      if (sql.includes("SET released = false") && released.has(values[0]))
        started.set(values[0], released.get(values[0]));
      if (!sql.startsWith("SELECT funding_id, requested_amount")) return answer;
      return { rows: [...started].map(([funding_id, amount]) => ({ funding_id, amount })) as Row[] };
    };
  return {
    query: listing(<Row>(sql: string, values?: readonly unknown[]) => pool.query<Row>(sql, values)),
    connect: async () => {
      const client = await pool.connect();
      return {
        query: listing(<Row>(sql: string, values?: readonly unknown[]) => client.query<Row>(sql, values)),
        release: () => client.release(),
      };
    },
  };
}

function harness(options: Partial<WalletFundingRuntimeDeps> = {}) {
  const store = options.eventStore ?? createInMemoryEventStore().eventStore;
  const reservations = new Map<string, PrepaidRefundReservation>();
  const commits = new Set<string>();
  const releases = new Set<string>();
  const calls: string[] = [];
  const authority: PrepaidRefundAuthority = {
    reserve: vi.fn<PrepaidRefundAuthority["reserve"]>(async (input) => {
      calls.push("reserve");
      const reservation = reservations.get(input.refundId) ?? {
        ...input,
        reservationId: `synthetic:${input.refundId}`,
      };
      reservations.set(input.refundId, reservation);
      return { outcome: "reserved", reservation };
    }),
    commit: vi.fn<PrepaidRefundAuthority["commit"]>(async (input) => {
      calls.push("commit");
      commits.add(input.refundId);
      return { outcome: "committed" };
    }),
    release: vi.fn<PrepaidRefundAuthority["release"]>(async (input) => {
      calls.push("release");
      releases.add(input.refundId);
      return { outcome: "released" };
    }),
    credit: vi.fn<PrepaidRefundAuthority["credit"]>(async () => {
      calls.push("credit");
      return { outcome: "credited" };
    }),
    settleOutside: vi.fn<PrepaidRefundAuthority["settleOutside"]>(async () => ({ outcome: "not-settled" })),
  };
  const query: PgQueryFunction = async <Row>(sql: string) => {
    const rows = sql.includes("COALESCE(sum")
      ? [{ amount: "0.00" }]
      : sql.includes("ORDER BY reconciled_at") || sql.includes("ORDER BY COALESCE(c.returned_money_check_at")
        ? [{ funding_id: fundingId }]
        : [];
    return { rows: rows as Row[] };
  };
  const pool: PgTransactionalPool = { query, connect: async () => ({ query, release: () => {} }) };
  const gateway: PaymentProcessorGateway = {
    ...createFakePaymentProcessorGateway(),
    createPaymentSession: vi.fn<PaymentProcessorGateway["createPaymentSession"]>(async () => ({
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_synthetic",
      processorClientSecret: "synthetic-client-secret",
      processorRedirectUrl: null,
      processorStatus: "requires_confirmation",
    })),
    createRefund: vi.fn<PaymentProcessorGateway["createRefund"]>(async () => {
      calls.push("provider");
      return { processorName: "stripe", processorRefundReference: "re_synthetic", processorStatus: "succeeded" };
    }),
  };
  const runtime = createWalletFundingRuntime({
    eventStore: store,
    processorGateway: gateway,
    prepaidRefundAuthority: authority,
    now: () => new Date(at),
    environment: { DEPLOYMENT_ENVIRONMENT: "test" },
    walletFundingEligibilityResolver: {
      resolve: async () => ({
        goodStanding: true,
        accountCreatedAt: "2020-01-01T00:00:00.000Z",
        paymentsTerms: "not-active",
      }),
    },
    prepaidBalanceSwitch: { acceptsFunding: () => true },
    prepaidHoldings: { read: async () => [] },
    // Funding quotes against the same stated value as `quote` below unless a test wires its own
    // resolver; a test of the unwired case passes the resolver as `undefined`.
    checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(quotedCheckoutProcessingFeePolicyValue),
    ...options,
    pool: listingReservations(options.pool ?? pool),
  });
  const quote = quoteMarketplaceCheckoutFee(
    {
      orderAmount: "10.00",
      externalBasisAmount: "10.00",
      balanceCreditAmount: "0.00",
      paymentMethodCategory: "card",
    },
    quotedCheckoutProcessingFeePolicyValue,
  );
  async function captured() {
    await runtime.command(
      fundingId,
      {
        type: "Quote",
        quote: {
          fundingId,
          accountId: identity.accountId,
          requestedAmount: "10.00",
          feeAmount: quote.marketplace_checkout_fee_amount,
          grossAmount: quote.processor_amount,
          currencyCode: "usd",
          quoteFingerprint: quote.quote_fingerprint,
          quotedAt: at,
          savedInstrumentId: null,
        },
      },
      context,
    );
    await runtime.command(
      fundingId,
      { type: "RecordCreated", processorPaymentReference: "pi_synthetic", processorRedirectUrl: null },
      context,
    );
    await runtime.command(
      fundingId,
      { type: "ObserveFunding", outcome: "captured", processorPaymentReference: "pi_synthetic", at },
      context,
    );
  }
  return { runtime, store, pool, gateway, authority, reservations, commits, releases, calls, quote, captured };
}
const createInput = {
  fundingId,
  accountId: identity.accountId,
  requestedAmount: "10.00",
  currencyCode: "usd",
  paymentMethodCategory: "card",
};

describe("adding money by US bank account", () => {
  const bank = { ...createInput, paymentMethodCategory: "bank-account" };
  const day = 86_400_000;
  async function start() {
    let clock = Date.parse(at);
    const h = harness({
      now: () => new Date(clock),
      resolveLimits: async () => ({ ...defaultWalletFundingLimits, allowedMethods: ["card", "bank-account"] }),
    });
    const quote = await h.runtime.create(bank, context);
    if (quote.outcome !== "quoted") throw new Error("Expected a bank quote");
    expect(quote.quote).toMatchObject({ marketplace_checkout_fee_amount: "0.06", processor_amount: "10.06" });
    const confirmed = { ...bank, quoteFingerprint: quote.quote.quote_fingerprint };
    await h.runtime.create(confirmed, context);
    const send = (kind: PaymentProcessorWebhookEvent["kind"], patch: Partial<PaymentProcessorWebhookEvent> = {}) =>
      h.runtime.processWebhook(
        refundWebhook({ kind, amount: "10.06", occurredAt: new Date(clock).toISOString(), ...patch }),
        context,
      );
    const events = async (type: string) =>
      (await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).filter(
        (e) => e.eventType === `payments.wallet-funding-${type}`,
      );
    return {
      ...h,
      confirmed,
      send,
      events,
      days: (n: number) => {
        clock = Date.parse(at) + n * day;
      },
    };
  }
  it("quotes both methods only when open and binds the method to the payment", async () => {
    const h = await start();
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({
      allowedMethods: ["card", "bank-account"],
      spendWaitHours: { "bank-account": 0 },
      balanceRemainingAmount: "1990.00",
    });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethodCategory: "bank-account", amount: "10.06" }),
    );
    await expect(h.runtime.create(createInput, context)).rejects.toMatchObject({ code: "funding_identity_conflict" });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
  });
  it("counts a processing debit for days, never cancels it, credits one success and takes one lost dispute", async () => {
    const h = await start();
    h.days(4);
    h.gateway.cancelPayment = vi.fn();
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "processing", { amount: "10.06" }));
    await h.send("payment-authorized", { processorStatus: "processing" });
    expect((await h.runtime.reconcile(context)).attention).toEqual([]);
    expect(h.gateway.cancelPayment).not.toHaveBeenCalled();
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      paymentState: "processing",
      confirmation: null,
    });
    expect(await h.events("captured")).toHaveLength(0);
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
    for (let i = 0; i < 2; i++) await h.send("payment-captured", { processorStatus: "succeeded" });
    expect(await h.events("captured")).toHaveLength(1);
    for (let i = 0; i < 2; i++)
      await h.send("payment-disputed", {
        providerObjectReference: "dp_return",
        disputeFeeAmount: "0.00",
        disputeLifecycleState: "lost",
      });
    expect(await h.events("dispute-recorded")).toHaveLength(1);
    expect((await h.runtime.stateFor(fundingId)).disputes).toEqual({ dp_return: "lost" });
  });
  it.each(["check", "reconcile"])("records processing found by %s before any webhook", async (read) => {
    const h = await start();
    h.days(2);
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "processing", { amount: "10.06" }));
    if (read === "check") await h.runtime.check(identity.accountId, fundingId, context);
    else await h.runtime.reconcile(context);
    expect((await h.runtime.stateFor(fundingId)).status).toBe("authorized");
    expect(await h.runtime.create(h.confirmed, context)).toMatchObject({ processorClientSecret: null });
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
  });

  it.each(["on lookup", "during cancellation"])(
    "keeps room and clears a failed reason when a retry starts processing %s",
    async (when) => {
      const h = await start();
      const processing = providerResult("pending", "processing", { amount: "10.06" });
      const failed = providerResult("failed", "requires_payment_method", { amount: "10.06" });
      h.gateway.retrievePaymentResult = vi.fn(async () => (when === "on lookup" ? processing : failed));
      h.gateway.cancelPayment = vi.fn(async () => processing);
      await h.send("payment-failed", { failureCode: "insufficient_funds" });
      const state = await h.runtime.stateFor(fundingId);
      expect(state.status).toBe("authorized");
      expect(state.bankFailure).toBeUndefined();
      expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
      expect(await h.runtime.create(h.confirmed, context)).toMatchObject({ processorClientSecret: null });
      h.days(3);
      h.gateway.retrievePaymentResult = vi.fn(async () => failed);
      h.gateway.cancelPayment = vi.fn().mockRejectedValue(new Error("not closed"));
      await h.send("payment-failed", { failureCode: "account_closed" });
      await h.send("payment-failed", { failureCode: "account_closed" });
      expect(h.gateway.cancelPayment).toHaveBeenCalledOnce();
      expect(await h.runtime.stateFor(fundingId)).toMatchObject({
        status: "failed",
        bankFailure: "account-unavailable",
        bankFailedAt: new Date(Date.parse(at) + 3 * day).toISOString(),
      });
      expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
    },
  );

  it.each(["before", "during"])(
    "restores the reservation when a never-created finding lands %s the webhook",
    async (when) => {
      let clock = new Date(at);
      const memory = createInMemoryEventStore().eventStore;
      let afterRead: (() => Promise<void>) | undefined;
      const h = harness({
        eventStore: {
          ...memory,
          readStream: async (input) => {
            const snapshot = await memory.readStream(input);
            const intervene = afterRead;
            afterRead = undefined;
            await intervene?.();
            return snapshot;
          },
        },
        now: () => clock,
        resolveLimits: async () => ({ ...defaultWalletFundingLimits, allowedMethods: ["card", "bank-account"] }),
      });
      vi.mocked(h.gateway.createPaymentSession).mockRejectedValueOnce(new Error("no answer"));
      const quote = await h.runtime.create(bank, context);
      if (quote.outcome !== "quoted") throw new Error("Expected a bank quote");
      await h.runtime.create({ ...bank, quoteFingerprint: quote.quote.quote_fingerprint }, context);
      clock = new Date(Date.parse(at) + 2 * day);
      h.gateway.retrievePaymentResultByPaymentId = vi.fn(async () => null);
      const close = async () => {
        await h.runtime.reconcile(context);
        expect((await h.runtime.stateFor(fundingId)).status).toBe("failed");
        expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "2000.00" });
      };
      if (when === "before") await close();
      else afterRead = close;
      h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "processing", { amount: "10.06" }));
      await h.runtime.processWebhook(
        refundWebhook({ kind: "payment-authorized", processorStatus: "processing" }),
        context,
      );
      expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
      await h.runtime.check(identity.accountId, fundingId, context);
      expect((await h.runtime.stateFor(fundingId)).status).toBe("authorized");
      expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
    },
  );

  it("uses a fresh processing check after the provider rejected the cancellation", async () => {
    const h = await start();
    h.gateway.retrievePaymentResult = vi.fn(async () =>
      providerResult("failed", "requires_payment_method", { amount: "10.06" }),
    );
    h.gateway.cancelPayment = vi.fn().mockRejectedValue(new Error("payment already processing"));
    await h.send("payment-failed", { failureCode: "account_closed" });
    expect((await h.runtime.stateFor(fundingId)).bankFailure).toBe("account-unavailable");
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "processing", { amount: "10.06" }));
    await h.runtime.check(identity.accountId, fundingId, context);
    const state = await h.runtime.stateFor(fundingId);
    expect(state.status).toBe("authorized");
    expect(state.bankFailure).toBeUndefined();
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
  });

  it("ends a failed debit only when its reusable intent is cancelled, then releases room for a retry", async () => {
    const h = await start();
    h.days(3);
    await h.send("payment-authorized", { processorStatus: "processing" });
    h.gateway.retrievePaymentResult = vi.fn(async () =>
      providerResult("failed", "requires_payment_method", { amount: "10.06" }),
    );
    h.gateway.cancelPayment = vi.fn(async () => providerResult("cancelled", "canceled", { amount: "10.06" }));
    await h.send("payment-failed", { processorStatus: "requires_payment_method", failureCode: "insufficient_funds" });
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      paymentState: "closed",
      confirmation: null,
    });
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "2000.00" });
    expect(await h.events("captured")).toHaveLength(0);
    expect(await h.runtime.create(h.confirmed, context)).toMatchObject({ processorClientSecret: null });
    expect((await h.runtime.create({ ...h.confirmed, fundingId: "wfp_next" }, context)).outcome).toBe("created");
  });
  it("keeps the reservation when closing a failed bank debit gets no answer", async () => {
    const h = await start();
    h.gateway.retrievePaymentResult = vi.fn(async () =>
      providerResult("failed", "requires_payment_method", { amount: "10.06" }),
    );
    h.gateway.cancelPayment = vi.fn().mockRejectedValue(new Error("no answer"));
    await h.send("payment-failed", { processorStatus: "requires_payment_method", failureCode: "insufficient_funds" });
    expect(h.gateway.cancelPayment).toHaveBeenCalledOnce();
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
    expect(await h.runtime.create(h.confirmed, context)).toMatchObject({ processorClientSecret: null });
    h.gateway.cancelPayment = vi.fn(async () => providerResult("cancelled", "canceled", { amount: "10.06" }));
    await h.runtime.reconcile(context);
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "2000.00" });
  });
  it("does not release limits on an unknown outcome even after four days", async () => {
    const h = await start();
    h.days(5);
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("unknown", "unknown"));
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      paymentState: "unknown",
      confirmation: null,
    });
    await h.runtime.reconcile(context);
    expect(await h.runtime.availability(identity.accountId)).toMatchObject({ balanceRemainingAmount: "1990.00" });
    expect(await h.events("captured")).toHaveLength(0);
  });
  it("refunds to the same payment, credits a later failure once, refuses a new refund after 180 days", async () => {
    const h = await start();
    await h.send("payment-captured", { processorStatus: "succeeded" });
    h.days(179);
    expect((await h.runtime.refund(identity, context)).status).toBe("committed");
    expect(h.gateway.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({ processorPaymentReference: "pi_synthetic", amount: "2.00" }),
    );
    for (let i = 0; i < 2; i++) await h.runtime.processWebhook(refundWebhook(), context);
    expect(await h.events("refund-failed")).toHaveLength(1);
    expect(h.authority.credit).toHaveBeenCalledOnce();
    h.days(181);
    await expect(h.runtime.refund({ ...identity, refundId: "wfr_late" }, context)).rejects.toMatchObject({
      code: "funding_bank_refund_expired",
    });
    expect((await h.runtime.refund(identity, context)).status).toBe("credited");
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
  });
});

describe("wallet-funding-fee-gross-up", () => {
  it("uses the unchanged checkout fingerprint and charges requested plus fee", async () => {
    const h = harness();
    const quoted = await h.runtime.create(createInput, context);
    expect(h.quote.quote_fingerprint).toBe("marketplace-checkout-fee-v1|card|10.00|0.00|10.00|0.61|10.61|10.61");
    expect(quoted).toMatchObject({
      outcome: "quoted",
      quote: {
        marketplace_checkout_fee_amount: "0.61",
        processor_amount: "10.61",
        quote_fingerprint: h.quote.quote_fingerprint,
      },
    });
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
    await h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
    expect(h.gateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: h.quote.processor_amount,
        orderIds: [],
        purpose: "wallet-funding",
        cardAuthentication: { requestThreeDSecure: "any", reasonCodes: ["wallet-funding"] },
      }),
    );
    expect(h.quote.processor_amount).not.toBe("10.00");
    expect(
      JSON.stringify(await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })),
    ).not.toContain("synthetic-client-secret");
  });
  it("rejects stale fingerprints without provider work", async () => {
    const h = harness();
    expect((await h.runtime.create({ ...createInput, quoteFingerprint: "stale" }, context)).outcome).toBe(
      "fee_quote_stale",
    );
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
  });
  it("refuses to quote when no policy resolver is wired and creates no funding", async () => {
    const h = harness({ checkoutProcessingFeePolicyResolver: undefined });
    for (const input of [createInput, { ...createInput, quoteFingerprint: h.quote.quote_fingerprint }]) {
      const error = await h.runtime.create(input, context).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(MarketplaceCheckoutFeePolicyUnavailableError);
      expect(error).toBeInstanceOf(PaymentsDomainError);
      expect(error).toMatchObject({ code: "marketplace_checkout_fee_policy_unavailable" });
    }
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
    expect(await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).toEqual([]);
  });
  it("rejects the no-fee gross mutant at the aggregate boundary", () => {
    expect(() =>
      decideWalletFunding(initialWalletFundingState, {
        type: "Quote",
        quote: {
          fundingId,
          accountId: identity.accountId,
          requestedAmount: "10.00",
          feeAmount: "0.61",
          grossAmount: "10.00",
          currencyCode: "usd",
          quoteFingerprint: "synthetic",
          quotedAt: at,
          savedInstrumentId: null,
        },
      }),
    ).toThrow("funding_gross_invalid");
  });
});

describe("wallet-funding-eligibility", () => {
  it("binds the policy's unchanged thirty-day rolling window and refuses totals over its maximum", async () => {
    const observed: { sql: string; values: unknown }[] = [];
    const query: PgQueryFunction = async <Row>(sql: string, values?: readonly unknown[]) => {
      observed.push({ sql, values });
      return { rows: (sql.includes("COALESCE(sum") ? [{ amount: "1990.01" }] : []) as Row[] };
    };
    const pool: PgTransactionalPool = { query, connect: async () => ({ query, release: () => {} }) };
    const h = harness({ pool });
    await expect(
      h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context),
    ).rejects.toThrow("funding_rolling_limit_exceeded");
    const total = observed.find(({ sql }) => sql.includes("COALESCE(sum"));
    expect(total?.sql).toContain("created_at > now() - ($2::text || ' days')::interval");
    expect(total?.values).toEqual([identity.accountId, 30]);
    expect(defaultWalletFundingLimits.rollingWindowDays).toBe(30);
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
  });
  it.each([
    [{ requestedAmount: "4.99" }, "funding_below_minimum"],
    [{ requestedAmount: "500.01" }, "funding_above_maximum"],
    [{ currencyCode: "eur" }, "funding_currency_not_allowed"],
    [{ paymentMethodCategory: "bank-account" }, "funding_method_not_allowed"],
  ] as const)("refuses %j before processor work", async (patch, reason) => {
    const h = harness();
    await expect(
      h.runtime.create({ ...createInput, ...patch, quoteFingerprint: h.quote.quote_fingerprint }, context),
    ).rejects.toThrow(reason);
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
  });
  it.each(["not-active", "accepted", "unaccepted"] as const)(
    "evaluates the payments-terms result %s",
    async (paymentsTerms) => {
      const h = harness({
        walletFundingEligibilityResolver: {
          resolve: async () => ({ goodStanding: true, accountCreatedAt: "2020-01-01T00:00:00.000Z", paymentsTerms }),
        },
      });
      const attempt = h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
      if (paymentsTerms === "unaccepted") {
        await expect(attempt).rejects.toThrow("funding_payments_terms_required");
        expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
      } else {
        expect((await attempt).outcome).toBe("created");
        expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
      }
    },
  );
  it("refuses suspended accounts and unapproved production", async () => {
    const suspended = harness({
      walletFundingEligibilityResolver: {
        resolve: async () => ({ goodStanding: false, accountCreatedAt: null, paymentsTerms: "accepted" }),
      },
    });
    await expect(suspended.runtime.create(createInput, context)).rejects.toThrow(
      "funding_account_not_in_good_standing",
    );
    const production = harness({ environment: { DEPLOYMENT_ENVIRONMENT: "production" } });
    await expect(production.runtime.create(createInput, context)).rejects.toThrow("funding_production_not_approved");
  });
  it("closes policy values recursively, including the limits-bypass negative controls", () => {
    expect(decodeWalletFundingLimits(defaultWalletFundingLimits)).toEqual(defaultWalletFundingLimits);
    for (const value of [
      { ...defaultWalletFundingLimits, bypass: true },
      { ...defaultWalletFundingLimits, allowedMethods: ["card", "card"] },
      { ...defaultWalletFundingLimits, allowedMethods: ["bank-account", "link"] },
      { ...defaultWalletFundingLimits, allowedCurrencies: [{ code: "usd", bypass: true }] },
      { ...defaultWalletFundingLimits, minimumAmount: "0.00" },
      { ...defaultWalletFundingLimits, maximumAmount: "4.00" },
      { ...defaultWalletFundingLimits, rollingWindowDays: 29 },
      { ...defaultWalletFundingLimits, rollingWindowDays: 31 },
      { ...defaultWalletFundingLimits, rollingWindowDays: "30" },
    ])
      expect(() => decodeWalletFundingLimits(value)).toThrow("funding_limits_invalid");
  });
});

describe("wallet-funding-prepaid-balance-switch", () => {
  const confirmed = { ...createInput, quoteFingerprint: harness().quote.quote_fingerprint };
  it.each([
    ["off", { acceptsFunding: () => false }],
    ["not bound", undefined],
  ] as const)("refuses to quote or charge while Settlement's setting is %s", async (_name, prepaidBalanceSwitch) => {
    const h = harness({ prepaidBalanceSwitch });
    for (const input of [createInput, confirmed])
      await expect(h.runtime.create(input, context)).rejects.toMatchObject({ code: "funding_prepaid_balance_off" });
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
    expect(await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).toEqual([]);
    expect(await h.runtime.availability(identity.accountId)).toEqual({
      available: false,
      reason: "funding_prepaid_balance_off",
    });
  });
  it("hands out no card secret for a funding started before the setting was turned off", async () => {
    let on = true;
    const h = harness({ prepaidBalanceSwitch: { acceptsFunding: () => on } });
    await h.runtime.create(confirmed, context);
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "requires_payment_method"));
    h.gateway.retrieveWalletFundingConfirmation = vi.fn(async () => confirmation);
    expect((await h.runtime.check(identity.accountId, fundingId, context))?.confirmation).toEqual({
      processorClientSecret: "synthetic-client-secret",
      publishableKey: "pk_seed_offline",
    });
    on = false;
    expect(await h.runtime.create(confirmed, context)).toMatchObject({
      outcome: "created",
      processorClientSecret: null,
    });
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      paymentState: "unavailable",
      confirmation: null,
    });
    expect(h.gateway.retrieveWalletFundingConfirmation).toHaveBeenCalledOnce();
  });
  it("cancels an unpaid funding at the next reconciliation once the setting is off, and keeps a paid one", async () => {
    let on = true;
    const h = harness({ prepaidBalanceSwitch: { acceptsFunding: () => on } });
    await h.runtime.create(confirmed, context);
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "requires_payment_method"));
    h.gateway.cancelPayment = vi.fn(async () => providerResult("cancelled", "canceled"));
    await h.runtime.reconcile(context);
    expect(h.gateway.cancelPayment).not.toHaveBeenCalled();
    on = false;
    await h.runtime.reconcile(context);
    expect(h.gateway.cancelPayment).toHaveBeenCalledOnce();
    expect((await h.runtime.stateFor(fundingId)).status).toBe("failed");

    const paid = harness({ prepaidBalanceSwitch: { acceptsFunding: () => false } });
    await paid.captured();
    paid.gateway.cancelPayment = vi.fn(async () => providerResult("cancelled", "canceled"));
    await paid.runtime.reconcile(context);
    expect(paid.gateway.cancelPayment).not.toHaveBeenCalled();
    expect((await paid.runtime.stateFor(fundingId)).status).toBe("captured");
  });
  it("leaves unpaid fundings alone in a process that was never given the setting", async () => {
    const h = harness();
    await h.runtime.create(confirmed, context);
    const unbound = harness({ eventStore: h.store, prepaidBalanceSwitch: undefined });
    unbound.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "requires_payment_method"));
    unbound.gateway.cancelPayment = vi.fn(async () => providerResult("cancelled", "canceled"));
    await unbound.runtime.reconcile(context);
    expect(unbound.gateway.cancelPayment).not.toHaveBeenCalled();
  });
});

describe("wallet-funding-stopped-by-its-limits-policy", () => {
  it("refuses new payments while no method is allowed, and lets a started one be paid", async () => {
    const confirmed = { ...createInput, quoteFingerprint: harness().quote.quote_fingerprint };
    const started = harness();
    await started.runtime.create(confirmed, context);
    const stopped = { resolveLimits: async () => ({ ...defaultWalletFundingLimits, allowedMethods: [] }) };

    const fresh = harness(stopped);
    for (const input of [createInput, confirmed])
      await expect(fresh.runtime.create(input, context)).rejects.toMatchObject({ code: "funding_method_not_allowed" });
    expect(fresh.gateway.createPaymentSession).not.toHaveBeenCalled();
    expect(await fresh.runtime.availability(identity.accountId)).toEqual({
      available: false,
      reason: "funding_method_not_allowed",
    });

    const later = harness({ eventStore: started.store, ...stopped });
    later.gateway.retrievePaymentResult = vi.fn(async () => providerResult("pending", "requires_payment_method"));
    later.gateway.retrieveWalletFundingConfirmation = vi.fn(async () => confirmation);
    later.gateway.cancelPayment = vi.fn(async () => providerResult("cancelled", "canceled"));
    await later.runtime.reconcile(context);
    expect(later.gateway.cancelPayment).not.toHaveBeenCalled();
    expect((await later.runtime.check(identity.accountId, fundingId, context))?.paymentState).toBe("ready");
  });
});

describe("wallet-funding-started-already", () => {
  const confirmed = { ...createInput, quoteFingerprint: harness().quote.quote_fingerprint };
  async function paid() {
    const h = harness();
    await h.runtime.create(confirmed, context);
    await h.runtime.command(
      fundingId,
      { type: "ObserveFunding", outcome: "captured", processorPaymentReference: "pi_synthetic", at },
      context,
    );
    return h;
  }
  it.each<[string, Partial<WalletFundingRuntimeDeps>]>([
    ["the setting was turned off", { prepaidBalanceSwitch: { acceptsFunding: () => false } }],
    ["the fee changed", { checkoutProcessingFeePolicyResolver: undefined }],
    [
      "the limits were lowered",
      { resolveLimits: async () => ({ ...defaultWalletFundingLimits, maximumAmount: "5.00" }) },
    ],
    [
      "the account left good standing",
      {
        walletFundingEligibilityResolver: {
          resolve: async () => ({ goodStanding: false, accountCreatedAt: null, paymentsTerms: "accepted" }),
        },
      },
    ],
  ])("answers with the paid payment when it is sent again after %s", async (_name, change) => {
    const later = harness({ eventStore: (await paid()).store, ...change });
    for (const input of [confirmed, createInput])
      expect(await later.runtime.create(input, context)).toMatchObject({
        outcome: "created",
        funding: { capturedAt: at, status: "captured" },
        processorClientSecret: null,
      });
    expect(later.gateway.createPaymentSession).not.toHaveBeenCalled();
  });
  it("answers with a payment whose creation answer was lost, and creates no other", async () => {
    const h = harness();
    vi.mocked(h.gateway.createPaymentSession).mockRejectedValueOnce(new Error("synthetic timeout"));
    await h.runtime.create(confirmed, context);
    const later = harness({ eventStore: h.store, prepaidBalanceSwitch: { acceptsFunding: () => false } });
    expect(await later.runtime.create(confirmed, context)).toMatchObject({
      outcome: "reconciliation-required",
      processorClientSecret: null,
    });
    expect(later.gateway.createPaymentSession).not.toHaveBeenCalled();
  });
  it("still answers with the payment when its card secret cannot be read", async () => {
    const h = harness();
    await h.runtime.create(confirmed, context);
    h.gateway.retrieveWalletFundingConfirmation = vi.fn(async () => {
      throw new Error("synthetic outage");
    });
    expect(await h.runtime.create(confirmed, context)).toMatchObject({
      outcome: "created",
      processorClientSecret: null,
    });
  });
  it.each([
    ["another account", { accountId: "acc_other" as const }],
    ["another amount", { requestedAmount: "11.00" }],
    ["another saved card", { savedInstrumentId: "sci_other" }],
    ["another quote", { quoteFingerprint: "synthetic-other" }],
  ])("refuses the same id for %s without provider work", async (_name, patch) => {
    const h = await paid();
    h.gateway.retrieveWalletFundingConfirmation = vi.fn(async () => confirmation);
    await expect(h.runtime.create({ ...confirmed, ...patch }, context)).rejects.toMatchObject({
      code: "funding_identity_conflict",
    });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
    expect(h.gateway.retrieveWalletFundingConfirmation).not.toHaveBeenCalled();
  });
  it("checks a funding that was quoted and never started like a new one", async () => {
    const h = harness();
    await h.runtime.command(
      fundingId,
      {
        type: "Quote",
        quote: {
          fundingId,
          accountId: identity.accountId,
          requestedAmount: "10.00",
          feeAmount: h.quote.marketplace_checkout_fee_amount,
          grossAmount: h.quote.processor_amount,
          currencyCode: "usd",
          quoteFingerprint: h.quote.quote_fingerprint,
          quotedAt: at,
          savedInstrumentId: null,
        },
      },
      context,
    );
    const off = harness({ eventStore: h.store, prepaidBalanceSwitch: { acceptsFunding: () => false } });
    await expect(off.runtime.create(confirmed, context)).rejects.toMatchObject({ code: "funding_prepaid_balance_off" });
  });
});

describe("wallet-funding-availability", () => {
  const spent = (amount: string): PgTransactionalPool => {
    const query: PgQueryFunction = async <Row>(sql: string) => ({
      rows: (sql.includes("COALESCE(sum") ? [{ amount }] : []) as Row[],
    });
    return { query, connect: async () => ({ query, release: () => {} }) };
  };
  it("states the smallest and largest amount this account can add now", async () => {
    expect(await harness().runtime.availability(identity.accountId)).toEqual({
      available: true,
      currencyCode: "usd",
      minimumAmount: "5.00",
      maximumAmount: "500.00",
      rollingRemainingAmount: "2000.00",
      maximumBalanceAmount: "2000.00",
      balanceRemainingAmount: "2000.00",
      newAccount: null,
      allowedMethods: ["card"],
      spendWaitHours: { card: 0, "bank-account": 0 },
    });
    expect(await harness({ pool: spent("1900.00") }).runtime.availability(identity.accountId)).toMatchObject({
      available: true,
      maximumAmount: "100.00",
      rollingRemainingAmount: "100.00",
    });
    expect(await harness({ pool: spent("1995.01") }).runtime.availability(identity.accountId)).toEqual({
      available: false,
      reason: "funding_rolling_limit_exceeded",
      maximumBalanceAmount: "2000.00",
      balanceRemainingAmount: "2000.00",
      newAccount: null,
      allowedMethods: ["card"],
      spendWaitHours: { card: 0, "bank-account": 0 },
    });
  });
  it("refuses a quote the thirty-day limit would refuse later", async () => {
    await expect(harness({ pool: spent("1990.01") }).runtime.create(createInput, context)).rejects.toMatchObject({
      code: "funding_rolling_limit_exceeded",
    });
  });
  it.each([
    ["not-active", "funding_payments_terms_not_active"],
    ["unaccepted", "funding_payments_terms_required"],
    ["accepted", null],
  ] as const)("in production, answers %s Payments Terms with %s", async (paymentsTerms, reason) => {
    const h = harness({
      environment: {
        DEPLOYMENT_ENVIRONMENT: "production",
        PRODUCTION_WALLET_FUNDING_APPROVED: "true",
        PRODUCTION_WALLET_FUNDING_REFERENCE: "synthetic",
      },
      walletFundingEligibilityResolver: {
        resolve: async () => ({ goodStanding: true, accountCreatedAt: "2020-01-01T00:00:00.000Z", paymentsTerms }),
      },
    });
    expect(await h.runtime.availability(identity.accountId)).toMatchObject(
      reason ? { available: false, reason } : { available: true },
    );
    if (reason) await expect(h.runtime.create(createInput, context)).rejects.toMatchObject({ code: reason });
  });
});

describe("wallet-funding-check", () => {
  async function created() {
    const h = harness();
    await h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
    h.gateway.retrieveWalletFundingConfirmation = vi.fn(async () => confirmation);
    return h;
  }
  it.each([
    ["pending", "requires_payment_method", "ready", true],
    ["pending", "requires_action", "ready", true],
    ["failed", "requires_payment_method", "declined", true],
    ["pending", "processing", "processing", false],
    ["authorized", "requires_capture", "processing", false],
    ["captured", "succeeded", "captured", false],
    ["cancelled", "canceled", "closed", false],
    ["unknown", "synthetic-new-status", "unknown", false],
  ] as const)("reports provider outcome %s (%s) as %s", async (outcome, processorStatus, paymentState, payable) => {
    const h = await created();
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult(outcome, processorStatus));
    const checked = await h.runtime.check(identity.accountId, fundingId, context);
    expect(checked).toMatchObject({ paymentState });
    expect(Boolean(checked?.confirmation)).toBe(payable);
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
  });
  it("says a retry after a decline is processing, not declined", async () => {
    const h = await created();
    h.gateway.retrievePaymentResult = vi
      .fn()
      .mockResolvedValueOnce(providerResult("failed", "requires_payment_method"))
      .mockResolvedValue(providerResult("pending", "processing"));
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({ paymentState: "declined" });
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({ paymentState: "processing" });
  });
  it("records a capture the webhook has not delivered yet, once", async () => {
    const h = await created();
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("captured", "succeeded"));
    await Promise.all([1, 2].map(() => h.runtime.check(identity.accountId, fundingId, context)));
    await h.runtime.check(identity.accountId, fundingId, context);
    const events = await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` });
    expect(events.filter((event) => event.eventType === "payments.wallet-funding-captured")).toHaveLength(1);
  });
  it.each([
    ["another amount", { amount: "0.01" }],
    ["money that already went back", { returnedMoney: "all" }],
  ] as const)("answers unknown for a capture of %s, and records none", async (_case, patch) => {
    const h = await created();
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("captured", "succeeded", patch));
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      paymentState: "unknown",
      confirmation: null,
    });
    expect((await h.runtime.stateFor(fundingId)).capturedAt).toBeNull();
  });
  it("answers unknown when the provider cannot be reached, keeps the recorded state and logs why without secrets", async () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = await created();
      h.gateway.retrievePaymentResult = vi.fn(async () => {
        throw new ProviderAdapterError("provider_unavailable", "synthetic outage sk_live_synthetic_secret", 503);
      });
      expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
        status: "pending-confirmation",
        paymentState: "unknown",
        confirmation: null,
      });
      expect(logged).toHaveBeenCalledExactlyOnceWith(
        "[payments] a wallet funding could not be checked",
        expect.objectContaining({ fundingId, error: "ProviderAdapterError", providerStatus: 503 }),
      );
      expect(JSON.stringify(logged.mock.calls)).not.toContain("synthetic_secret");
    } finally {
      logged.mockRestore();
    }
  });
  it("finds a payment whose creation answer was lost, without creating another", async () => {
    const h = harness();
    vi.mocked(h.gateway.createPaymentSession).mockRejectedValueOnce(new Error("synthetic timeout"));
    const input = { ...createInput, quoteFingerprint: h.quote.quote_fingerprint };
    expect((await h.runtime.create(input, context)).outcome).toBe("reconciliation-required");
    h.gateway.retrievePaymentResultByPaymentId = vi.fn(async () => null);
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({ paymentState: "unknown" });
    h.gateway.retrievePaymentResultByPaymentId = vi.fn(async () =>
      providerResult("pending", "requires_payment_method"),
    );
    h.gateway.retrieveWalletFundingConfirmation = vi.fn(async () => confirmation);
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      paymentState: "ready",
      confirmation: { processorClientSecret: "synthetic-client-secret" },
    });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
  });
  it("shows another account nothing", async () => {
    const h = await created();
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("captured", "succeeded"));
    expect(await h.runtime.get("acc_other", fundingId)).toBeNull();
    expect(await h.runtime.check("acc_other", fundingId, context)).toBeNull();
    expect(h.gateway.retrievePaymentResult).not.toHaveBeenCalled();
  });
});

describe("wallet-funding-never-created", () => {
  const hours = (count: number) => new Date(Date.parse(at) + count * 60 * 60 * 1000);
  const unknown = { fundingId, classification: "funding-provider-outcome-unknown" };
  /** A funding whose creation request failed at `at`, read again by a job whose clock can be moved. */
  async function unanswered(options: Partial<WalletFundingRuntimeDeps> = {}) {
    const released: unknown[] = [];
    const query: PgQueryFunction = async <Row>(sql: string, values?: readonly unknown[]) => {
      if (sql.includes("SET released = true")) released.push(values?.[0]);
      const rows = sql.includes("COALESCE(sum")
        ? [{ amount: "0.00" }]
        : sql.includes("ORDER BY reconciled_at")
          ? [{ funding_id: fundingId }]
          : [];
      return { rows: rows as Row[] };
    };
    let clock = new Date(at);
    const h = harness({
      pool: { query, connect: async () => ({ query, release: () => {} }) },
      now: () => clock,
      ...options,
    });
    vi.mocked(h.gateway.createPaymentSession).mockRejectedValueOnce(new Error("synthetic timeout"));
    const confirmed = { ...createInput, quoteFingerprint: h.quote.quote_fingerprint };
    expect((await h.runtime.create(confirmed, context)).outcome).toBe("reconciliation-required");
    const lookup = vi.fn<NonNullable<PaymentProcessorGateway["retrievePaymentResultByPaymentId"]>>(async () => null);
    h.gateway.retrievePaymentResultByPaymentId = lookup;
    return {
      ...h,
      confirmed,
      lookup,
      released,
      wait: (count: number) => {
        clock = hours(count);
      },
      failures: async () =>
        (await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).filter(
          (event) => event.eventType === "payments.wallet-funding-failed",
        ),
    };
  }
  it("ends a funding the processor holds no payment for a day after it was asked, and frees its amount", async () => {
    const h = await unanswered();
    h.wait(24);
    expect((await h.runtime.reconcile(context)).attention).toEqual([unknown]);
    expect(h.released).toEqual([]);
    h.wait(24.01);
    expect((await h.runtime.reconcile(context)).attention).toEqual([]);
    expect(h.released).toEqual([fundingId]);
    expect(await h.failures()).toMatchObject([
      { payload: { reason: "never_created", processorPaymentReference: null, requestedAmount: "10.00" } },
    ]);

    h.lookup.mockClear();
    expect(await h.runtime.check(identity.accountId, fundingId, context)).toMatchObject({
      status: "failed",
      paymentState: "closed",
      confirmation: null,
    });
    expect((await h.runtime.reconcile(context)).attention).toEqual([]);
    expect(await h.failures()).toHaveLength(1);
    expect(h.lookup).not.toHaveBeenCalled();
    expect(await h.runtime.create(h.confirmed, context)).toMatchObject({ processorClientSecret: null });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
  });
  it("keeps following a payment the processor does hold", async () => {
    const h = await unanswered();
    h.lookup.mockResolvedValue(providerResult("pending", "processing"));
    h.gateway.cancelPayment = vi.fn(async () => providerResult("pending", "processing"));
    h.wait(48);
    expect((await h.runtime.reconcile(context)).attention).toEqual([]);
    expect(await h.runtime.stateFor(fundingId)).toMatchObject({
      status: "pending-confirmation",
      processorPaymentReference: "pi_synthetic",
    });
    expect(h.released).toEqual([]);
  });
  it("ends nothing while the processor cannot be read or cannot be asked by funding", async () => {
    const h = await unanswered();
    h.wait(48);
    h.lookup.mockRejectedValueOnce(new Error("synthetic unreadable answer"));
    expect((await h.runtime.reconcile(context)).attention).toEqual([
      { fundingId, classification: "funding-reconciliation-required" },
    ]);
    h.gateway.retrievePaymentResultByPaymentId = undefined;
    expect((await h.runtime.reconcile(context)).attention).toEqual([unknown]);
    expect(await h.failures()).toEqual([]);
    expect(h.released).toEqual([]);
  });
  it("counts the day from the request, not from an older quote or from the setting being turned off", async () => {
    let on = true;
    const h = await unanswered({ prepaidBalanceSwitch: { acceptsFunding: () => on } });
    on = false;
    h.wait(1);
    expect((await h.runtime.reconcile(context)).attention).toEqual([unknown]);

    const late = harness({ now: () => hours(30) });
    const { quote } = await h.runtime.stateFor(fundingId);
    await late.runtime.command(fundingId, { type: "Quote", quote: quote! }, context);
    await late.runtime.command(fundingId, { type: "ClaimCreation", at: hours(29).toISOString() }, context);
    late.gateway.retrievePaymentResultByPaymentId = vi.fn(async () => null);
    expect((await late.runtime.reconcile(context)).attention).toEqual([unknown]);
    expect(await h.failures()).toEqual([]);
    expect((await late.runtime.stateFor(fundingId)).status).toBe("quoted");
  });
  it("lets a payment recorded while the processor was being asked stand", async () => {
    const h = await unanswered();
    h.wait(48);
    h.lookup.mockImplementation(async () => {
      await h.runtime.command(
        fundingId,
        { type: "RecordCreated", processorPaymentReference: "pi_synthetic", processorRedirectUrl: null },
        context,
      );
      return null;
    });
    expect((await h.runtime.reconcile(context)).attention).toEqual([unknown]);
    expect(await h.failures()).toEqual([]);
    expect(h.released).toEqual([]);
  });
  it("does not release room when a payment is recorded just after the never-created event", async () => {
    const memory = createInMemoryEventStore().eventStore;
    let recordPayment: () => Promise<void>;
    const h = await unanswered({
      eventStore: {
        ...memory,
        appendToStream: async (input) => {
          const appended = await memory.appendToStream(input);
          if (input.events.some((event) => event.eventType === "payments.wallet-funding-failed")) await recordPayment();
          return appended;
        },
      },
    });
    recordPayment = async () => {
      await h.runtime.command(
        fundingId,
        { type: "RecordCreated", processorPaymentReference: "pi_synthetic", processorRedirectUrl: null },
        context,
      );
    };
    h.wait(48);
    expect((await h.runtime.reconcile(context)).attention).toEqual([unknown]);
    expect((await h.runtime.stateFor(fundingId)).processorPaymentReference).toBe("pi_synthetic");
    expect(h.released).toEqual([]);
  });
  it("still counts a payment the processor reports after the funding was ended", async () => {
    const h = await unanswered();
    h.wait(48);
    await h.runtime.reconcile(context);
    await h.runtime.processWebhook(
      refundWebhook({
        eventId: "evt_synthetic_late",
        kind: "payment-captured",
        processorStatus: "succeeded",
        amount: h.quote.processor_amount,
      }),
      context,
    );
    expect(await h.runtime.stateFor(fundingId)).toMatchObject({
      status: "captured",
      capturedAt: at,
      processorPaymentReference: "pi_synthetic",
    });
  });
});

describe("wallet-funding-refund-bounded (synthetic authority, not Settlement proof)", () => {
  it("only thrown reserve unavailability returns HTTP 202 and reconcile retries the same identity", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.authority.reserve).mockRejectedValueOnce(new Error("synthetic reserve timeout"));
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        tenantId: "tnt_synthetic",
        accountId: "acc_synthetic",
        userId: "usr_synthetic",
        sessionId: "synthetic",
        membershipId: "synthetic",
        roleKey: "owner",
        permissions: ["orders.manage"],
      });
      c.set("context", context);
      await next();
    });
    app.route("/", createWalletFundingRoutes({ ...h.runtime, refund: () => h.runtime.refund(identity, context) }));
    const response = await app.request("/wallet-fundings/wfp_01ARZ3NDEKTSV4RRFFQ69G5FAV/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refundId: "wfr_01ARZ3NDEKTSV4RRFFQ69G5FAV", amount: "2.00" }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ refund: { status: "intent", exception: "authority-unavailable" } });
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
    await h.runtime.reconcile(context);
    expect(h.authority.reserve).toHaveBeenCalledTimes(2);
    expect(h.authority.reserve).toHaveBeenNthCalledWith(2, identity);
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("committed");
  });
  it("a refusal appended after reservation cannot overwrite, free or strand the grant", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.command(fundingId, { type: "RequestRefund", identity, at }, context);
    const reservation = { ...identity, reservationId: "synthetic-order-grant-first" };
    await h.runtime.command(fundingId, { type: "ReserveRefund", reservation, at }, context);
    const reserved = (await h.runtime.stateFor(fundingId)).refunds[identity.refundId];
    const refused = await h.runtime.command(
      fundingId,
      { type: "RecordRefundException", refundId: identity.refundId, exception: "authority-refused", at },
      context,
    );
    expect(refused.newEvents).toEqual([]);
    expect(refused.state.refunds[identity.refundId]).toEqual(reserved);
    await h.runtime.refund(identity, context);
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect(h.authority.reserve).not.toHaveBeenCalled();
    expect(h.authority.release).not.toHaveBeenCalled();
  });
  it("a grant appended after refusal is exact deduplicated attention, never adoption or release", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.authority.reserve).mockResolvedValueOnce({ outcome: "refused", reason: "unavailable" });
    await h.runtime.refund(identity, context);
    const reservation = { ...identity, reservationId: "synthetic-order-refusal-first" };
    const grant = { type: "ReserveRefund" as const, reservation, at };
    await Promise.all([h.runtime.command(fundingId, grant, context), h.runtime.command(fundingId, grant, context)]);
    const restarted = harness({
      eventStore: h.store,
      processorGateway: h.gateway,
      prepaidRefundAuthority: h.authority,
    });
    await restarted.runtime.command(fundingId, { ...grant, at: "2026-09-28T00:00:00.000Z" }, context);
    await restarted.runtime.refund(identity, context);
    await restarted.runtime.reconcile(context);
    const state = await restarted.runtime.stateFor(fundingId);
    expect(state.refunds[identity.refundId]).toMatchObject({ status: "refused", reservationId: null });
    expect(state.refundAttention).toEqual([{ reason: "reservation-after-refusal", reservation, at }]);
    expect(state.refundedAmount).toBe("0.00");
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
    expect(h.authority.commit).not.toHaveBeenCalled();
    expect(h.authority.release).not.toHaveBeenCalled();
    expect(
      (await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).filter(
        (e) => e.eventType === "payments.wallet-funding-refund-attention-recorded",
      ),
    ).toHaveLength(1);
  });
  it.each(["refusal-first", "grant-first"] as const)(
    "route/sweep reserve race converges in %s append order",
    async (order) => {
      const h = harness();
      await h.captured();
      await h.runtime.command(fundingId, { type: "RequestRefund", identity, at }, context);
      type Result = Awaited<ReturnType<PrepaidRefundAuthority["reserve"]>>;
      let grant!: (result: Result) => void;
      let refuse!: (result: Result) => void;
      let firstEntered!: () => void;
      let entered!: () => void;
      const grantEntered = new Promise<void>((resolve) => {
        firstEntered = resolve;
      });
      const bothEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const grantResult = new Promise<Result>((resolve) => {
        grant = resolve;
      });
      const refusalResult = new Promise<Result>((resolve) => {
        refuse = resolve;
      });
      vi.mocked(h.authority.reserve)
        .mockImplementationOnce(() => {
          firstEntered();
          return grantResult;
        })
        .mockImplementationOnce(() => {
          entered();
          return refusalResult;
        });
      const granting = h.runtime.refund(identity, context);
      await grantEntered;
      const refusing = h.runtime.reconcile(context);
      await bothEntered;
      const reservation = { ...identity, reservationId: "synthetic-race-reservation" };
      if (order === "refusal-first") {
        refuse({ outcome: "refused", reason: "insufficient-unspent" });
        await refusing;
        grant({ outcome: "reserved", reservation });
        await granting;
      } else {
        grant({ outcome: "reserved", reservation });
        await granting;
        refuse({ outcome: "refused", reason: "insufficient-unspent" });
        await refusing;
      }
      const state = await h.runtime.stateFor(fundingId);
      expect(state.refunds[identity.refundId].status).toBe(order === "refusal-first" ? "refused" : "committed");
      expect(h.gateway.createRefund).toHaveBeenCalledTimes(order === "refusal-first" ? 0 : 1);
      expect(state.refundAttention).toEqual(
        order === "refusal-first" ? [{ reason: "reservation-after-refusal", reservation, at }] : [],
      );
      expect(h.authority.release).not.toHaveBeenCalled();
    },
  );
  it("replays an old refused intent as terminal before cap, reuse or sweep, with no fictitious release", async () => {
    const h = harness();
    await h.captured();
    const streamId = `payments.wallet-funding-${fundingId}`;
    const events = await h.store.readStream({ streamId });
    await h.store.appendToStream({
      streamId,
      expectedVersion: events.length,
      context,
      events: [
        {
          eventType: "payments.wallet-funding-refund-operation-recorded",
          payload: { ...refundIntent({ ...identity, amount: "10.00" }, at), exception: "authority-refused" },
        },
      ],
    });
    const restarted = harness({
      eventStore: h.store,
      processorGateway: h.gateway,
      prepaidRefundAuthority: h.authority,
    });
    await restarted.runtime.refund({ ...identity, amount: "10.00" }, context);
    await restarted.runtime.reconcile(context);
    expect(h.authority.reserve).not.toHaveBeenCalled();
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
    expect(h.authority.release).not.toHaveBeenCalled();
    await restarted.runtime.refund({ ...identity, refundId: "wfr_new", amount: "10.00" }, context);
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
  });
  it("terminal refusal survives a granting authority, same-id retry, reconcile and restart", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.authority.reserve).mockResolvedValueOnce({ outcome: "refused", reason: "insufficient-unspent" });
    const refused = await h.runtime.refund(identity, context);
    expect(refused.status).toBe("refused");
    await h.runtime.reconcile(context);
    await h.runtime.refund(identity, context);
    const restarted = harness({
      eventStore: h.store,
      processorGateway: h.gateway,
      prepaidRefundAuthority: h.authority,
    });
    await restarted.runtime.reconcile(context);
    await restarted.runtime.refund(identity, context);
    expect(h.authority.reserve).toHaveBeenCalledOnce();
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
    expect(h.authority.release).not.toHaveBeenCalled();
    expect((await restarted.runtime.stateFor(fundingId)).refunds[identity.refundId]).toEqual(refused);
  });
  it("a refused identity consumes no principal while a new identity is reserved exactly once", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.authority.reserve).mockResolvedValueOnce({ outcome: "refused", reason: "insufficient-unspent" });
    await h.runtime.refund({ ...identity, amount: "10.00" }, context);
    const next = { ...identity, refundId: "wfr_new", amount: "10.00" };
    await Promise.all([h.runtime.refund(next, context), h.runtime.refund(next, context)]);
    expect((await h.runtime.stateFor(fundingId)).refunds.wfr_new.status).toBe("committed");
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect(h.commits.size).toBe(1);
  });
  it("durably reserves before one provider call, one fact and an idempotent commit across retries", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.gateway.createRefund).mockImplementation(async () => {
      const op = (await h.runtime.stateFor(fundingId)).refunds[identity.refundId];
      expect(op.status).toBe("submitting");
      expect(op.reservationId).toBe("synthetic:wfr_synthetic");
      h.calls.push("provider");
      return { processorName: "stripe", processorRefundReference: "re_synthetic", processorStatus: "succeeded" };
    });
    const [a, b] = await Promise.all([h.runtime.refund(identity, context), h.runtime.refund(identity, context)]);
    await h.runtime.refund(identity, context);
    expect([a.status, b.status]).toContain("committed");
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect(h.calls.indexOf("reserve")).toBeLessThan(h.calls.indexOf("provider"));
    expect(h.commits.size).toBe(1);
    expect(
      (await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).filter(
        (e) => e.eventType === "payments.wallet-funding-refunded",
      ),
    ).toHaveLength(1);
    expect(h.releases.size).toBe(0);
  });
  it("refuses mismatched replay and principal over-refunds", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.refund(identity, context);
    await expect(h.runtime.refund({ ...identity, amount: "3.00" }, context)).rejects.toThrow(
      "refund_identity_conflict",
    );
    await expect(h.runtime.refund({ ...identity, refundId: "wfr_other", amount: "9.00" }, context)).rejects.toThrow(
      "funding_refund_exceeds_requested",
    );
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
  });
  it.each(["default", "refused", "typed-unavailable", "identity-conflict", "unavailable", "malformed"] as const)(
    "%s authority makes zero provider calls",
    async (mode) => {
      const synthetic: PrepaidRefundAuthority = {
        reserve: async (input) => {
          if (mode === "unavailable") throw new Error("synthetic transport failure with sensitive text");
          if (mode === "malformed")
            return { outcome: "reserved", reservation: { ...input, amount: "1.00", reservationId: "synthetic" } };
          return {
            outcome: "refused",
            reason:
              mode === "typed-unavailable"
                ? "unavailable"
                : mode === "identity-conflict"
                  ? "identity-conflict"
                  : "insufficient-unspent",
          };
        },
        commit: async () => ({ outcome: "committed" }),
        release: async () => ({ outcome: "released" }),
        credit: async () => ({ outcome: "credited" }),
        settleOutside: async () => ({ outcome: "not-settled" }),
      };
      const h = harness({ prepaidRefundAuthority: mode === "default" ? undefined : synthetic });
      await h.captured();
      const result = await h.runtime.refund(identity, context);
      expect(result.status).toBe(mode === "unavailable" ? "intent" : "refused");
      expect(result.exception).toBe(
        mode === "unavailable"
          ? "authority-unavailable"
          : mode === "malformed"
            ? "malformed-grant"
            : "authority-refused",
      );
      await h.runtime.reconcile(context);
      expect(h.gateway.createRefund).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain("sensitive");
    },
  );
  it("reserve-bypass negative control cannot claim provider submission", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.command(fundingId, { type: "RequestRefund", identity, at }, context);
    const result = await h.runtime.command(
      fundingId,
      { type: "ClaimRefundSubmission", refundId: identity.refundId, at },
      context,
    );
    expect(result.newEvents).toHaveLength(0);
    expect(result.state.refunds[identity.refundId].status).toBe("intent");
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
  });
  it.each(["pending", "unknown"] as const)(
    "%s keeps its reservation and recovery never blindly resubmits",
    async (status) => {
      const h = harness();
      await h.captured();
      vi.mocked(h.gateway.createRefund).mockResolvedValue({
        processorName: "stripe",
        processorRefundReference: "re_synthetic",
        processorStatus: status,
      });
      expect((await h.runtime.refund(identity, context)).status).toBe(status);
      await h.runtime.reconcile(context);
      await h.runtime.refund(identity, context);
      expect(h.gateway.createRefund).toHaveBeenCalledOnce();
      expect(h.commits.size).toBe(0);
      expect(h.releases.size).toBe(0);
    },
  );
  it("recovers after a transport ambiguity by exact refund lookup", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.gateway.createRefund).mockRejectedValue(new Error("synthetic transport"));
    await h.runtime.refund(identity, context);
    h.gateway.retrieveWalletFundingRefund = vi.fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>>(
      async () => ({
        outcome: "found",
        refund: {
          fundingId,
          refundId: identity.refundId,
          processorPaymentReference: "pi_synthetic",
          processorRefundReference: "re_synthetic",
          amount: "2.00",
          currencyCode: "usd",
          status: "succeeded",
        },
      }),
    );
    await h.runtime.reconcile(context);
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("committed");
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect(h.releases.size).toBe(0);
  });
  it("delayed commit keeps durable success and retries only the authority", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.authority.commit).mockRejectedValueOnce(new Error("synthetic unavailable"));
    expect((await h.runtime.refund(identity, context)).status).toBe("success-awaiting-commit");
    await h.runtime.reconcile(context);
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("committed");
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect(h.releases.size).toBe(0);
  });
  it.each(["failed", "cancelled"] as const)(
    "%s releases only after durable terminal evidence",
    async (processorStatus) => {
      const h = harness();
      await h.captured();
      vi.mocked(h.gateway.createRefund).mockResolvedValue({
        processorName: "stripe",
        processorRefundReference: "re_synthetic",
        processorStatus,
      });
      expect((await h.runtime.refund(identity, context)).status).toBe("released");
      await h.runtime.refund(identity, context);
      expect(h.releases.size).toBe(1);
      expect(h.gateway.createRefund).toHaveBeenCalledOnce();
      await expect(
        h.runtime.command(
          fundingId,
          {
            type: "ObserveRefund",
            observation: {
              refundId: identity.refundId,
              processorRefundReference: "re_synthetic",
              amount: "2.00",
              currencyCode: "usd",
              status: "succeeded",
              evidenceId: "synthetic-late-success",
              at,
            },
          },
          context,
        ),
      ).resolves.toMatchObject({
        // The processor reports a refund as paid before it reports it failed, so a success for the
        // same reference that arrives after the failure is only late. It moves nothing.
        state: {
          refundedAmount: "0.00",
          refunds: { [identity.refundId]: { status: "released" } },
          refundAttention: [],
        },
      });
      expect(h.releases.size).toBe(1);
      expect(h.commits.size).toBe(0);
    },
  );
  it("late pending cannot downgrade committed success", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.refund(identity, context);
    await h.runtime.command(
      fundingId,
      {
        type: "ObserveRefund",
        observation: {
          refundId: identity.refundId,
          processorRefundReference: "re_synthetic",
          amount: "2.00",
          currencyCode: "usd",
          status: "pending",
          evidenceId: "synthetic-late-pending",
          at,
        },
      },
      context,
    );
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("committed");
  });
  it.each(["reserved", "submitting", "success-awaiting-commit"] as const)(
    "recovers a crash before persisting %s without changing refund identity",
    async (phase) => {
      const memory = createInMemoryEventStore().eventStore;
      let injectCrash = false;
      const store: EventStore = {
        ...memory,
        appendToStream: async (input) => {
          if (
            injectCrash &&
            input.events.some(
              (event) =>
                event.eventType === "payments.wallet-funding-refund-operation-recorded" &&
                event.payload.status === phase,
            )
          ) {
            injectCrash = false;
            throw new Error("synthetic crash boundary");
          }
          return memory.appendToStream(input);
        },
      };
      const h = harness({ eventStore: store });
      await h.captured();
      injectCrash = true;
      await expect(h.runtime.refund(identity, context)).rejects.toThrow("synthetic crash boundary");
      const before = await h.runtime.stateFor(fundingId);
      expect(before.refunds[identity.refundId].amount).toBe("2.00");
      h.gateway.retrieveWalletFundingRefund = vi.fn<
        NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>
      >(async () => ({
        outcome: "found",
        refund: {
          fundingId,
          refundId: identity.refundId,
          processorPaymentReference: "pi_synthetic",
          processorRefundReference: "re_synthetic",
          amount: "2.00",
          currencyCode: "usd",
          status: "succeeded",
        },
      }));
      const restarted = harness({
        eventStore: store,
        pool: h.pool,
        processorGateway: h.gateway,
        prepaidRefundAuthority: h.authority,
      });
      await restarted.runtime.reconcile(context);
      expect((await restarted.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("committed");
      expect(h.gateway.createRefund).toHaveBeenCalledOnce();
      expect(h.commits.size).toBe(1);
      expect(h.releases.size).toBe(0);
    },
  );
  it("elapsed months never release an unknown provider submission", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.gateway.createRefund).mockRejectedValue(new Error("synthetic unknown outcome"));
    await h.runtime.refund(identity, context);
    const restarted = harness({
      eventStore: h.store,
      pool: h.pool,
      processorGateway: h.gateway,
      prepaidRefundAuthority: h.authority,
      now: () => new Date("2027-02-01T00:00:00Z"),
    });
    const result = await restarted.runtime.reconcile(context);
    expect(result.attention).toContainEqual({
      fundingId,
      refundId: identity.refundId,
      classification: "refund-provider-outcome-unknown",
    });
    expect(h.releases.size).toBe(0);
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
  });
  it("a crash after the submission claim never blindly submits or releases, including a wrong-refund lookup", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.command(fundingId, { type: "RequestRefund", identity, at }, context);
    const reserved = await h.authority.reserve(identity);
    if (reserved.outcome !== "reserved") throw new Error("synthetic reservation required");
    await h.runtime.command(fundingId, { type: "ReserveRefund", reservation: reserved.reservation, at }, context);
    await h.runtime.command(fundingId, { type: "ClaimRefundSubmission", refundId: identity.refundId, at }, context);
    h.gateway.retrieveWalletFundingRefund = vi
      .fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>>()
      // A complete list without the refund frees nothing here: no refusal is on record.
      .mockResolvedValueOnce({ outcome: "absent", evidenceId: "req_synthetic", refunds: [] })
      .mockResolvedValueOnce({
        outcome: "found",
        refund: {
          fundingId,
          refundId: "wfr_wrong",
          processorPaymentReference: "pi_synthetic",
          processorRefundReference: "re_wrong",
          amount: identity.amount,
          currencyCode: "usd",
          status: "succeeded",
        },
      });
    for (let attempt = 0; attempt < 2; attempt++) {
      const recovery = await h.runtime.reconcile(context);
      expect(recovery.attention).toContainEqual({
        fundingId,
        refundId: identity.refundId,
        classification: "refund-provider-outcome-unknown",
      });
    }
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("submitting");
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
    expect(h.commits.size).toBe(0);
    expect(h.releases.size).toBe(0);
  });
  it("failure-awaiting-release retries only release after an authority outage", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.gateway.createRefund).mockResolvedValue({
      processorName: "stripe",
      processorRefundReference: "re_synthetic",
      processorStatus: "failed",
    });
    vi.mocked(h.authority.release).mockRejectedValueOnce(new Error("synthetic outage"));
    expect((await h.runtime.refund(identity, context)).status).toBe("failure-awaiting-release");
    await h.runtime.reconcile(context);
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("released");
    expect(h.gateway.createRefund).toHaveBeenCalledOnce();
    expect(h.releases.size).toBe(1);
  });
});

describe("wallet-funding contradictory observations remain visible without money movement", () => {
  it("observes a refund on the webhook transaction and settles only after commit", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.gateway.createRefund).mockResolvedValueOnce({
      processorName: "stripe",
      processorRefundReference: "re_synthetic",
      processorStatus: "pending",
    });
    await h.runtime.refund(identity, context);
    const afterCommit: Array<() => Promise<void>> = [];
    const readStream = vi.fn(h.store.readStream);
    const appendToStream = vi.fn(h.store.appendToStream);
    await h.runtime.processWebhook(refundWebhook({ processorStatus: "succeeded" }), context, {
      db: h.pool,
      eventStore: { ...h.store, readStream, appendToStream },
      afterCommit: (work) => afterCommit.push(work),
    });
    expect(readStream).toHaveBeenCalled();
    expect(appendToStream).toHaveBeenCalledOnce();
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("success-awaiting-commit");
    expect(h.authority.commit).not.toHaveBeenCalled();
    expect(afterCommit).toHaveLength(1);
    await afterCommit[0]();
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId].status).toBe("committed");
    expect(h.authority.commit).toHaveBeenCalledOnce();
  });

  it.each([
    [{ processorStatus: "succeeded", amount: "9.00" }, "refund_observation_conflict"],
    [{ processorStatus: "succeeded", processorRefundReference: "re_other" }, "refund_provider_reference_conflict"],
    [{ refundId: "wfr_unknown", processorStatus: "succeeded" }, "unknown-refund-identity"],
    [{ refundId: null, processorStatus: "succeeded" }, "unknown-refund-identity"],
    [{ currencyCode: "eur", processorStatus: "succeeded" }, "unknown-refund-identity"],
  ] as const)(
    "persists %j before acknowledgement, retries failed append, and deduplicates across races/restart",
    async (patch, reason) => {
      const memory = createInMemoryEventStore().eventStore;
      let failAttention = false;
      const store: EventStore = {
        ...memory,
        appendToStream: async (input) => {
          if (
            failAttention &&
            input.events.some((e) => e.eventType === "payments.wallet-funding-refund-attention-recorded")
          ) {
            failAttention = false;
            throw new Error("synthetic attention persistence failure");
          }
          return memory.appendToStream(input);
        },
      };
      const h = harness({ eventStore: store });
      await h.captured();
      await h.runtime.refund(identity, context);
      const before = await h.runtime.stateFor(fundingId);
      const callsBefore = [...h.calls];
      // The EUR fixture deliberately violates the provider's USD-only contract.
      const event =
        "currencyCode" in patch
          ? ({ ...refundWebhook(), ...patch } as unknown as PaymentProcessorWebhookEvent)
          : refundWebhook(patch);
      failAttention = true;
      await expect(h.runtime.processWebhook(event, context)).rejects.toThrow("synthetic attention persistence failure");
      expect(await h.runtime.stateFor(fundingId)).toEqual(before);
      const restarted = harness({
        eventStore: store,
        processorGateway: h.gateway,
        prepaidRefundAuthority: h.authority,
      });
      const results = await Promise.all([
        restarted.runtime.processWebhook(event, context),
        restarted.runtime.processWebhook(event, context),
      ]);
      expect(results).toEqual([true, true]);
      await restarted.runtime.processWebhook(
        { ...event, eventId: "evt_synthetic_redelivery", occurredAt: "2026-09-28T00:00:00.000Z" },
        context,
      );
      const after = await restarted.runtime.stateFor(fundingId);
      expect({ ...after, refundAttention: [] }).toEqual(before);
      expect(after.refundAttention).toEqual([
        {
          reason,
          observation: {
            refundId: event.refundId,
            processorRefundReference: event.processorRefundReference,
            amount: event.amount,
            currencyCode: event.currencyCode,
            status: event.processorStatus,
            evidenceId: event.eventId,
            at: event.occurredAt,
          },
        },
      ]);
      expect(h.calls).toEqual(callsBefore);
      expect(
        (await memory.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).filter(
          (e) => e.eventType === "payments.wallet-funding-refund-attention-recorded",
        ),
      ).toHaveLength(1);
    },
  );
  it("commits and then credits an awaiting-success reservation when its failure arrives, and never releases it", async () => {
    const h = harness();
    await h.captured();
    vi.mocked(h.authority.commit).mockRejectedValueOnce(new Error("synthetic outage"));
    await h.runtime.refund(identity, context);
    const before = (await h.runtime.stateFor(fundingId)).refunds[identity.refundId];
    expect(before.status).toBe("success-awaiting-commit");
    await h.runtime.processWebhook(refundWebhook(), context);
    const after = await h.runtime.stateFor(fundingId);
    expect(after.refunds[identity.refundId]).toMatchObject({ status: "credited", processorStatus: "failed" });
    expect([after.refundedAmount, after.refundAttention]).toEqual(["0.00", []]);
    expect(h.calls).toEqual(["reserve", "provider", "commit", "credit"]);
    expect(h.authority.commit).toHaveBeenCalledTimes(2);
    expect(h.authority.release).not.toHaveBeenCalled();
  });
  it("correlates an unknown refund through the funding provider reference, not an adopted refund identity", async () => {
    const h = harness();
    await h.captured();
    vi.spyOn(h.pool, "query").mockImplementation(async <Row>(sql: string) => ({
      rows: (sql.includes("processor_payment_reference = $1") ? [{ funding_id: fundingId }] : []) as Row[],
    }));
    expect(
      await h.runtime.processWebhook(
        refundWebhook({ internalPaymentId: null, refundId: null, processorStatus: "succeeded" }),
        context,
      ),
    ).toBe(true);
    const state = await h.runtime.stateFor(fundingId);
    expect(state.refunds).toEqual({});
    expect(state.refundedAmount).toBe("0.00");
    expect(state.refundAttention).toEqual([expect.objectContaining({ reason: "unknown-refund-identity" })]);
    expect(h.calls).toEqual([]);
  });
});

describe("wallet-funding-route-isolation", () => {
  it("adds exactly the independent funding route block ahead of every unchanged ordered Payments route", () => {
    const h = harness();
    const services = createPaymentsServices(h.pool, { processorGateway: h.gateway });
    const inherited = new Hono<PaymentsApiEnv>();
    inherited.route("/", createPaymentProviderModeRoutes(services.providerModeObservation));
    inherited.route("/account", createAccountPaymentRoutes(services.payments, services.publicConfig));
    const funding = new Hono<PaymentsApiEnv>().route("/account", createWalletFundingRoutes(services.walletFunding));
    const routes = (app: Hono<PaymentsApiEnv>) => app.routes.map(({ method, path }) => ({ method, path }));
    const delta = routes(funding);
    expect(delta).toEqual([
      { method: "ALL", path: "/account/wallet-fundings" },
      { method: "ALL", path: "/account/wallet-fundings/*" },
      { method: "GET", path: "/account/wallet-fundings" },
      { method: "GET", path: "/account/wallet-fundings/availability" },
      { method: "GET", path: "/account/wallet-fundings/:fundingId" },
      { method: "POST", path: "/account/wallet-fundings" },
      { method: "POST", path: "/account/wallet-fundings/:fundingId/check" },
      { method: "POST", path: "/account/wallet-fundings/:fundingId/refunds" },
    ]);
    // The one operator action on refunds mounts between the two, under its own prefix.
    const operator = [{ method: "POST", path: "/admin/refunds/:refundId/resume" }];
    const finalRoutes = routes(buildPaymentsApi(services));
    expect(finalRoutes).toEqual([...delta, ...operator, ...routes(inherited)]);
    expect(finalRoutes.slice(1)).not.toEqual([...delta, ...operator, ...routes(inherited)]);
    expect([...delta, ...operator, ...routes(inherited).reverse()]).not.toEqual(finalRoutes);
  });
  it("does not expose a funding through order Payment detail and leaves checkout routes mounted", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.processWebhook(refundWebhook({ refundId: null, processorStatus: "succeeded" }), context);
    const state = await h.runtime.stateFor(fundingId);
    vi.spyOn(h.pool, "query").mockImplementation(async <Row>(sql: string) => ({
      rows: (sql.includes("FROM payments_wallet_funding_pages WHERE account_id")
        ? [{ funding_id: fundingId, state }]
        : []) as Row[],
    }));
    const services = {
      ...createPaymentsServices(h.pool, {
        processorGateway: h.gateway,
        checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(
          quotedCheckoutProcessingFeePolicyValue,
        ),
      }),
      walletFunding: h.runtime,
    };
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        tenantId: "tnt_synthetic",
        accountId: "acc_synthetic",
        userId: "usr_synthetic",
        sessionId: "synthetic-session",
        membershipId: "synthetic-membership",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      });
      c.set("context", context);
      await next();
    });
    app.route("/", buildPaymentsApi(services));
    expect((await app.request(`/account/payments/${fundingId}`)).status).toBe(404);
    const fundings = await app.request("/account/wallet-fundings");
    expect(fundings.status).toBe(200);
    expect(await fundings.json()).toMatchObject({
      items: [{ fundingId, refundAttention: [{ reason: "unknown-refund-identity" }] }],
    });
    expect((await app.request("/account/marketplace-checkout-fee-policy")).status).toBe(200);
  });
  it("rejects a refund for another account before provider work", async () => {
    const h = harness();
    await h.captured();
    await expect(h.runtime.refund({ ...identity, accountId: "acc_other" }, context)).rejects.toThrow(
      "refund_identity_conflict",
    );
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
  });
});

describe("wallet-funding-route-answers", () => {
  const agentGrant = {
    grantId: "lpa_synthetic",
    platformProfileUrl: "https://agent.example/.well-known/ucp",
    scopes: ["dev.ucp.shopping.checkout:manage"] as const,
    rolePermissions: ["orders.view", "orders.manage"],
  };
  const id = "wfp_01ARZ3NDEKTSV4RRFFQ69G5FAV" as const;
  const refundId = "wfr_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const input = { fundingId: id, requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory: "card" };
  const confirmed = { ...input, quoteFingerprint: harness().quote.quote_fingerprint };
  function app(h: ReturnType<typeof harness>, agent = false) {
    const hono = new Hono<AuthenticatedApiEnv>();
    hono.use("*", async (c, next) => {
      c.set("actor", {
        tenantId: "tnt_synthetic",
        accountId: "acc_synthetic",
        userId: "usr_synthetic",
        sessionId: "synthetic-session",
        membershipId: "synthetic-membership",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
        ...(agent ? { agentGrant } : {}),
      });
      c.set("context", context);
      await next();
    });
    hono.route("/account", createWalletFundingRoutes(h.runtime));
    return {
      get: (path = "") => hono.request(`/account/wallet-fundings${path}`),
      post: (path: string, body: unknown) =>
        hono.request(`/account/wallet-fundings${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
    };
  }

  it("directs the agent reading availability and the person adding money to the same agreement page", async () => {
    const h = harness({
      walletFundingEligibilityResolver: {
        resolve: async () => ({
          goodStanding: true,
          accountCreatedAt: "2020-01-01T00:00:00.000Z",
          paymentsTerms: "unaccepted",
        }),
      },
    });
    const reason = "funding_payments_terms_required";
    const message = expect.stringContaining("/account/consents");
    expect(await (await app(h, true).get("/availability")).json()).toMatchObject({ available: false, reason, message });
    const refused = await app(h).post("", input);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { code: reason, message } });
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
  });

  it("refuses an agent every write before any provider work, and lets it read", async () => {
    const h = harness();
    expect((await app(h).post("", confirmed)).status).toBe(201);
    h.gateway.retrievePaymentResult = vi.fn(async () => providerResult("captured", "succeeded"));
    const before = await h.store.readStream({ streamId: `payments.wallet-funding-${id}` });
    const agent = app(h, true);
    for (const [path, body] of [
      ["", input],
      ["", { ...confirmed, fundingId: "wfp_01ARZ3NDEKTSV4RRFFQ69G5FAW", savedInstrumentId: "sci_synthetic_card" }],
      [`/${id}/check`, {}],
      [`/${id}/refunds`, { refundId, amount: "1.00" }],
    ] as const) {
      const response = await agent.post(path, body);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: { code: "funding_agent_forbidden" } });
    }
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
    expect(h.gateway.retrievePaymentResult).not.toHaveBeenCalled();
    expect(h.gateway.createRefund).not.toHaveBeenCalled();
    expect(await h.store.readStream({ streamId: `payments.wallet-funding-${id}` })).toEqual(before);
    for (const path of ["", "/availability", `/${id}`]) expect((await agent.get(path)).status).toBe(200);
  });

  it("answers an unexpected failure as its own, never as a refusal, and logs it without its message", async () => {
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const h = harness({
        walletFundingEligibilityResolver: {
          resolve: async () => {
            throw Object.assign(new Error("synthetic secret"), { code: "concurrency_conflict" });
          },
        },
      });
      const response = await app(h).post("", confirmed);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: { code: "funding_request_failed" } });
      const refund = harness();
      vi.spyOn(refund.runtime, "refund").mockRejectedValue(new Error("synthetic secret"));
      const refunded = await app(refund).post(`/${id}/refunds`, { refundId, amount: "1.00" });
      expect(refunded.status).toBe(500);
      expect(await refunded.json()).toEqual({ error: { code: "refund_request_failed" } });
      expect(logged).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(logged.mock.calls)).not.toContain("secret");
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ["", "{", "funding_input_invalid"],
    ["", "null", "funding_input_invalid"],
    ["", { ...confirmed, fundingId: "wfp_1" }, "funding_input_invalid"],
    [`/${id}/refunds`, "{", "refund_input_invalid"],
    [`/${id}/refunds`, { refundId: "wfr_1", amount: "1.00" }, "refund_input_invalid"],
    ["/wfp_1/refunds", { refundId, amount: "1.00" }, "refund_input_invalid"],
  ])("answers what it cannot read as invalid input: %s %j", async (path, body, code) => {
    const response = await app(harness()).post(path, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code } });
  });

  it("says a payment was started even when its creation answer was lost", async () => {
    const h = harness();
    vi.mocked(h.gateway.createPaymentSession).mockRejectedValueOnce(new Error("synthetic timeout"));
    await app(h).post("", confirmed);
    expect(await (await app(h).get(`/${id}`)).json()).toMatchObject({ status: "quoted", paymentStarted: true });
  });

  it("answers a payment sent again after the setting was turned off with that payment", async () => {
    let on = true;
    const h = harness({ prepaidBalanceSwitch: { acceptsFunding: () => on } });
    await app(h).post("", confirmed);
    on = false;
    const response = await app(h).post("", confirmed);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ fundingId: id, outcome: "created", processorClientSecret: null });
  });
});

describe("wallet-funding-dispute-fraud-reconcile", () => {
  it("a retryable failed PaymentIntent does not release creation quota before definitive cancellation", async () => {
    const h = harness();
    await h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
    const query = vi.spyOn(h.pool, "query");
    await h.runtime.processWebhook(
      {
        eventId: "evt_synthetic_failed",
        kind: "payment-failed",
        internalPaymentId: fundingId,
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference: "pi_synthetic",
        processorStatus: "requires_payment_method",
        failureCode: null,
        failureMessage: null,
        occurredAt: at,
      },
      context,
    );
    expect((await h.runtime.stateFor(fundingId)).status).toBe("failed");
    expect(query.mock.calls.some(([sql]) => sql.includes("SET released = true"))).toBe(false);
  });
  it("fails a stale pending funding only after definitive provider cancellation and releases its creation reservation", async () => {
    const h = harness();
    await h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
    const result = {
      processorName: "stripe" as const,
      processorPaymentKind: "payment-intent" as const,
      processorPaymentReference: "pi_synthetic",
      processorStatus: "requires_confirmation",
      occurredAt: at,
    };
    h.gateway.retrievePaymentResult = vi.fn(async () => ({ ...result, outcome: "pending" as const }));
    h.gateway.cancelPayment = vi.fn(async () => ({
      ...result,
      outcome: "cancelled" as const,
      processorStatus: "canceled",
    }));
    const query = vi.spyOn(h.pool, "query");
    const restarted = harness({
      eventStore: h.store,
      pool: h.pool,
      processorGateway: h.gateway,
      prepaidRefundAuthority: h.authority,
      now: () => new Date("2026-09-29T00:00:00Z"),
    });
    await restarted.runtime.reconcile(context);
    expect((await restarted.runtime.stateFor(fundingId)).status).toBe("failed");
    expect(h.gateway.cancelPayment).toHaveBeenCalledOnce();
    expect(h.gateway.cancelPayment).toHaveBeenCalledWith("pi_synthetic", { kind: "ungoverned" });
    expect(query).toHaveBeenCalledWith(
      "UPDATE payments_wallet_funding_creation_reservations SET released = true WHERE funding_id = $1",
      [fundingId],
    );
    expect(h.authority.release).not.toHaveBeenCalled();
  });
  it.each(["read", "cancellation"] as const)("credits a capture only for the amount asked for (%s)", async (source) => {
    const h = harness();
    await h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
    let amount = "0.01";
    const result = {
      processorName: "stripe" as const,
      processorPaymentKind: "payment-intent" as const,
      processorPaymentReference: "pi_synthetic",
      processorStatus: "succeeded",
      currencyCode: "usd",
      occurredAt: at,
    };
    let returnedMoney: "all" | null = null;
    const captured = async () => ({ ...result, amount, returnedMoney, outcome: "captured" as const });
    // The cancellation's own answer decides, not the read before it.
    h.gateway.retrievePaymentResult = vi.fn(
      source === "read"
        ? captured
        : async () => ({ ...result, amount: h.quote.processor_amount, outcome: "pending" as const }),
    );
    h.gateway.cancelPayment = vi.fn(captured);
    const later = harness({
      eventStore: h.store,
      pool: h.pool,
      processorGateway: h.gateway,
      now: () => new Date("2026-09-29T00:00:00Z"),
    });
    await expect(later.runtime.reconcile(context)).resolves.toMatchObject({
      attention: [{ fundingId, classification: "funding-provider-amount-mismatch" }],
    });
    amount = h.quote.processor_amount;
    returnedMoney = "all";
    await expect(later.runtime.reconcile(context)).resolves.toMatchObject({
      attention: [{ fundingId, classification: "funding-provider-money-returned" }],
    });
    const webhook = { ...result, eventId: "evt_captured", kind: "payment-captured", internalPaymentId: fundingId };
    await expect(later.runtime.processWebhook({ ...webhook, returnedMoney } as never, context)).resolves.toBe(true);
    expect((await later.runtime.stateFor(fundingId)).capturedAt).toBeNull();

    returnedMoney = null;
    await expect(later.runtime.reconcile(context)).resolves.toMatchObject({ attention: [] });
    expect((await later.runtime.stateFor(fundingId)).capturedAt).not.toBeNull();
  });
  it.each([
    ["another amount", { amount: "0.01", currencyCode: "usd" as const }],
    ["another currency", { currencyCode: null }],
  ])("records no capture or cancellation reported with %s", async (_, other) => {
    const h = harness();
    await h.runtime.create({ ...createInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
    const report = {
      processorName: "stripe" as const,
      processorPaymentKind: "payment-intent" as const,
      processorPaymentReference: "pi_synthetic",
      processorStatus: "canceled",
      amount: h.quote.processor_amount,
      occurredAt: at,
      ...other,
    };
    for (const kind of ["payment-captured", "payment-cancelled"] as const)
      await expect(
        h.runtime.processWebhook(
          {
            ...report,
            eventId: `evt_${kind}`,
            kind,
            internalPaymentId: fundingId,
            failureCode: null,
            failureMessage: null,
          },
          context,
        ),
      ).resolves.toBe(true);
    h.gateway.retrievePaymentResult = vi.fn(async () => ({ ...report, outcome: "cancelled" as const }));
    await expect(h.runtime.reconcile(context)).resolves.toMatchObject({
      attention: [{ fundingId, classification: "funding-provider-amount-mismatch" }],
    });
    expect(await h.runtime.stateFor(fundingId)).toMatchObject({
      status: "pending-confirmation",
      capturedAt: null,
    });
  });
  it("refunding all requested principal reaches refunded without returning the fee", async () => {
    const h = harness();
    await h.captured();
    await h.runtime.refund({ ...identity, amount: "10.00" }, context);
    const state = await h.runtime.stateFor(fundingId);
    expect(state.status).toBe("refunded");
    expect(state.refundedAmount).toBe("10.00");
    expect(h.gateway.createRefund).toHaveBeenCalledWith(expect.objectContaining({ amount: "10.00" }));
  });
  it("preserves actual dispute principal/fee, won return, and one fraud warning", async () => {
    const h = harness();
    await h.captured();
    const dispute = {
      type: "RecordDispute" as const,
      disputeId: "dp_synthetic",
      amount: "10.00",
      feeAmount: "15.00",
      at,
    };
    await h.runtime.command(fundingId, { ...dispute, lifecycle: "opened" }, context);
    await h.runtime.command(fundingId, { ...dispute, lifecycle: "won" }, context);
    expect((await h.runtime.stateFor(fundingId)).status).toBe("captured");
    await h.runtime.command(fundingId, { ...dispute, disputeId: "dp_loss", lifecycle: "opened" }, context);
    await h.runtime.command(fundingId, { ...dispute, disputeId: "dp_loss", lifecycle: "lost" }, context);
    for (let i = 0; i < 2; i++)
      await h.runtime.command(fundingId, { type: "RecordFraudWarning", warningId: "issfr_synthetic", at }, context);
    const events = await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` });
    expect(
      events.filter((e) => e.eventType === "payments.wallet-funding-dispute-recorded").map((e) => e.payload.lifecycle),
    ).toEqual(["opened", "won", "opened", "lost"]);
    expect(
      events
        .filter((e) => e.eventType === "payments.wallet-funding-dispute-recorded")
        .every((e) => e.payload.disputeFeeAmount === "15.00"),
    ).toBe(true);
    expect(events.filter((e) => e.eventType === "payments.wallet-funding-fraud-warning-recorded")).toHaveLength(1);
    expect(
      events.some((e) => e.eventType.startsWith("payments.payment-") || e.eventType.startsWith("payments.refund-")),
    ).toBe(false);
  });
});

describe("wallet-funding-returned-money-check", () => {
  type Dispute = NonNullable<
    Awaited<ReturnType<NonNullable<PaymentProcessorGateway["retrievePaymentDisputes"]>>>
  >[number];
  const disputed = (patch: Partial<Dispute> = {}): Dispute => ({
    providerDisputeId: "dp_synthetic",
    amount: "10.61",
    currencyCode: "usd",
    feeAmount: "15.00",
    lifecycleState: "lost",
    ...patch,
  });
  const recorded = async (h: ReturnType<typeof harness>) =>
    (await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` }))
      .filter((event) => event.eventType === "payments.wallet-funding-dispute-recorded")
      .map(({ payload }) => [payload.disputeId, payload.lifecycle, payload.disputeAmount, payload.disputeFeeAmount]);
  const report = (state: "created" | "won" | "lost"): PaymentProcessorWebhookEvent => ({
    eventId: `evt_synthetic_dispute_${state}`,
    kind: "payment-disputed",
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference: "pi_synthetic",
    internalPaymentId: fundingId,
    providerObjectReference: "dp_synthetic",
    amount: "10.61",
    currencyCode: "usd",
    disputeFeeAmount: "15.00",
    disputeLifecycleState: state,
    processorStatus: state,
    failureCode: null,
    failureMessage: null,
    occurredAt: at,
  });
  /** A captured funding whose processor holds these disputes, whatever it reported. */
  async function heldBy(...disputes: Dispute[]) {
    const h = harness();
    const answer: { disputes: readonly Dispute[] | null } = { disputes };
    h.gateway.retrievePaymentDisputes = vi.fn(async () => answer.disputes);
    await h.captured();
    return { ...h, answer };
  }

  it("records a dispute whose reports never came, and its outcome later", async () => {
    const h = await heldBy(disputed({ lifecycleState: "updated" }));
    expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({
      checked: 1,
      unanswered: 0,
      found: [{ fundingId, report: "dispute-opened" }],
    });
    expect(h.gateway.retrievePaymentDisputes).toHaveBeenCalledExactlyOnceWith({
      processorPaymentReference: "pi_synthetic",
    });
    expect((await h.runtime.stateFor(fundingId)).status).toBe("disputed");
    expect((await h.runtime.reconcile(context)).returnedMoney.found).toEqual([]);
    h.answer.disputes = [disputed()];
    expect((await h.runtime.reconcile(context)).returnedMoney.found).toEqual([{ fundingId, report: "dispute-lost" }]);
    expect(await recorded(h)).toEqual([
      ["dp_synthetic", "opened", "10.61", "15.00"],
      ["dp_synthetic", "lost", "10.61", "15.00"],
    ]);
  });

  it.each(["before", "after"] as const)("records a lost dispute once when its report comes %s", async (order) => {
    const h = await heldBy(disputed());
    if (order === "before") await h.runtime.processWebhook(report("lost"), context);
    const { returnedMoney } = await h.runtime.reconcile(context);
    expect(returnedMoney.found).toEqual(order === "before" ? [] : [{ fundingId, report: "dispute-lost" }]);
    // The opening can come last of all, and changes nothing then either.
    for (const state of ["lost", "created", "lost"] as const) await h.runtime.processWebhook(report(state), context);
    await h.runtime.reconcile(context);
    expect(await recorded(h)).toEqual([["dp_synthetic", "lost", "10.61", "15.00"]]);
  });

  it.each([
    ["amount", { amount: null }],
    ["amount above zero", { amount: "0.00" }],
    ["fee", { feeAmount: null }],
    ["currency it can read", { currencyCode: null }],
    ["status it knows", { lifecycleState: null }],
  ] as const)("says that it could not tell for a dispute with no %s, and records the others", async (_case, patch) => {
    const h = await heldBy(disputed({ providerDisputeId: "dp_unclear", ...patch }), disputed());
    const pass = await h.runtime.reconcile(context);
    expect(pass.returnedMoney).toEqual({
      checked: 1,
      unanswered: 1,
      found: [{ fundingId, report: "dispute-lost" }],
    });
    expect(pass.attention.at(-1)).toEqual({ fundingId, classification: "funding-returned-money-unknown" });
    expect((await recorded(h)).map(([id]) => id)).toEqual(["dp_synthetic"]);
  });

  it("refuses a reported dispute in a currency it can't read, and names it when it asks again", async () => {
    const h = await heldBy(disputed({ currencyCode: null }));
    await expect(h.runtime.processWebhook({ ...report("lost"), currencyCode: null }, context)).rejects.toMatchObject({
      code: "funding_dispute_evidence_incomplete",
    });
    expect((await h.runtime.reconcile(context)).attention).toContainEqual({
      fundingId,
      classification: "funding_dispute_evidence_incomplete",
    });
    expect(await recorded(h)).toEqual([]);
  });

  it("names a dispute whose recorded outcome changed, which asking again does not settle", async () => {
    const h = await heldBy(disputed({ providerDisputeId: "dp_turned", lifecycleState: "won" }), disputed());
    await h.runtime.command(
      fundingId,
      { type: "RecordDispute", disputeId: "dp_turned", lifecycle: "lost", amount: "10.61", feeAmount: "15.00", at },
      context,
    );
    const pass = await h.runtime.reconcile(context);
    expect(pass.returnedMoney).toEqual({
      checked: 1,
      unanswered: 0,
      found: [{ fundingId, report: "dispute-lost" }],
    });
    expect(pass.attention).toEqual([{ fundingId, classification: "funding_dispute_outcome_conflict" }]);
    expect((await recorded(h)).map(([id]) => id)).toEqual(["dp_turned", "dp_synthetic"]);
  });

  it("says that it could not tell when the processor does not answer in full", async () => {
    const h = await heldBy();
    h.answer.disputes = null;
    expect(await h.runtime.reconcile(context)).toMatchObject({
      returnedMoney: { checked: 1, unanswered: 1, found: [] },
      attention: [{ fundingId, classification: "funding-returned-money-unknown" }],
    });
    expect(await recorded(h)).toEqual([]);
  });

  it.each(["failed", "cancelled"] as const)("credits a paid refund the processor since %s, once", async (status) => {
    const h = await heldBy();
    await h.runtime.refund(identity, context);
    const held = {
      refundId: identity.refundId,
      processorRefundReference: "re_synthetic",
      amount: identity.amount,
      currencyCode: "usd",
      processorStatus: "succeeded",
    };
    const refunds = { list: [held] };
    h.gateway.retrievePaymentRefunds = vi.fn(async () => ({ refunds: refunds.list }));
    const lookup = vi.fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>>(async (input) => ({
      outcome: "found",
      refund: {
        ...input,
        processorRefundReference: "re_synthetic",
        amount: identity.amount,
        currencyCode: "usd",
        status,
        failureReason: "expired_or_canceled_card",
      },
    }));
    h.gateway.retrieveWalletFundingRefund = lookup;
    // While the processor still holds the refund, one list answers for all of them.
    expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({ checked: 1, unanswered: 0, found: [] });
    expect(lookup).not.toHaveBeenCalled();

    refunds.list = [];
    expect((await h.runtime.reconcile(context)).returnedMoney.found).toEqual([
      { fundingId, refundId: identity.refundId, report: `refund-${status}` },
    ]);
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId]).toMatchObject({
      status: "credited",
      failure: { reason: "expired_or_canceled_card" },
    });
    await h.runtime.processWebhook(refundWebhook({ processorStatus: status }), context);
    expect((await h.runtime.reconcile(context)).returnedMoney.found).toEqual([]);
    expect(h.authority.credit).toHaveBeenCalledOnce();
    expect(lookup).toHaveBeenCalledOnce();
    expect(
      (await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })).filter(
        (event) => event.eventType === "payments.wallet-funding-refund-failed",
      ),
    ).toHaveLength(1);
  });

  it.each([
    ["a list it cannot read", null, "failed"],
    ["a refund it does not find", { refunds: [] }, "absent"],
    ["a refund it names as paid after all", { refunds: [] }, "succeeded"],
  ] as const)("credits nothing for %s", async (_case, list, status) => {
    const h = await heldBy();
    await h.runtime.refund(identity, context);
    h.gateway.retrievePaymentRefunds = vi.fn(async () => list);
    h.gateway.retrieveWalletFundingRefund = vi.fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>>(
      async (input) =>
        status === "absent"
          ? { outcome: "indeterminate", reason: "error" }
          : {
              outcome: "found",
              refund: {
                ...input,
                processorRefundReference: "re_synthetic",
                amount: identity.amount,
                currencyCode: "usd",
                status,
              },
            },
    );
    const { returnedMoney } = await h.runtime.reconcile(context);
    expect(returnedMoney).toEqual({ checked: 1, unanswered: status === "succeeded" ? 0 : 1, found: [] });
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId]?.status).toBe("committed");
    expect(h.authority.credit).not.toHaveBeenCalled();
  });

  /** A funding with one paid refund, what the processor's list holds of it, and what it says of that refund alone. */
  async function paidRefund(
    listed: Readonly<{ amount?: string; currencyCode?: string | null; processorStatus: string }> | null,
    alone: Partial<Extract<ProcessorRefundLookup, { outcome: "found" }>["refund"]>,
  ) {
    const h = await heldBy();
    await h.runtime.refund(identity, context);
    h.gateway.retrievePaymentRefunds = vi.fn(async () => ({
      refunds: listed
        ? [
            {
              refundId: identity.refundId,
              processorRefundReference: "re_synthetic",
              amount: identity.amount,
              currencyCode: "usd",
              ...listed,
            },
          ]
        : [],
    }));
    const lookup = vi.fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>>(async (input) => ({
      outcome: "found",
      refund: {
        ...input,
        processorRefundReference: "re_synthetic",
        amount: identity.amount,
        currencyCode: "usd",
        status: "succeeded",
        ...alone,
      },
    }));
    h.gateway.retrieveWalletFundingRefund = lookup;
    return { ...h, lookup };
  }

  it.each(["succeeded", "pending", "requires_action"])(
    "leaves a paid refund alone while the processor lists it as %s",
    async (processorStatus) => {
      const h = await paidRefund({ processorStatus }, {});
      expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({ checked: 1, unanswered: 0, found: [] });
      expect(h.lookup).not.toHaveBeenCalled();
    },
  );

  it.each(["eur", null])(
    "asks for a paid refund by itself when the processor lists it with the currency %s",
    async (currencyCode) => {
      const h = await paidRefund({ currencyCode, processorStatus: "succeeded" }, {});
      expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({ checked: 1, unanswered: 0, found: [] });
      expect(h.lookup).toHaveBeenCalledOnce();

      // Alone it is in another currency too, which is not the refund on record.
      h.lookup.mockResolvedValue({ outcome: "indeterminate", reason: "identity-mismatch" });
      const pass = await h.runtime.reconcile(context);
      expect(pass.returnedMoney).toEqual({ checked: 1, unanswered: 1, found: [] });
      expect(pass.attention).toContainEqual({
        fundingId,
        refundId: identity.refundId,
        classification: "refund-provider-outcome-unknown",
      });
      expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId]?.status).toBe("committed");
      expect(h.authority.credit).not.toHaveBeenCalled();
    },
  );

  it("does not take the processor's word for a refund it names in another currency", async () => {
    const h = await paidRefund(null, { status: "failed", currencyCode: "eur" as never });
    expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({ checked: 1, unanswered: 1, found: [] });
    expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId]?.status).toBe("committed");
    expect(h.authority.credit).not.toHaveBeenCalled();
  });

  it.each([
    ["lists it with one", { processorStatus: "synthetic_new_status" }],
    ["does not list it", null],
  ] as const)(
    "says that it could not tell for a refund whose status it does not know when the processor %s",
    async (_case, listed) => {
      const h = await paidRefund(listed, { status: "unknown" });
      const pass = await h.runtime.reconcile(context);
      expect(pass.returnedMoney).toEqual({ checked: 1, unanswered: 1, found: [] });
      expect(pass.attention).toEqual([
        { fundingId, refundId: identity.refundId, classification: "refund-provider-outcome-unknown" },
        { fundingId, classification: "funding-returned-money-unknown" },
      ]);
      expect((await h.runtime.stateFor(fundingId)).refunds[identity.refundId]?.status).toBe("committed");
      expect(h.authority.credit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["failed", null, "failed"],
    ["still stands", { amount: "1.23", processorStatus: "succeeded" }, "succeeded"],
  ] as const)(
    "credits nothing for a refund of another amount that %s, and keeps asking",
    async (_case, listed, status) => {
      const h = await paidRefund(listed, { status, amount: "1.23" });
      for (let pass = 0; pass < 2; pass += 1) {
        expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({ checked: 1, unanswered: 1, found: [] });
      }
      const state = await h.runtime.stateFor(fundingId);
      expect(state.refunds[identity.refundId]?.status).toBe("committed");
      // It is on record for an operator, once however often the processor is asked.
      expect(state.refundAttention.map((entry) => entry.reason)).toEqual(["refund_observation_conflict"]);
      expect(h.authority.credit).not.toHaveBeenCalled();
    },
  );

  it("credits a failed refund although the processor does not say what became of another", async () => {
    const h = await heldBy();
    const other = { ...identity, refundId: "wfr_synthetic_other", amount: "1.00" };
    vi.mocked(h.gateway.createRefund).mockImplementation(async ({ refundId }) => ({
      processorName: "stripe",
      processorRefundReference: `re_${refundId}`,
      processorStatus: "succeeded",
    }));
    await h.runtime.refund(identity, context);
    await h.runtime.refund(other, context);
    h.gateway.retrievePaymentRefunds = vi.fn(async () => ({ refunds: [] }));
    h.gateway.retrieveWalletFundingRefund = vi.fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingRefund"]>>(
      async (input) =>
        input.refundId === identity.refundId
          ? { outcome: "indeterminate", reason: "error" }
          : {
              outcome: "found",
              refund: {
                ...input,
                processorRefundReference: `re_${input.refundId}`,
                amount: other.amount,
                currencyCode: "usd",
                status: "failed",
              },
            },
    );
    expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({
      checked: 1,
      unanswered: 1,
      found: [{ fundingId, refundId: other.refundId, report: "refund-failed" }],
    });
    expect(h.authority.credit).toHaveBeenCalledOnce();
  });

  it("asks nothing of a processor that cannot list disputes", async () => {
    const h = harness();
    await h.captured();
    const query = vi.spyOn(h.pool, "query");
    expect((await h.runtime.reconcile(context)).returnedMoney).toEqual({ checked: 0, unanswered: 0, found: [] });
    expect(query.mock.calls.some(([sql]) => sql.includes("returned_money_check_at"))).toBe(false);
  });
});
describe("wallet-funding-card-cohort", () => {
  const savedRow = (patch: Partial<SavedCheckoutInstrumentRow> = {}): SavedCheckoutInstrumentRow => ({
    instrument_id: "sci_synthetic_card",
    account_id: identity.accountId,
    agent_grant_id: null,
    payment_method_category: "card",
    provider: "stripe",
    provider_customer_reference: "cus_synthetic",
    provider_reference: "pm_synthetic_card",
    display_label: "Synthetic card",
    confirmation_experience: "trusted-payment-step",
    is_default: false,
    readiness: "ready",
    allow_redisplay: "always",
    consent_id: null,
    consent_text: null,
    removed_at: null,
    created_at: at,
    updated_at: at,
    ...patch,
  });
  function savedHarness(rows: readonly SavedCheckoutInstrumentRow[], options: Partial<WalletFundingRuntimeDeps> = {}) {
    const sql: string[] = [];
    const query: PgQueryFunction = async <Row>(text: string, values?: readonly unknown[]) => {
      sql.push(text);
      if (text.includes("FROM payments_saved_checkout_instruments"))
        return {
          rows: rows.filter((row) => row.account_id === values?.[0] && row.instrument_id === values?.[1]) as Row[],
        };
      return { rows: (text.includes("COALESCE(sum") ? [{ amount: "0.00" }] : []) as Row[] };
    };
    const pool: PgTransactionalPool = { query, connect: async () => ({ query, release: () => {} }) };
    return { ...harness({ pool, ...options }), sql };
  }
  function routeApp(h: ReturnType<typeof harness>) {
    const app = new Hono<AuthenticatedApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", {
        tenantId: "tnt_synthetic",
        accountId: "acc_synthetic",
        userId: "usr_synthetic",
        sessionId: "synthetic-session",
        membershipId: "synthetic-membership",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      });
      c.set("context", context);
      await next();
    });
    app.route("/account", createWalletFundingRoutes(h.runtime));
    return (body: Record<string, unknown>) =>
      app.request("/account/wallet-fundings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
  }
  const gatewayRequest = (h: ReturnType<typeof harness>) =>
    vi.mocked(h.gateway.createPaymentSession).mock.calls[0]?.[0];
  const savedInput = { ...createInput, savedInstrumentId: "sci_synthetic_card" };

  it("the funding route quotes then creates exactly one card-only wallet request", async () => {
    const h = harness();
    const post = routeApp(h);
    const body = { requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory: "card" };
    const quoted = await post(body);
    expect(quoted.status).toBe(200);
    const quote = (await quoted.json()) as { fundingId: string; quote: { quote_fingerprint: string } };
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
    const created = await post({
      ...body,
      fundingId: quote.fundingId,
      quoteFingerprint: quote.quote.quote_fingerprint,
    });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({
      outcome: "created",
      processorClientSecret: "synthetic-client-secret",
      funding: { processorPaymentReference: "pi_synthetic" },
    });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
    const request = gatewayRequest(h);
    expect(request).toMatchObject({
      paymentId: quote.fundingId,
      purpose: "wallet-funding",
      paymentMethodCategory: "card",
      currencyCode: "usd",
      orderIds: [],
      amount: h.quote.processor_amount,
      idempotencyKey: `payments:wallet-funding:${quote.fundingId}:create`,
      cardAuthentication: { requestThreeDSecure: "any", reasonCodes: ["wallet-funding"] },
      marketplaceRiskMetadata: { purpose: "wallet-funding" },
    });
    expect(request.purpose).toBe("wallet-funding");
    expect(request).not.toHaveProperty("savedCheckoutInstrument");
    expect(request).not.toHaveProperty("savePaymentMethod");
    expect(request).not.toHaveProperty("returnUrl");
  });

  it.each(["bank-account", "link", "Card", "platform-credit"])(
    "the route refuses the %s method category before quota or provider work",
    async (paymentMethodCategory) => {
      const h = savedHarness([]);
      const refused = await routeApp(h)({ requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory });
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({ error: { code: "funding_method_not_allowed" } });
      expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
      expect(h.sql.some((text) => text.includes("payments_wallet_funding_creation_reservations"))).toBe(false);
    },
  );

  it.each([
    ["card", savedRow()],
    ["another payer", savedRow({ payment_method_category: "bank-account", account_id: "acc_other" })],
    ["removed", savedRow({ payment_method_category: "bank-account", removed_at: at })],
  ])("refuses an ineligible saved instrument for a bank debit: %s", async (_name, row) => {
    const h = savedHarness([row], {
      resolveLimits: async () => ({ ...defaultWalletFundingLimits, allowedMethods: ["card", "bank-account"] }),
    });
    const input = { ...savedInput, paymentMethodCategory: "bank-account" };
    const quote = await h.runtime.create(input, context);
    if (quote.outcome !== "quoted") throw new Error("Expected a bank quote");
    await expect(
      h.runtime.create({ ...input, quoteFingerprint: quote.quote.quote_fingerprint }, context),
    ).rejects.toThrow("funding_instrument_unavailable");
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
  });

  it("uses a ready bank account only on session and only for the same account and method", async () => {
    const h = savedHarness([savedRow({ payment_method_category: "bank-account", provider_reference: "pm_bank" })], {
      resolveLimits: async () => ({ ...defaultWalletFundingLimits, allowedMethods: ["card", "bank-account"] }),
    });
    const input = { ...savedInput, paymentMethodCategory: "bank-account" };
    const quote = await h.runtime.create(input, context);
    if (quote.outcome !== "quoted") throw new Error("Expected a bank quote");
    await h.runtime.create({ ...input, quoteFingerprint: quote.quote.quote_fingerprint }, context);
    expect(gatewayRequest(h)).toMatchObject({
      paymentMethodCategory: "bank-account",
      savedCheckoutInstrument: { providerReference: "pm_bank", confirmationExperience: "trusted-payment-step" },
    });
    expect(gatewayRequest(h)).not.toHaveProperty("cardAuthentication");
  });

  it.each(["trusted-payment-step", "off-session-token"] as const)(
    "a ready saved card stored with the %s experience is carried under the same purpose as an on-session card step",
    async (confirmation_experience) => {
      const h = savedHarness([savedRow({ confirmation_experience })]);
      const result = await h.runtime.create({ ...savedInput, quoteFingerprint: h.quote.quote_fingerprint }, context);
      expect(result.outcome).toBe("created");
      expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
      expect(gatewayRequest(h)).toMatchObject({
        purpose: "wallet-funding",
        paymentMethodCategory: "card",
        cardAuthentication: { requestThreeDSecure: "any", reasonCodes: ["wallet-funding"] },
        savedCheckoutInstrument: {
          instrumentId: "sci_synthetic_card",
          providerReference: "pm_synthetic_card",
          providerCustomerReference: "cus_synthetic",
          confirmationExperience: "trusted-payment-step",
        },
      });
      expect((await h.runtime.stateFor(fundingId)).quote?.savedInstrumentId).toBe("sci_synthetic_card");
    },
  );

  it.each([
    [
      "a saved bank account",
      savedRow({ payment_method_category: "bank-account", provider_reference: "pm_synthetic_bank" }),
    ],
    ["a saved platform-credit instrument", savedRow({ payment_method_category: "platform-credit" })],
    ["a card still awaiting setup", savedRow({ readiness: "setup-required" })],
    ["a removed card", savedRow({ readiness: "removed", removed_at: at })],
    ["a card owned by another account", savedRow({ account_id: "acc_other" })],
    ["an unknown instrument", savedRow({ instrument_id: "sci_other" })],
  ])("%s is refused before quota reservation or provider work", async (_label, row) => {
    const h = savedHarness([row]);
    await expect(
      h.runtime.create({ ...savedInput, quoteFingerprint: h.quote.quote_fingerprint }, context),
    ).rejects.toThrow("funding_instrument_unavailable");
    expect(h.gateway.createPaymentSession).not.toHaveBeenCalled();
    expect(h.sql.some((text) => text.includes("payments_wallet_funding_creation_reservations"))).toBe(false);
    expect(
      JSON.stringify(await h.store.readStream({ streamId: `payments.wallet-funding-${fundingId}` })),
    ).not.toContain("wallet-funding-quoted");
  });

  it("reload returns the same PaymentIntent without a second create, and a changed saved reference cannot re-quote", async () => {
    const h = savedHarness([savedRow()]);
    const retrieve = vi.fn<NonNullable<PaymentProcessorGateway["retrieveWalletFundingConfirmation"]>>(async () => ({
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_synthetic",
      processorClientSecret: "synthetic-client-secret-reload",
      processorRedirectUrl: null,
      processorStatus: "requires_payment_method",
    }));
    h.gateway.retrieveWalletFundingConfirmation = retrieve;
    const input = { ...savedInput, quoteFingerprint: h.quote.quote_fingerprint };
    expect((await h.runtime.create(input, context)).outcome).toBe("created");
    const reload = await h.runtime.create(input, context);
    expect(reload).toMatchObject({
      outcome: "created",
      processorClientSecret: "synthetic-client-secret-reload",
      funding: { processorPaymentReference: "pi_synthetic", status: "pending-confirmation" },
    });
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
    expect(retrieve).toHaveBeenCalledExactlyOnceWith(fundingId, "pi_synthetic");
    await expect(h.runtime.create({ ...input, savedInstrumentId: null }, context)).rejects.toThrow(
      "funding_identity_conflict",
    );
    expect(h.gateway.createPaymentSession).toHaveBeenCalledOnce();
    expect(retrieve).toHaveBeenCalledOnce();
  });
});

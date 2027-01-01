import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { ProcessorRefundRejectedError } from "@chase-sets/http/provider-errors";
import type {
  PaymentProcessorGateway,
  PaymentProcessorWebhookEvent,
  ProcessorListedRefund,
  ProcessorPaymentDispute,
} from "@chase-sets/payment-processing";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { module as paymentsModule } from "@chase-sets/payments";
import { module as settlementModule } from "@chase-sets/settlement";
import {
  applyKeptSettlementWalletFundingFacts,
  createMountedWalletFundingRefundAttentionPort,
  createSettlementPrepaidBalanceSwitch,
  createSettlementPrepaidHoldingsReader,
  createSettlementPrepaidRefundAuthority,
} from "@chase-sets/settlement/server";

const accountId = "acc_synthetic_funder";
const fundingId = "wfp_synthetic_return";
const paymentReference = `pi_synthetic_${fundingId}`;
const operator = "usr_synthetic_operator";
const context: EventStoreContext = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_synthetic", forAccountId: accountId },
};
const SETTING = "SETTLEMENT_PREPAID_BALANCE_ENABLED";

type OwnRefund = { reference: string; status: "succeeded" | "failed"; amount: string; currency: string };

/**
 * A processor that answers as scripted. A creation is refused once when `refuseNext` is set and is
 * paid otherwise. A lookup finds a refund this funding made; for any other it lists every refund of
 * the payment, the ones made elsewhere (`foreign`) included.
 */
function scriptedProcessor() {
  const own = new Map<string, OwnRefund>();
  const script = {
    refuseNext: false,
    foreign: [] as ProcessorListedRefund[],
    disputes: [] as ProcessorPaymentDispute[],
    lists: 0,
    creations: 0,
  };
  const gateway: PaymentProcessorGateway = {
    ...createFakePaymentProcessorGateway(),
    createPaymentSession: async (input) => ({
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: `pi_synthetic_${input.paymentId}`,
      processorClientSecret: null,
      processorRedirectUrl: null,
      processorStatus: "requires_confirmation",
    }),
    createRefund: async (input) => {
      script.creations += 1;
      if (script.refuseNext) {
        script.refuseNext = false;
        throw new ProcessorRefundRejectedError(
          "provider_declined",
          "synthetic refusal",
          {
            httpStatus: 400,
            providerRequestId: `req_synthetic_${input.refundId}`,
            type: "invalid_request_error",
            code: "charge_already_refunded",
            messageCode: null,
            declineCode: null,
            param: null,
          },
          "charge_already_refunded",
        );
      }
      const refund: OwnRefund = {
        reference: `re_synthetic_${input.refundId}`,
        status: "succeeded",
        amount: input.amount,
        currency: input.currencyCode,
      };
      own.set(input.refundId, refund);
      return { processorName: "stripe", processorRefundReference: refund.reference, processorStatus: refund.status };
    },
    retrievePaymentDisputes: async () => script.disputes,
    retrievePaymentRefunds: async () => ({
      refunds: [...own].flatMap(([refundId, { reference, status, amount, currency }]) =>
        status === "failed"
          ? []
          : [
              {
                refundId,
                processorRefundReference: reference,
                amount,
                currencyCode: currency,
                processorStatus: status,
              },
            ],
      ),
    }),
    retrieveWalletFundingRefund: async (input) => {
      const refund = own.get(input.refundId);
      // As the Stripe adapter does: a refund in another currency is not the one asked for.
      if (refund && refund.currency !== "usd") return { outcome: "indeterminate", reason: "identity-mismatch" };
      if (refund)
        return {
          outcome: "found",
          refund: {
            fundingId: input.fundingId,
            refundId: input.refundId,
            processorPaymentReference: input.processorPaymentReference,
            processorRefundReference: refund.reference,
            amount: refund.amount,
            currencyCode: "usd",
            status: refund.status,
          },
        };
      script.lists += 1;
      return {
        outcome: "absent",
        evidenceId: `req_synthetic_list_${script.lists}`,
        refunds: [
          ...script.foreign,
          ...[...own].map(([refundId, made]) => ({
            processorRefundReference: made.reference,
            status: made.status,
            refundId,
            paymentId: input.fundingId,
            purpose: "wallet-funding",
            amount: made.amount,
            currencyCode: "usd",
          })),
        ],
      };
    },
  };
  return { gateway, own, script };
}

/**
 * Payments and Settlement composed as a host composes them, each on its own database of one
 * Postgres server: Payments is given Settlement's refund authority, Settlement is given Payments'
 * refund attention port, and Payments' Wallet Funding facts reach Settlement through the handlers
 * its module registers.
 */
describe("wallet-funding-refund-return", () => {
  let pools: Readonly<Record<"payments" | "settlement", PgTransactionalPool>>;
  beforeAll(async () => {
    const base = process.env.TEST_DATABASE_URL;
    if (!base) throw new Error("TEST_DATABASE_URL is required in the enrolled DB profile");
    const urls = createMultiContextTestDatabaseUrls(base, ["payments", "settlement"], "funding_refund_return");
    await ensureMultiContextTestDatabases(base, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    vi.stubEnv(SETTING, "true");
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    await bootstrapContextDatabase(settlementModule, pools.settlement);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  function compose() {
    const processor = scriptedProcessor();
    const payments = paymentsModule.createServices(pools.payments, {
      prepaidRefundAuthority: createSettlementPrepaidRefundAuthority(pools.settlement),
      prepaidBalanceSwitch: createSettlementPrepaidBalanceSwitch(),
      prepaidHoldings: createSettlementPrepaidHoldingsReader(pools.settlement),
      processorGateway: processor.gateway,
      walletFundingEligibilityResolver: {
        resolve: async () => ({
          goodStanding: true,
          accountCreatedAt: "2020-01-01T00:00:00.000Z",
          paymentsTerms: "not-active",
        }),
      },
      checkoutProcessingFeePolicyResolver: {
        resolveCheckoutProcessingFeePolicy: async () => ({
          value: {
            enabledJurisdictions: ["US"],
            base: { percentageBps: 290, fixedAmount: "0.30" },
            methodAdjustments: [
              { paymentMethodCategory: "card", percentageBpsDelta: 0, fixedAmountDelta: "0.00" },
              { paymentMethodCategory: "bank-account", percentageBpsDelta: -240, fixedAmountDelta: "-0.30" },
              { paymentMethodCategory: "platform-credit", percentageBpsDelta: -290, fixedAmountDelta: "-0.30" },
            ],
          },
          source: "policy",
          documentId: "pol_synthetic_checkout_processing_fee",
          effectiveFrom: "2026-01-01T00:00:00.000Z",
          resolvedAt: "2026-01-01T00:00:00.000Z",
        }),
      },
    });
    const fundingRefunds = createMountedWalletFundingRefundAttentionPort(() => payments);
    const settlement = settlementModule.createServices(pools.settlement, {
      walletFundingRefundAttention: fundingRefunds,
    });
    const subscription = (settlementModule.buildSubscriptions?.(settlement) ?? []).find(
      (entry) =>
        entry.sourceContextName === "payments" &&
        entry.projectionName === "settlement-wallet-funding-source-projection",
    );
    if (!subscription) throw new Error("Settlement registers no Wallet Funding reaction");
    const reaction = subscription.handlers;
    const page = payments.walletFunding.projectors[0]!.handlers;
    let delivered = 0;
    /** Brings Payments' own page and Settlement up to the funding's stream, in order, or replays all of it. */
    async function deliver(replay = false) {
      const events = await readCompleteStream(createPostgresEventStore({ pool: pools.payments }), {
        streamId: `payments.wallet-funding-${fundingId}`,
      });
      for (const event of replay ? events : events.slice(delivered)) {
        const transport = toTransportEvent(event);
        await page[event.eventType]?.(transport);
        await reaction[event.eventType]?.(transport);
      }
      delivered = events.length;
    }
    /** Adds funds by card, captured and credited to the Wallet. Answers what the processor was asked for. */
    async function fund(requestedAmount: string) {
      const quoted = await payments.walletFunding.create(
        { fundingId, accountId, requestedAmount, currencyCode: "usd", paymentMethodCategory: "card" },
        context,
      );
      if (quoted.outcome !== "quoted") throw new Error(`expected a quote, got ${quoted.outcome}`);
      const created = await payments.walletFunding.create(
        {
          fundingId,
          accountId,
          requestedAmount,
          currencyCode: "usd",
          paymentMethodCategory: "card",
          quoteFingerprint: quoted.quote.quote_fingerprint,
        },
        context,
      );
      expect(created.outcome).toBe("created");
      await payments.walletFunding.processWebhook(
        {
          eventId: "evt_synthetic_captured",
          kind: "payment-captured",
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: paymentReference,
          internalPaymentId: fundingId,
          processorStatus: "succeeded",
          failureCode: null,
          failureMessage: null,
          occurredAt: new Date().toISOString(),
        },
        context,
      );
      await deliver();
      return quoted;
    }
    let reports = 0;
    const report = (refundId: string, status: "succeeded" | "failed"): PaymentProcessorWebhookEvent => ({
      eventId: `evt_synthetic_${refundId}_${status}_${(reports += 1)}`,
      kind: "payment-refunded",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: paymentReference,
      internalPaymentId: fundingId,
      refundId,
      processorRefundReference: `re_synthetic_${refundId}`,
      amount: processor.own.get(refundId)!.amount,
      currencyCode: "usd",
      processorStatus: status,
      failureCode: status === "failed" ? "expired_or_canceled_card" : null,
      failureMessage: null,
      refundFailureBalanceTransactionReference: status === "failed" ? `txn_synthetic_${refundId}` : null,
      occurredAt: new Date().toISOString(),
    });
    /** The processor's own state changes with what it reports. */
    async function reported(refundId: string, status: "succeeded" | "failed") {
      processor.own.get(refundId)!.status = status;
      await payments.walletFunding.processWebhook(report(refundId, status), context);
    }
    const refund = (refundId: string, amount: string) =>
      payments.walletFunding.refund({ fundingId, accountId, refundId, amount }, context);
    async function wallet() {
      const state = await settlement.wallets.loadWalletState(accountId);
      const detail = await settlement.wallets.getPrepaidBalance(accountId);
      const types = (
        await readCompleteStream(createPostgresEventStore({ pool: pools.settlement }), {
          streamId: `settlement.wallet-${accountId}`,
        })
      ).map((event) => event.eventType);
      const count = (name: string) => types.filter((type) => type === `settlement.wallet.prepaid-${name}.v1`).length;
      return {
        balance: state.prepaidBalanceAmount,
        reservedForRefund: detail.lots[0]?.reservedForRefundAmount,
        reservations: Object.fromEntries(
          state.prepaidRefundReservations.map(({ refundId, processorRefundReference, status }) => [
            refundId.startsWith("outside_") ? `outside:${processorRefundReference}` : refundId,
            status,
          ]),
        ),
        exceptions: state.prepaidRefundExceptions.length,
        released: count("refund-released"),
        committed: count("refund-committed"),
        credited: count("refund-failure-credited"),
      };
    }
    /** What refunds could ask for now: only money Settlement records as back in its lot. */
    const refundable = async () => (await settlement.wallets.getPrepaidFundingLots(accountId)).refundableTotalAmount;
    const operation = async (refundId: string) => (await payments.walletFunding.stateFor(fundingId)).refunds[refundId]!;
    return {
      processor,
      payments,
      settlement,
      fundingRefunds,
      deliver,
      fund,
      reported,
      refund,
      wallet,
      refundable,
      operation,
    };
  }

  it("holds, releases and credits a funding refund once across Payments and Settlement", async () => {
    const h = compose();
    const quoted = await h.fund("10.00");
    const untouched = { exceptions: 0, released: 0, committed: 0, credited: 0 };
    expect(await h.wallet()).toEqual({ ...untouched, balance: "10.00", reservedForRefund: "0.00", reservations: {} });

    // Refusal: the processor refuses a creation while the payment holds a refund made elsewhere.
    // The money stays reserved in Settlement and the matter waits for an operator.
    const elsewhere = {
      processorRefundReference: "re_synthetic_elsewhere",
      amount: quoted.quote.processor_amount,
      currencyCode: "usd",
      status: "succeeded",
    };
    h.processor.script.refuseNext = true;
    h.processor.script.foreign = [{ ...elsewhere, refundId: null, paymentId: null, purpose: null }];
    expect(await h.refund("wfr_synthetic_refused", "4.00")).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
      otherRefunds: { foreignRefunds: [elsewhere], liveRefundTotal: quoted.quote.processor_amount },
    });
    await h.deliver();
    const held = { ...untouched, balance: "10.00", reservedForRefund: "4.00" };
    expect(await h.wallet()).toEqual({ ...held, reservations: { wfr_synthetic_refused: "active" } });
    expect(await h.refundable()).toBe("6.00");
    // Settlement's operator read shows it, with the other refund's id, amount, currency and status.
    const waiting = {
      kind: "waiting",
      fundingId,
      accountId,
      refundId: "wfr_synthetic_refused",
      reason: "create-rejected-unknown-live-refund",
      foreignRefunds: [elsewhere],
      liveRefundTotal: quoted.quote.processor_amount,
    };
    expect(await h.fundingRefunds.listAttention({})).toMatchObject({
      total: 1,
      recordedTotal: 0,
      acknowledgedTotal: 0,
      items: [{ ...waiting, acknowledgement: null }],
    });

    // Recheck: while the other refund is live nothing is released, whoever asks. The look is on
    // record, and a scheduled pass that reads the same list again changes nothing.
    const recheck = (reason: string) =>
      h.fundingRefunds.recheckRejectedRefund(
        { fundingId, refundId: "wfr_synthetic_refused", reason, by: operator },
        context,
      );
    expect(await recheck("Asked by the account")).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
      otherRefunds: { evidenceId: "req_synthetic_list_1" },
      recheck: { by: operator, reason: "Asked by the account" },
    });
    await h.deliver();
    expect(await h.payments.walletFunding.reconcile(context)).toMatchObject({
      checked: 1,
      operatorAttentionCount: 0,
      refusedCreations: { total: 1, byCode: { charge_already_refunded: 1 } },
    });
    await h.deliver();
    expect(await h.wallet()).toEqual({ ...held, reservations: { wfr_synthetic_refused: "active" } });
    expect(await h.fundingRefunds.listAttention({ includeAcknowledged: true })).toMatchObject({
      total: 0,
      acknowledgedTotal: 1,
      items: [{ ...waiting, acknowledgement: { by: operator, reason: "Asked by the account" } }],
    });
    expect((await h.operation("wfr_synthetic_refused")).otherRefunds).toMatchObject({
      evidenceId: "req_synthetic_list_1",
    });

    // Release: once the processor has failed the other refund, a look releases the reservation,
    // once, however often it is repeated. The creation itself was sent a single time.
    h.processor.script.foreign = [{ ...h.processor.script.foreign[0]!, status: "failed" }];
    expect(await recheck("The other refund failed")).toMatchObject({ status: "released", otherRefunds: null });
    expect(await recheck("Asked once more")).toMatchObject({ status: "released" });
    await h.deliver();
    expect(await h.payments.walletFunding.reconcile(context)).toMatchObject({ checked: 0, operatorAttentionCount: 0 });
    const released = { ...untouched, released: 1, reservedForRefund: "0.00" };
    expect(await h.wallet()).toEqual({
      ...released,
      balance: "10.00",
      reservations: { wfr_synthetic_refused: "released" },
    });
    expect(h.processor.script.creations).toBe(1);
    expect(await h.fundingRefunds.listAttention({ includeAcknowledged: true })).toMatchObject({
      total: 0,
      acknowledgedTotal: 0,
      items: [],
    });

    // Credit: a paid refund is taken off the balance once, and returned once when the processor
    // then fails it, from the authority and from the redelivered facts together.
    expect(await h.refund("wfr_synthetic_paid", "5.00")).toMatchObject({ status: "committed" });
    await h.deliver();
    expect(await h.wallet()).toMatchObject({ balance: "5.00", committed: 1, credited: 0 });
    expect(await h.refundable()).toBe("5.00");
    await h.reported("wfr_synthetic_paid", "failed");
    await h.deliver();
    await h.deliver(true);
    expect(await h.operation("wfr_synthetic_paid")).toMatchObject({ status: "credited", exception: null });
    expect(await h.wallet()).toEqual({
      ...released,
      balance: "10.00",
      committed: 1,
      credited: 1,
      reservations: { wfr_synthetic_refused: "released", wfr_synthetic_paid: "credited" },
    });
    expect(await h.refundable()).toBe("10.00");

    // A failure recorded while the setting is off, so Settlement cannot act, and then a report that
    // the refund was paid after all, which the processor confirms.
    expect(await h.refund("wfr_synthetic_late", "2.00")).toMatchObject({ status: "committed" });
    await h.deliver();
    vi.stubEnv(SETTING, "false");
    await h.reported("wfr_synthetic_late", "failed");
    await h.deliver();
    expect(await h.operation("wfr_synthetic_late")).toMatchObject({
      status: "failure-awaiting-credit",
      exception: "authority-unavailable",
    });
    await h.reported("wfr_synthetic_late", "succeeded");
    await h.deliver();
    expect(await h.fundingRefunds.refundSettlementHold(fundingId, "wfr_synthetic_late")).toBe("contradicted");

    // With the setting on again neither Payments' pass nor Settlement's kept fact returns the money.
    vi.stubEnv(SETTING, "true");
    expect(await applyKeptSettlementWalletFundingFacts(pools.settlement, h.fundingRefunds)).toEqual({
      applied: 0,
      held: 1,
      failed: 0,
    });
    expect(await h.payments.walletFunding.reconcile(context)).toMatchObject({
      checked: 1,
      attention: [{ fundingId, classification: "refund-failure-contradicted", refundId: "wfr_synthetic_late" }],
      operatorAttentionCount: 1,
      recordedAttentionCount: 1,
    });
    await h.deliver(true);
    const final = {
      ...released,
      balance: "8.00",
      committed: 2,
      credited: 1,
      reservations: {
        wfr_synthetic_refused: "released",
        wfr_synthetic_paid: "credited",
        wfr_synthetic_late: "committed",
      },
    };
    expect(await h.wallet()).toEqual(final);
    const conflict = {
      kind: "recorded",
      fundingId,
      accountId,
      refundId: "wfr_synthetic_late",
      reason: "refund_terminal_outcome_conflict",
      processorRefundReference: "re_synthetic_wfr_synthetic_late",
      status: "succeeded",
      operationStatus: "failure-awaiting-credit",
      attentionIndex: 0,
    };
    expect(await h.fundingRefunds.listAttention({})).toMatchObject({
      total: 1,
      recordedTotal: 1,
      acknowledgedTotal: 0,
      items: [{ ...conflict, acknowledgement: null }],
    });

    // An operator takes the matter on. It leaves the count, stays on record, and still holds the money.
    await h.fundingRefunds.acknowledgeAttention(
      { fundingId, index: 0, reason: "Balance to be corrected", by: operator },
      context,
    );
    await h.deliver();
    expect(await h.fundingRefunds.listAttention({})).toMatchObject({ total: 0, acknowledgedTotal: 1, items: [] });
    expect(await h.fundingRefunds.listAttention({ includeAcknowledged: true })).toMatchObject({
      items: [{ ...conflict, acknowledgement: { by: operator, reason: "Balance to be corrected" } }],
    });
    expect(await h.payments.walletFunding.reconcile(context)).toMatchObject({
      operatorAttentionCount: 0,
      recordedAttentionCount: 0,
    });
    expect(await applyKeptSettlementWalletFundingFacts(pools.settlement, h.fundingRefunds)).toEqual({
      applied: 0,
      held: 0,
      failed: 0,
    });
    expect(await h.wallet()).toEqual(final);
  }, 180_000);

  it("takes a lost dispute off the balance and returns a failed refund to it, once each, when neither was reported", async () => {
    const h = compose();
    await h.fund("100.00");
    expect(await h.refund("wfr_synthetic_bounced", "30.00")).toMatchObject({ status: "committed" });
    await h.deliver();
    expect(await h.wallet()).toMatchObject({ balance: "70.00", committed: 1, credited: 0 });
    const askAgain = () =>
      pools.payments.query(
        "UPDATE payments_wallet_funding_creation_reservations SET returned_money_check_at = now() WHERE funding_id = $1",
        [fundingId],
      );

    // The processor fails the refund and says so to nobody.
    h.processor.own.get("wfr_synthetic_bounced")!.status = "failed";
    expect((await h.payments.walletFunding.reconcile(context)).returnedMoney.found).toEqual([
      { fundingId, refundId: "wfr_synthetic_bounced", report: "refund-failed" },
    ]);
    await h.deliver();
    expect(await h.wallet()).toMatchObject({ balance: "100.00", committed: 1, credited: 1 });
    // Its report comes after all.
    await h.reported("wfr_synthetic_bounced", "failed");
    await h.deliver();
    await h.deliver(true);
    expect(await h.wallet()).toMatchObject({ balance: "100.00", committed: 1, credited: 1 });

    // A dispute is opened and lost, again without a report.
    const dispute = {
      providerDisputeId: "dp_synthetic",
      amount: "100.00",
      currencyCode: "usd",
      feeAmount: "15.00",
      lifecycleState: "lost",
    } as const;
    h.processor.script.disputes = [dispute];
    await askAgain();
    expect((await h.payments.walletFunding.reconcile(context)).returnedMoney.found).toEqual([
      { fundingId, report: "dispute-lost" },
    ]);
    await h.deliver();
    const lost = await h.settlement.wallets.loadWalletState(accountId);
    expect(lost.prepaidDisputes).toMatchObject([
      { disputeId: "dp_synthetic", disputeAmount: "100.00", disputeFeeAmount: "15.00" },
    ]);
    const after = await h.wallet();
    expect(after.balance).toBe("0.00");
    for (const state of ["lost", "created"] as const)
      await h.payments.walletFunding.processWebhook(
        {
          eventId: `evt_synthetic_dispute_${state}`,
          kind: "payment-disputed",
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: paymentReference,
          internalPaymentId: fundingId,
          providerObjectReference: dispute.providerDisputeId,
          amount: dispute.amount,
          currencyCode: "usd",
          disputeFeeAmount: dispute.feeAmount,
          disputeLifecycleState: state,
          processorStatus: state,
          failureCode: null,
          failureMessage: null,
          occurredAt: new Date().toISOString(),
        },
        context,
      );
    await askAgain();
    expect((await h.payments.walletFunding.reconcile(context)).returnedMoney).toEqual({
      checked: 1,
      unanswered: 0,
      found: [],
    });
    await h.deliver();
    await h.deliver(true);
    expect(await h.wallet()).toEqual(after);
    expect((await h.settlement.wallets.loadWalletState(accountId)).availableBalanceAmount).toBe(
      lost.availableBalanceAmount,
    );
  }, 180_000);

  it("asks again within the hour, and moves nothing, while the processor holds a paid refund in another currency", async () => {
    const h = compose();
    await h.fund("100.00");
    expect(await h.refund("wfr_synthetic_euros", "30.00")).toMatchObject({ status: "committed" });
    await h.deliver();
    const before = await h.wallet();
    expect(before).toMatchObject({ balance: "70.00", committed: 1, credited: 0 });
    const held = h.processor.own.get("wfr_synthetic_euros")!;

    held.currency = "eur";
    const pass = await h.payments.walletFunding.reconcile(context);
    expect(pass.returnedMoney).toEqual({ checked: 1, unanswered: 1, found: [] });
    expect(pass.attention).toContainEqual({
      fundingId,
      refundId: "wfr_synthetic_euros",
      classification: "refund-provider-outcome-unknown",
    });
    const { rows } = await pools.payments.query<{ soon: boolean }>(
      `SELECT returned_money_check_at BETWEEN now() AND now() + interval '1 hour' AS soon
       FROM payments_wallet_funding_creation_reservations WHERE funding_id = $1`,
      [fundingId],
    );
    expect(rows).toEqual([{ soon: true }]);
    await h.deliver();
    expect(await h.operation("wfr_synthetic_euros")).toMatchObject({ status: "committed" });
    expect(await h.wallet()).toEqual(before);
  }, 180_000);

  it("settles a refund made outside Payments and the refused refund it held, once, across both", async () => {
    const h = compose();
    await h.fund("100.00");
    const elsewhere = {
      processorRefundReference: "re_synthetic_elsewhere",
      amount: "30.00",
      currencyCode: "usd",
      status: "succeeded",
      refundId: null,
      paymentId: null,
      purpose: null,
    };
    h.processor.script.refuseNext = true;
    h.processor.script.foreign = [elsewhere];
    expect(await h.refund("wfr_synthetic_refused", "80.00")).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
    });
    await h.deliver();
    expect(await h.refundable()).toBe("20.00");

    // An operator had already taken part of it off by hand, and something else too.
    const adjusted = new Date().toISOString();
    for (const [name, status] of [
      ["partial", "posted"],
      ["unrelated", "posted"],
    ] as const) {
      await h.settlement.wallets.postEntry(
        {
          accountId,
          ledgerEntryId: `led_synthetic_${name}`,
          kind: "adjustment",
          direction: "debit",
          amount: "10.00",
          currencyCode: "usd",
          fundsStatus: "available",
          postedAt: adjusted,
          allowNegativeBalance: true,
        },
        context,
      );
      await pools.settlement.query(
        `INSERT INTO settlement_wallet_adjustment_pages (
           adjustment_id, status, target_account_id, direction, amount, currency_code, reason_code,
           requested_by, requested_at, posted_ledger_entry_id, posted_at, updated_at
         ) VALUES ($1, $2, $3, 'debit', 10, 'usd', 'operational-correction', 'usr_synthetic', $4, $5, $4, $4)`,
        [`wad_synthetic_${name}`, status, accountId, adjusted, `led_synthetic_${name}`],
      );
    }
    const settle = (unrelatedAdjustmentIds: readonly string[] = [], references = ["re_synthetic_elsewhere"]) =>
      h.fundingRefunds.settleOutsideRefunds(
        {
          fundingId,
          refundId: "wfr_synthetic_refused",
          processorRefundReferences: references,
          unrelatedAdjustmentIds,
          reason: "Refunded in the dashboard",
          by: operator,
        },
        context,
      );
    const before = await h.wallet();
    expect(await settle()).toMatchObject({
      outcome: "refused",
      reason: "adjustment-review-required",
      adjustments: [
        { adjustmentId: "wad_synthetic_partial", amount: "10.00" },
        { adjustmentId: "wad_synthetic_unrelated", amount: "10.00" },
      ],
    });
    await expect(settle([], ["re_synthetic_other"])).rejects.toMatchObject({
      code: "refund_outside_settlement_list_differs",
    });
    expect(await h.wallet()).toEqual(before);

    // The operator reverses the one posted for this refund and says the other is about something else.
    await h.settlement.wallets.postEntry(
      {
        accountId,
        ledgerEntryId: "led_synthetic_reversal",
        kind: "adjustment",
        direction: "credit",
        amount: "10.00",
        currencyCode: "usd",
        fundsStatus: "available",
        postedAt: adjusted,
      },
      context,
    );
    await pools.settlement.query(
      "UPDATE settlement_wallet_adjustment_pages SET status = 'reversed' WHERE adjustment_id = 'wad_synthetic_partial'",
    );
    const settled = {
      outcome: "settled",
      refund: {
        status: "released",
        outsideSettlement: {
          refunds: [{ processorRefundReference: "re_synthetic_elsewhere", amount: "30.00" }],
          by: operator,
          reason: "Refunded in the dashboard",
        },
      },
    };
    expect(await settle(["wad_synthetic_unrelated"])).toMatchObject(settled);
    const after = {
      balance: "70.00",
      reservedForRefund: "0.00",
      reservations: { wfr_synthetic_refused: "released", "outside:re_synthetic_elsewhere": "committed" },
      exceptions: 0,
      released: 1,
      committed: 1,
      credited: 0,
    };
    expect(await h.wallet()).toEqual(after);

    // Asked again, delivered again and looked at by a pass: nothing moves a second time.
    expect(await settle()).toMatchObject(settled);
    await h.deliver();
    await h.deliver(true);
    expect(await h.payments.walletFunding.reconcile(context)).toMatchObject({ checked: 0, operatorAttentionCount: 0 });
    expect(await h.wallet()).toEqual(after);
    expect(await h.fundingRefunds.listAttention({ includeAcknowledged: true })).toMatchObject({ total: 0, items: [] });

    // The unrelated debit left 10.00 owed. Added funds cover it, and the rest can go back to the card.
    expect(await h.refundable()).toBe("60.00");
    expect(await h.refund("wfr_synthetic_rest", "60.00")).toMatchObject({ status: "committed" });
    await h.deliver();
    expect(await h.wallet()).toMatchObject({ balance: "10.00", committed: 2 });
    expect((await h.settlement.wallets.loadWalletState(accountId)).availableBalanceAmount).toBe("-10.00");
  }, 180_000);
});

import { createHmac } from "node:crypto";
import { beforeAll, beforeEach, afterAll, describe, expect, it, vi, onTestFinished } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PaymentProcessorGateway } from "@chase-sets/payment-processing";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { module as paymentsModule } from "../../../index";
import { createPaymentsServices } from "../../../support/runtime-support/services";
import { createPaymentProcessorWebhookRoutes } from "../../payments/api/route";
import { quoteMarketplaceCheckoutFee } from "../../payments/api/marketplace-checkout-fee-policy";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../tests/test-support/checkout-processing-fee-policy";
import type { WalletFundingId } from "../domain/domain";
import { buildWalletFundingProjectionHandlers } from "../read-model/projection";
import { walletFundingSchemaMigrations } from "../read-model/schema";
import type { PrepaidRefundAuthority } from "./prepaid-refund-authority";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for wallet-funding-capture-once DB proof.");
const context: EventStoreContext = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
};
const quote = quoteMarketplaceCheckoutFee(
  {
    orderAmount: "10.00",
    externalBasisAmount: "10.00",
    balanceCreditAmount: "0.00",
    paymentMethodCategory: "card",
  },
  quotedCheckoutProcessingFeePolicyValue,
);
const secret = "whsec_synthetic_wallet_funding_db";

describe("wallet-funding-capture-once", () => {
  let pools: Readonly<Record<"payments", PgTransactionalPool>>;
  let paymentsUrl: string;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl, ["payments"], "wallet_funding_7812");
    paymentsUrl = urls.payments;
    await ensureMultiContextTestDatabases(databaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });
  function services(
    prepaidRefundAuthority?: PrepaidRefundAuthority,
    pool = pools.payments,
    createRefund: PaymentProcessorGateway["createRefund"] = async () => ({
      processorName: "stripe",
      processorRefundReference: "re_synthetic_db",
      processorStatus: "succeeded",
    }),
    gateway: Partial<PaymentProcessorGateway> = {},
  ) {
    const stripe = createStripePaymentProcessorGateway({
      secretKey: "sk_test_synthetic",
      publishableKey: "pk_test_synthetic",
      webhookSecret: secret,
    });
    return createPaymentsServices(pool, {
      prepaidRefundAuthority,
      processorGateway: {
        ...createFakePaymentProcessorGateway(),
        parseWebhook: stripe.parseWebhook,
        createRefund,
        createPaymentSession: async (input) => ({
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: `pi_synthetic_${input.paymentId}`,
          processorClientSecret: null,
          processorRedirectUrl: null,
          processorStatus: "requires_confirmation",
        }),
        ...gateway,
      },
      prepaidBalanceSwitch: { acceptsFunding: () => true },
      prepaidHoldings: { read: async () => [] },
      walletFundingEligibilityResolver: {
        resolve: async () => ({
          goodStanding: true,
          accountCreatedAt: "2020-01-01T00:00:00.000Z",
          paymentsTerms: "not-active",
        }),
      },
      checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(
        quotedCheckoutProcessingFeePolicyValue,
      ),
    });
  }
  async function create(runtime: ReturnType<typeof services>, fundingId: WalletFundingId) {
    return runtime.walletFunding.create(
      {
        fundingId,
        accountId: "acc_synthetic",
        requestedAmount: "10.00",
        currencyCode: "usd",
        paymentMethodCategory: "card",
        quoteFingerprint: quote.quote_fingerprint,
      },
      context,
    );
  }
  async function captured(runtime: ReturnType<typeof services>, fundingId: WalletFundingId) {
    await create(runtime, fundingId);
    await runtime.walletFunding.command(
      fundingId,
      {
        type: "ObserveFunding",
        outcome: "captured",
        processorPaymentReference: `pi_synthetic_${fundingId}`,
        at: new Date().toISOString(),
      },
      context,
    );
  }
  async function project(fundingId: WalletFundingId) {
    const store = createPostgresEventStore({ pool: pools.payments });
    const handlers = buildWalletFundingProjectionHandlers(pools.payments);
    const events = await store.readStream({ streamId: `payments.wallet-funding-${fundingId}` });
    for (const event of events) await handlers[event.eventType](toTransportEvent(event));
  }
  it("sweep-filter mutant selects a refused refund which the real bounded sweep excludes", async () => {
    const runtime = services();
    const fundingId: WalletFundingId = "wfp_synthetic_sweep";
    await captured(runtime, fundingId);
    await runtime.walletFunding.refund(
      { fundingId, accountId: "acc_synthetic", refundId: "wfr_synthetic_refused", amount: "10.00" },
      context,
    );
    await project(fundingId);
    const query = vi.spyOn(pools.payments, "query");
    try {
      expect((await runtime.walletFunding.reconcile(context)).checked).toBe(0);
      const sql = query.mock.calls.find(([sql]) => sql.includes("ORDER BY reconciled_at"))?.[0];
      expect(sql).toBeDefined();
      const mutant = sql!.replace(
        "'committed', 'released', 'credited', 'refused'",
        "'committed', 'released', 'credited'",
      );
      expect(mutant).not.toBe(sql);
      expect((await pools.payments.query(sql!)).rows).toEqual([]);
      expect((await pools.payments.query(mutant)).rows).toEqual([{ funding_id: fundingId }]);
      await pools.payments.query(
        `UPDATE payments_wallet_funding_pages SET state = jsonb_set(state, '{refunds,wfr_synthetic_refused,status}', '"intent"'::jsonb) WHERE funding_id = $1`,
        [fundingId],
      );
      expect((await pools.payments.query(sql!)).rows).toEqual([]);
    } finally {
      query.mockRestore();
    }
  });
  it("ledgered migration and replay converge old refused-intent projections without changing economics or reservations", async () => {
    const runtime = services();
    const fundingId: WalletFundingId = "wfp_synthetic_migration";
    await captured(runtime, fundingId);
    await runtime.walletFunding.refund(
      { fundingId, accountId: "acc_synthetic", refundId: "wfr_synthetic_old", amount: "10.00" },
      context,
    );
    await project(fundingId);
    const before = (await runtime.walletFunding.list("acc_synthetic"))[0].state;
    const migration = walletFundingSchemaMigrations.find(
      (entry) => entry.migrationId === "20260927_payments_wallet_funding_terminal_refusal_attention",
    )!;
    await pools.payments.query(
      `UPDATE payments_wallet_funding_pages SET state = jsonb_set(state - 'refundAttention', '{refunds,wfr_synthetic_old,status}', '"intent"'::jsonb) WHERE funding_id = $1`,
      [fundingId],
    );
    await pools.payments.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [
      migration.migrationId,
    ]);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    for (const statement of migration.statements) await pools.payments.query(statement);
    expect((await runtime.walletFunding.list("acc_synthetic"))[0].state).toEqual(before);
    expect(
      (
        await pools.payments.query(
          "SELECT migration_id FROM bounded_context_schema_migrations WHERE migration_id = $1",
          [migration.migrationId],
        )
      ).rows,
    ).toEqual([{ migration_id: migration.migrationId }]);
    expect(
      (
        await pools.payments.query(
          "SELECT released FROM payments_wallet_funding_creation_reservations WHERE funding_id = $1",
          [fundingId],
        )
      ).rows,
    ).toEqual([{ released: false }]);
  });
  it("ends a funding the processor never created a payment for, and gives its amount back to the limit", async () => {
    const fundingId: WalletFundingId = "wfp_synthetic_never_created";
    const lookup = vi.fn<NonNullable<PaymentProcessorGateway["retrievePaymentResultByPaymentId"]>>(async () => null);
    const runtime = services(undefined, undefined, undefined, {
      createPaymentSession: async () => {
        throw new Error("synthetic timeout");
      },
      retrievePaymentResultByPaymentId: lookup,
    });
    const remaining = async () => {
      const availability = await runtime.walletFunding.availability("acc_synthetic");
      return availability.available ? availability.rollingRemainingAmount : null;
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    await create(runtime, fundingId);
    await project(fundingId);
    expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
      checked: 1,
      attention: [{ fundingId, classification: "funding-provider-outcome-unknown" }],
    });
    expect(await remaining()).toBe("1990.00");

    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    expect(await runtime.walletFunding.reconcile(context)).toMatchObject({ checked: 1, attentionCount: 0 });
    expect(await remaining()).toBe("2000.00");
    await project(fundingId);
    expect((await runtime.walletFunding.list("acc_synthetic"))[0].state).toMatchObject({
      status: "failed",
      submissionClaimed: true,
      processorPaymentReference: null,
    });
    expect((await runtime.walletFunding.reconcile(context)).checked).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(2);
  });
  it("records a dispute of a funding whose page is behind, by asking the processor whose payment it is", async () => {
    const fundingId: WalletFundingId = "wfp_synthetic_disputed";
    const reference = `pi_synthetic_${fundingId}`;
    const lookup = vi.fn<PaymentProcessorGateway["retrievePaymentResult"]>(async () => ({
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: reference,
      processorStatus: "succeeded",
      outcome: "captured",
      occurredAt: new Date().toISOString(),
      internalPaymentId: fundingId as never,
    }));
    const runtime = services(undefined, undefined, undefined, { retrievePaymentResult: lookup });
    await captured(runtime, fundingId);
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      id: "evt_synthetic_funding_dispute",
      type: "charge.dispute.created",
      created: timestamp,
      data: {
        object: {
          id: "dp_synthetic_funding",
          charge: "ch_synthetic_funding",
          payment_intent: reference,
          amount: 1000,
          currency: "usd",
          status: "needs_response",
          reason: "fraudulent",
          balance_transactions: [],
          metadata: {},
        },
      },
    });
    const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
    const before = (await runtime.walletFunding.stateFor(fundingId)).disputes;
    await expect(
      runtime.payments.processWebhook({ rawBody: raw, signatureHeader: signature }, context),
    ).resolves.toMatchObject({ ignored: false });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(reference);
    expect((await runtime.walletFunding.stateFor(fundingId)).disputes).not.toEqual(before);
  });
  function refundAuthority(): PrepaidRefundAuthority {
    return {
      reserve: vi.fn<PrepaidRefundAuthority["reserve"]>(async (identity) => ({
        outcome: "reserved",
        reservation: { ...identity, reservationId: "synthetic-db-reservation" },
      })),
      commit: vi.fn<PrepaidRefundAuthority["commit"]>(async () => ({ outcome: "committed" })),
      release: vi.fn<PrepaidRefundAuthority["release"]>(async () => ({ outcome: "released" })),
      credit: vi.fn<PrepaidRefundAuthority["credit"]>(async () => ({ outcome: "credited" })),
      settleOutside: vi.fn<PrepaidRefundAuthority["settleOutside"]>(async () => ({ outcome: "not-settled" })),
    };
  }
  it("recovers a missed post-commit settlement after inbox replay and restart without resubmitting the refund", async () => {
    const single = createPgPool(paymentsUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    onTestFinished(() => closeMultiContextTestPools({ payments: single }));
    const authority = refundAuthority();
    const createRefund = vi.fn<PaymentProcessorGateway["createRefund"]>(async () => ({
      processorName: "stripe",
      processorRefundReference: "re_synthetic_db",
      processorStatus: "pending",
    }));
    const fundingId = "wfp_synthetic_recovery";
    const refundId = "wfr_synthetic_recovery";
    const initial = services(authority, single, createRefund);
    await captured(initial, fundingId);
    const operation = await initial.walletFunding.refund(
      { fundingId, accountId: "acc_synthetic", refundId, amount: "2.00" },
      context,
    );
    expect(operation.status).toBe("pending");
    await project(fundingId);

    // The inbox reads on its client. Fail only the subsequent pool read before Settlement can run.
    const interrupted = services(
      authority,
      {
        connect: () => single.connect(),
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          if (values?.[0] === `payments.wallet-funding-${fundingId}`)
            throw new Error("synthetic settlement read outage");
          return single.query<Row>(sql, values);
        },
      },
      createRefund,
    );
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      id: "evt_synthetic_refund_recovery",
      type: "refund.updated",
      created: timestamp,
      data: {
        object: {
          id: "re_synthetic_db",
          payment_intent: `pi_synthetic_${fundingId}`,
          amount: 200,
          currency: "usd",
          status: "succeeded",
          metadata: { payment_id: fundingId, refund_id: refundId, purpose: "wallet-funding" },
        },
      },
    });
    const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
    const route = createPaymentProcessorWebhookRoutes(interrupted.payments);
    const deliver = () =>
      route.request("/webhooks", {
        method: "POST",
        headers: { "stripe-signature": signature, "content-type": "application/json" },
        body: raw,
      });
    expect((await deliver()).status).toBe(400);
    const replay = await deliver();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ ignored: true, failure_class: "inbox-conflict" });
    expect(authority.commit).not.toHaveBeenCalled();
    await project(fundingId);
    const restarted = services(authority, single, createRefund);
    expect((await restarted.walletFunding.stateFor(fundingId)).refunds[refundId].status).toBe(
      "success-awaiting-commit",
    );
    expect(await restarted.walletFunding.reconcile(context)).toMatchObject({ checked: 1, attentionCount: 0 });
    expect((await restarted.walletFunding.stateFor(fundingId)).refunds[refundId].status).toBe("committed");
    await project(fundingId);
    expect((await restarted.walletFunding.reconcile(context)).checked).toBe(0);
    expect(createRefund).toHaveBeenCalledOnce();
    expect(authority.commit).toHaveBeenCalledOnce();
    expect(authority.release).not.toHaveBeenCalled();
    expect(
      (
        await single.query(
          "SELECT event_id FROM event_store_events WHERE event_type = 'payments.wallet-funding-refunded'",
        )
      ).rows,
    ).toHaveLength(1);
  });
  it("signed failed report for a committed refund records one failure and one credit before 200 and survives inbox replay/restart and projection replay", async () => {
    const authority = refundAuthority();
    const runtime = services(authority);
    const fundingId: WalletFundingId = "wfp_synthetic_failed_refund";
    const refundId = "wfr_synthetic_db";
    await captured(runtime, fundingId);
    await runtime.walletFunding.refund({ fundingId, accountId: "acc_synthetic", refundId, amount: "2.00" }, context);
    await project(fundingId);
    expect((await runtime.walletFunding.stateFor(fundingId)).refunds[refundId].status).toBe("committed");
    const commitCalls = vi.mocked(authority.commit).mock.calls.length;
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      id: "evt_synthetic_refund_failed",
      type: "refund.failed",
      created: timestamp,
      data: {
        object: {
          id: "re_synthetic_db",
          payment_intent: `pi_synthetic_${fundingId}`,
          amount: 200,
          currency: "usd",
          status: "failed",
          failure_reason: "lost_or_stolen_card",
          metadata: { payment_id: fundingId, refund_id: refundId, purpose: "wallet-funding" },
        },
      },
    });
    const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
    for (let replay = 0; replay < 2; replay++) {
      const restarted = services(authority);
      const route = createPaymentProcessorWebhookRoutes({
        ...restarted.payments,
        processWebhook: async (input, context) => {
          const result = await restarted.payments.processWebhook(input, context);
          const durable = await services(authority).walletFunding.stateFor(fundingId);
          expect(durable.refunds[refundId].status).toBe("credited");
          expect(durable.refundAttention).toHaveLength(0);
          return result;
        },
      });
      const response = await route.request("/webhooks", {
        method: "POST",
        headers: { "stripe-signature": signature, "content-type": "application/json" },
        body: raw,
      });
      expect(response.status).toBe(200);
    }
    for (let replay = 0; replay < 2; replay++) await project(fundingId);
    const visible = (await runtime.walletFunding.list("acc_synthetic"))[0].state;
    expect(visible.refunds[refundId].status).toBe("credited");
    expect(visible.refundedAmount).toBe("0.00");
    expect((await services(authority).walletFunding.reconcile(context)).checked).toBe(0);
    expect(
      (await pools.payments.query("SELECT provider_event_id FROM payments_provider_webhook_events")).rows,
    ).toHaveLength(1);
    expect(
      (
        await pools.payments.query(
          "SELECT event_id FROM event_store_events WHERE event_type = 'payments.wallet-funding-refund-failed'",
        )
      ).rows,
    ).toHaveLength(1);
    expect(authority.credit).toHaveBeenCalledOnce();
    // The credit step confirms the commit first; Settlement answers a repeated commit without a second entry.
    expect(authority.commit).toHaveBeenCalledTimes(commitCalls + 1);
    expect(authority.release).not.toHaveBeenCalled();
  });
  it("signed unknown-identity webhook persists one attention before 200 and survives inbox replay/restart and projection replay", async () => {
    const authority = refundAuthority();
    const runtime = services(authority);
    const fundingId: WalletFundingId = "wfp_synthetic_attention";
    await captured(runtime, fundingId);
    await project(fundingId);
    const before = await runtime.walletFunding.stateFor(fundingId);
    const commitCalls = vi.mocked(authority.commit).mock.calls.length;
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      id: "evt_synthetic_refund_attention",
      type: "refund.updated",
      created: timestamp,
      data: {
        object: {
          id: "re_synthetic_db",
          payment_intent: `pi_synthetic_${fundingId}`,
          amount: 200,
          currency: "usd",
          status: "succeeded",
          metadata: {},
        },
      },
    });
    const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
    const reason = "unknown-refund-identity";
    for (let replay = 0; replay < 2; replay++) {
      const restarted = services(authority);
      const route = createPaymentProcessorWebhookRoutes({
        ...restarted.payments,
        processWebhook: async (input, context) => {
          const result = await restarted.payments.processWebhook(input, context);
          const durable = await services(authority).walletFunding.stateFor(fundingId);
          expect(durable.refundAttention).toHaveLength(1);
          expect(durable.refundAttention[0].reason).toBe(reason);
          expect({ ...durable, refundAttention: [] }).toEqual(before);
          return result;
        },
      });
      const response = await route.request("/webhooks", {
        method: "POST",
        headers: { "stripe-signature": signature, "content-type": "application/json" },
        body: raw,
      });
      expect(response.status).toBe(200);
    }
    for (let replay = 0; replay < 2; replay++) await project(fundingId);
    const visible = (await runtime.walletFunding.list("acc_synthetic"))[0].state;
    expect(visible.refundAttention).toEqual((await runtime.walletFunding.stateFor(fundingId)).refundAttention);
    expect({ ...visible, refundAttention: [] }).toEqual(before);
    expect(
      (await pools.payments.query("SELECT provider_event_id FROM payments_provider_webhook_events")).rows,
    ).toHaveLength(1);
    expect(
      (
        await pools.payments.query(
          "SELECT event_id FROM event_store_events WHERE event_type = 'payments.wallet-funding-refund-attention-recorded'",
        )
      ).rows,
    ).toHaveLength(1);
    expect(authority.commit).toHaveBeenCalledTimes(commitCalls);
    expect(authority.release).not.toHaveBeenCalled();
    // What was recorded reaches an operator: the read across accounts holds it and every pass counts it.
    const item = {
      kind: "recorded",
      fundingId,
      accountId: "acc_synthetic",
      refundId: null,
      reason,
      processorRefundReference: "re_synthetic_db",
      status: "succeeded",
      operationStatus: null,
      at: expect.any(String),
      attentionIndex: 0,
      acknowledgement: null,
      foreignRefunds: null,
      liveRefundTotal: null,
    };
    expect(await runtime.walletFunding.listRefundAttention()).toEqual({
      total: 1,
      recordedTotal: 1,
      acknowledgedTotal: 0,
      items: [item],
    });
    for (let pass = 0; pass < 2; pass++) {
      // The pass had nothing of its own to finish; what waits for an operator is counted from the read.
      expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
        attentionCount: 0,
        operatorAttentionCount: 1,
        recordedAttentionCount: 1,
        operatorAttention: [{ kind: "recorded", fundingId, reason }],
        refusedCreations: { sinceHours: 24, total: 0, byCode: {} },
      });
    }
    // An operator takes it on: it is no longer counted or listed by default, and it stays on record.
    await expect(
      runtime.walletFunding.acknowledgeRefundAttention(
        { fundingId, index: 1, by: "usr_operator", reason: "Seen" },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_attention_not_found" });
    const taken = await runtime.walletFunding.acknowledgeRefundAttention(
      { fundingId, index: 0, by: "usr_operator", reason: "Refund identified by hand" },
      context,
    );
    expect(taken).toMatchObject({
      fundingId,
      index: 0,
      reason,
      acknowledgement: { by: "usr_operator", reason: "Refund identified by hand", at: expect.any(String) },
    });
    await runtime.walletFunding.acknowledgeRefundAttention(
      { fundingId, index: 0, by: "usr_second", reason: "Again" },
      context,
    );
    for (let replay = 0; replay < 2; replay++) await project(fundingId);
    expect(await runtime.walletFunding.listRefundAttention()).toEqual({
      total: 0,
      recordedTotal: 0,
      acknowledgedTotal: 1,
      items: [],
    });
    expect(await runtime.walletFunding.listRefundAttention({ includeAcknowledged: true })).toEqual({
      total: 0,
      recordedTotal: 0,
      acknowledgedTotal: 1,
      items: [{ ...item, acknowledgement: taken.acknowledgement }],
    });
    expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
      operatorAttentionCount: 0,
      recordedAttentionCount: 0,
      operatorAttention: [],
    });
    expect(
      (
        await pools.payments.query(
          "SELECT event_id FROM event_store_events WHERE event_type = 'payments.wallet-funding-refund-attention-recorded'",
        )
      ).rows,
    ).toHaveLength(2);
    expect((await runtime.walletFunding.stateFor(fundingId)).refundAttention).toHaveLength(1);
  });
  it("lists the refunds that wait for a person across accounts and counts the creations refused in the last day", async () => {
    const runtime = services();
    const fundingId: WalletFundingId = "wfp_synthetic_waiting";
    await captured(runtime, fundingId);
    await project(fundingId);
    const now = new Date().toISOString();
    const rejection = (code: string | null) => ({
      httpStatus: 400,
      providerRequestId: "req_synthetic",
      type: "invalid_request_error",
      code,
      messageCode: null,
      declineCode: null,
      param: null,
    });
    const earlier = new Date(Date.parse(now) - 60_000).toISOString();
    const foreign = {
      processorRefundReference: "re_synthetic_foreign",
      amount: "7.00",
      currencyCode: "usd",
      status: "succeeded",
    };
    const held = (refundId: string, shownAt: string, recheckAt: string | null) => ({
      refundId,
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
      processorRefundReference: null,
      updatedAt: shownAt,
      rejectedAt: earlier,
      rejection: rejection("balance_insufficient"),
      otherRefunds: {
        foreignRefunds: [foreign],
        liveRefundTotal: "7.00",
        evidenceId: "req_synthetic_list",
        at: shownAt,
      },
      ...(recheckAt ? { recheck: { by: "usr_operator", reason: "Seen", at: recheckAt } } : {}),
    });
    const refunds = {
      wfr_held: held("wfr_held", now, null),
      // Looked at since what the list shows last changed: an operator has it.
      wfr_looked: held("wfr_looked", earlier, now),
      // The list has shown something new since the last look: it counts again.
      wfr_changed: held("wfr_changed", now, earlier),
      wfr_late: {
        refundId: "wfr_late",
        status: "credited",
        exception: null,
        processorRefundReference: "re_synthetic_late",
        updatedAt: now,
        unverifiedSuccess: { evidenceId: "evt_synthetic_late", at: now },
      },
      wfr_released: {
        refundId: "wfr_released",
        status: "released",
        exception: null,
        processorRefundReference: null,
        updatedAt: now,
        rejectedAt: now,
        rejection: rejection("account_invalid"),
      },
      // Refused long ago and released only now: it is not a refusal of the last day.
      wfr_old: {
        refundId: "wfr_old",
        status: "released",
        exception: null,
        processorRefundReference: null,
        updatedAt: now,
        rejectedAt: "2020-01-01T00:00:00.000Z",
        rejection: rejection("balance_insufficient"),
      },
    };
    await pools.payments.query(
      `UPDATE payments_wallet_funding_pages SET state = jsonb_set(state, '{refunds}', $2::jsonb) WHERE funding_id = $1`,
      [fundingId, JSON.stringify(refunds)],
    );
    const attention = await runtime.walletFunding.listRefundAttention();
    expect(attention).toMatchObject({ total: 3, recordedTotal: 0, acknowledgedTotal: 1 });
    expect(attention.items.map((item) => [item.kind, item.accountId, item.refundId, item.reason]).sort()).toEqual([
      ["waiting", "acc_synthetic", "wfr_changed", "create-rejected-unknown-live-refund"],
      ["waiting", "acc_synthetic", "wfr_held", "create-rejected-unknown-live-refund"],
      ["waiting", "acc_synthetic", "wfr_late", "refund-success-after-failure-unverified"],
    ]);
    // A held refusal shows the refunds of the payment that this funding did not make.
    expect(attention.items.find((item) => item.refundId === "wfr_held")).toMatchObject({
      operationStatus: "unknown",
      attentionIndex: null,
      acknowledgement: null,
      foreignRefunds: [foreign],
      liveRefundTotal: "7.00",
    });
    expect(attention.items.find((item) => item.refundId === "wfr_late")).toMatchObject({
      operationStatus: "credited",
      foreignRefunds: null,
      liveRefundTotal: null,
    });
    const all = await runtime.walletFunding.listRefundAttention({ includeAcknowledged: true });
    expect(all).toMatchObject({ total: 3, acknowledgedTotal: 1 });
    expect(all.items.find((item) => item.refundId === "wfr_looked")).toMatchObject({
      acknowledgement: { by: "usr_operator", reason: "Seen", at: now },
      foreignRefunds: [foreign],
    });
    expect(all.items).toHaveLength(4);
    const second = await runtime.walletFunding.listRefundAttention({ limit: 1, offset: 1 });
    expect([second.total, second.items.length]).toEqual([3, 1]);
    const pass = await runtime.walletFunding.reconcile(context);
    expect(pass).toMatchObject({ attentionCount: 0, operatorAttentionCount: 3, recordedAttentionCount: 0 });
    expect(pass.operatorAttention.map((entry) => entry.refundId).sort()).toEqual([
      "wfr_changed",
      "wfr_held",
      "wfr_late",
    ]);
    expect(pass.refusedCreations).toEqual({
      sinceHours: 24,
      total: 4,
      byCode: { account_invalid: 1, balance_insufficient: 3 },
    });
    // A late success that is still unread is by itself a reason for the pass to take the funding up.
    const setRefunds = (value: object) =>
      pools.payments.query(
        `UPDATE payments_wallet_funding_pages SET state = jsonb_set(state, '{refunds}', $2::jsonb) WHERE funding_id = $1`,
        [fundingId, JSON.stringify(value)],
      );
    await setRefunds({ wfr_late: refunds.wfr_late });
    expect((await runtime.walletFunding.reconcile(context)).checked).toBe(1);
    await setRefunds({ wfr_late: { ...refunds.wfr_late, unverifiedSuccess: null } });
    expect((await runtime.walletFunding.reconcile(context)).checked).toBe(0);
  });
  describe("wallet-funding-returned-money-check", () => {
    type Disputes = Awaited<ReturnType<NonNullable<PaymentProcessorGateway["retrievePaymentDisputes"]>>>;
    const id = (index: number): WalletFundingId => `wfp_synthetic_${String(index).padStart(2, "0")}`;
    const lost = {
      providerDisputeId: "dp_synthetic",
      amount: quote.processor_amount,
      currencyCode: "usd",
      feeAmount: "15.00",
      lifecycleState: "lost",
    } as const;
    /** Captured fundings, `wfp_synthetic_00` the oldest, and a processor whose disputes the test says. */
    async function capturedFundings(count: number, disputes: (reference: string) => Promise<Disputes>) {
      const retrievePaymentDisputes = vi.fn(async (input: Readonly<{ processorPaymentReference: string }>) =>
        disputes(input.processorPaymentReference.replace("pi_synthetic_", "")),
      );
      const runtime = services(undefined, undefined, undefined, { retrievePaymentDisputes });
      for (let index = 0; index < count; index += 1) {
        await captured(runtime, id(index));
        await project(id(index));
        await pools.payments.query(
          `UPDATE payments_wallet_funding_creation_reservations
           SET created_at = now() - interval '2 hours' + $2 * interval '1 minute' WHERE funding_id = $1`,
          [id(index), index],
        );
      }
      const asked = () => {
        const references = retrievePaymentDisputes.mock.calls.map(([{ processorPaymentReference }]) =>
          processorPaymentReference.replace("pi_synthetic_", ""),
        );
        retrievePaymentDisputes.mockClear();
        return references;
      };
      return { runtime, asked };
    }
    /** The hours until each funding is asked about again. */
    const waits = async () =>
      (
        await pools.payments.query<{ hours: number | null }>(
          `SELECT round(extract(epoch FROM returned_money_check_at - now()) / 3600)::int AS hours
           FROM payments_wallet_funding_creation_reservations ORDER BY funding_id`,
        )
      ).rows.map(({ hours }) => hours);
    const disputeFacts = async () =>
      (
        await pools.payments.query<{ lifecycle: string }>(
          `SELECT payload->>'lifecycle' AS lifecycle FROM event_store_events
           WHERE event_type = 'payments.wallet-funding-dispute-recorded' ORDER BY global_position`,
        )
      ).rows.map(({ lifecycle }) => lifecycle);

    it("asks about each captured funding once a day, the longest waiting first and no more than 25 a pass", async () => {
      const { runtime, asked } = await capturedFundings(27, async () => []);
      const unpaid: WalletFundingId = "wfp_synthetic_unpaid";
      await create(runtime, unpaid);
      await project(unpaid);

      expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
        returnedMoney: { checked: 25, unanswered: 0, found: [] },
      });
      expect(asked()).toEqual(Array.from({ length: 25 }, (_, index) => id(index)));
      expect((await runtime.walletFunding.reconcile(context)).returnedMoney.checked).toBe(2);
      expect(asked()).toEqual([id(25), id(26)]);
      expect((await runtime.walletFunding.reconcile(context)).returnedMoney.checked).toBe(0);
      expect(await waits()).toEqual([...Array.from({ length: 27 }, () => 24), null]);

      // The next day those that waited longest go first, whichever was added first.
      await pools.payments.query(
        `UPDATE payments_wallet_funding_creation_reservations SET returned_money_check_at = now() - CASE funding_id
           WHEN $1 THEN interval '1 minute' ELSE interval '2 minutes' END WHERE funding_id IN ($1, $2)`,
        [id(3), id(9)],
      );
      // Nothing was recorded about this one for longer than a card payment can be disputed.
      await pools.payments.query(
        "UPDATE payments_wallet_funding_creation_reservations SET returned_money_check_at = now() WHERE funding_id = $1",
        [id(1)],
      );
      await pools.payments.query(
        "UPDATE payments_wallet_funding_pages SET updated_at = now() - interval '541 days' WHERE funding_id = $1",
        [id(1)],
      );
      expect((await runtime.walletFunding.reconcile(context)).returnedMoney.checked).toBe(2);
      expect(asked()).toEqual([id(9), id(3)]);
    }, 60_000);

    it("stops after three payments the processor does not answer for and asks about them again in an hour", async () => {
      const { runtime, asked } = await capturedFundings(5, async (fundingId) => {
        if (fundingId === id(4)) return [lost];
        throw new Error("synthetic outage");
      });
      expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
        checked: 0,
        returnedMoney: { checked: 3, unanswered: 3, found: [] },
        attention: [0, 1, 2].map((index) => ({
          fundingId: id(index),
          classification: "funding-returned-money-unknown",
        })),
      });
      expect(asked()).toEqual([id(0), id(1), id(2)]);
      expect(await waits()).toEqual([1, 1, 1, null, null]);
      expect((await runtime.walletFunding.reconcile(context)).returnedMoney).toEqual({
        checked: 2,
        unanswered: 1,
        found: [{ fundingId: id(4), report: "dispute-lost" }],
      });
      expect(await waits()).toEqual([1, 1, 1, 1, 24]);
    });

    it.each([
      ["the answer comes last", "answered", 1],
      ["the answer comes first", "unanswered", 24],
    ] as const)("keeps the first word of two passes that overlap when %s", async (_case, held, hours) => {
      const asking = { count: 0, release: () => {} };
      const wait = new Promise<void>((resolve) => (asking.release = resolve));
      const { runtime } = await capturedFundings(1, async () => {
        asking.count += 1;
        const outcome = asking.count === 1 ? held : held === "answered" ? "unanswered" : "answered";
        if (asking.count === 1) await wait;
        if (outcome === "unanswered") throw new Error("synthetic outage");
        return [];
      });
      const slow = runtime.walletFunding.reconcile(context);
      await vi.waitFor(() => expect(asking.count).toBe(1));
      await runtime.walletFunding.reconcile(context);
      expect(asking.count).toBe(2);
      asking.release();
      expect((await slow).returnedMoney.checked).toBe(1);
      expect(await waits()).toEqual([hours]);
    });

    it("shows an operator a payment the processor does not answer for in six hours, until it does", async () => {
      const answer: { disputes: Disputes } = { disputes: null };
      const { runtime } = await capturedFundings(1, async () => answer.disputes);
      const shift = (hours: number) =>
        pools.payments.query(
          `UPDATE payments_wallet_funding_creation_reservations SET returned_money_check_at = now(),
             returned_money_unanswered_since = returned_money_unanswered_since - make_interval(hours => $1)`,
          [hours],
        );
      expect((await runtime.walletFunding.reconcile(context)).operatorAttentionCount).toBe(0);
      await shift(5);
      expect((await runtime.walletFunding.reconcile(context)).operatorAttentionCount).toBe(0);
      await shift(1);
      // Asking goes on for it however long ago anything was recorded about it.
      await pools.payments.query("UPDATE payments_wallet_funding_pages SET updated_at = now() - interval '541 days'");
      expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
        returnedMoney: { checked: 1, unanswered: 1 },
        operatorAttentionCount: 1,
        recordedAttentionCount: 0,
        operatorAttention: [{ kind: "waiting", fundingId: id(0), reason: "funding-returned-money-unknown" }],
      });
      expect((await runtime.walletFunding.listRefundAttention()).items).toEqual([
        {
          kind: "waiting",
          fundingId: id(0),
          accountId: "acc_synthetic",
          refundId: null,
          reason: "funding-returned-money-unknown",
          processorRefundReference: null,
          status: null,
          operationStatus: null,
          at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
          attentionIndex: null,
          acknowledgement: null,
          foreignRefunds: null,
          liveRefundTotal: null,
        },
      ]);
      answer.disputes = [];
      await shift(0);
      expect(await runtime.walletFunding.reconcile(context)).toMatchObject({
        returnedMoney: { checked: 1, unanswered: 0 },
        operatorAttentionCount: 0,
      });
    });

    it.each(["before", "after"] as const)(
      "records a lost dispute once when its signed report comes %s the processor is asked",
      async (order) => {
        const { runtime } = await capturedFundings(1, async () => [lost]);
        const timestamp = Math.floor(Date.now() / 1000);
        const raw = JSON.stringify({
          id: "evt_synthetic_dispute_closed",
          type: "charge.dispute.closed",
          created: timestamp,
          data: {
            object: {
              id: "dp_synthetic",
              status: "lost",
              amount: Math.round(Number(quote.processor_amount) * 100),
              currency: "usd",
              payment_intent: `pi_synthetic_${id(0)}`,
              balance_transactions: [{ fee: 1500, currency: "usd" }],
            },
          },
        });
        const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
        const deliver = async () => {
          const response = await createPaymentProcessorWebhookRoutes(runtime.payments).request("/webhooks", {
            method: "POST",
            headers: { "stripe-signature": signature, "content-type": "application/json" },
            body: raw,
          });
          expect(await response.json()).toEqual({ received: true, ignored: false });
        };
        if (order === "before") await deliver();
        expect((await runtime.walletFunding.reconcile(context)).returnedMoney.found).toEqual(
          order === "before" ? [] : [{ fundingId: id(0), report: "dispute-lost" }],
        );
        if (order === "after") await deliver();
        expect(await disputeFacts()).toEqual(["lost"]);
      },
    );
  });
  it("commits a signed cancellation, quota release and inbox receipt once on one connection", async () => {
    const single = createPgPool(paymentsUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    onTestFinished(() => closeMultiContextTestPools({ payments: single }));
    const runtime = services(undefined, single);
    const fundingId = "wfp_synthetic_cancel";
    await create(runtime, fundingId);
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      id: "evt_synthetic_funding_cancel",
      type: "payment_intent.canceled",
      created: timestamp,
      data: {
        object: {
          id: `pi_synthetic_${fundingId}`,
          status: "canceled",
          metadata: { payment_id: fundingId, purpose: "wallet-funding" },
        },
      },
    });
    const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
    const route = createPaymentProcessorWebhookRoutes(runtime.payments);
    const deliver = () =>
      route.request("/webhooks", {
        method: "POST",
        headers: { "stripe-signature": signature, "content-type": "application/json" },
        body: raw,
      });
    expect(await (await deliver()).json()).toEqual({ received: true, ignored: false });
    expect(await (await deliver()).json()).toMatchObject({
      received: true,
      ignored: true,
      failure_class: "inbox-conflict",
    });
    expect((await runtime.walletFunding.stateFor(fundingId)).status).toBe("cancelled");
    expect(
      (
        await single.query("SELECT released FROM payments_wallet_funding_creation_reservations WHERE funding_id = $1", [
          fundingId,
        ])
      ).rows,
    ).toEqual([{ released: true }]);
    expect(
      (
        await single.query(
          "SELECT event_id FROM event_store_events WHERE event_type = 'payments.wallet-funding-cancelled'",
        )
      ).rows,
    ).toHaveLength(1);
    expect((await single.query("SELECT provider_event_id FROM payments_provider_webhook_events")).rows).toHaveLength(1);
  });
  it("signed metadata-only funding capture uses one inbox row and fact, no Payment row or order fact, across two funding attempts", async () => {
    const runtime = services();
    await create(runtime, "wfp_synthetic_a");
    await create(runtime, "wfp_synthetic_b");
    expect(
      (await pools.payments.query("SELECT funding_id FROM payments_wallet_funding_creation_reservations")).rows,
    ).toHaveLength(2);
    expect((await pools.payments.query("SELECT payment_id FROM payments_payment_pages")).rows).toHaveLength(0);
    const timestamp = Math.floor(Date.now() / 1000);
    const raw = JSON.stringify({
      id: "evt_synthetic_funding_capture",
      type: "payment_intent.succeeded",
      created: timestamp,
      data: {
        object: {
          id: "pi_synthetic_wfp_synthetic_a",
          status: "succeeded",
          amount: Number(quote.processor_amount) * 100,
          currency: "usd",
          metadata: { payment_id: "wfp_synthetic_a", purpose: "wallet-funding" },
        },
      },
    });
    const signature = `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${raw}`).digest("hex")}`;
    const route = createPaymentProcessorWebhookRoutes(runtime.payments);
    for (let replay = 0; replay < 2; replay++) {
      const response = await route.request("/webhooks", {
        method: "POST",
        headers: { "stripe-signature": signature, "content-type": "application/json" },
        body: raw,
      });
      expect(response.status).toBe(200);
    }
    expect(
      (await pools.payments.query("SELECT provider_event_id FROM payments_provider_webhook_events")).rows,
    ).toHaveLength(1);
    const facts = await pools.payments.query<{ event_type: string; payload: Record<string, unknown> }>(
      "SELECT event_type, payload FROM event_store_events",
    );
    const captures = facts.rows.filter((row) => row.event_type === "payments.wallet-funding-captured");
    expect(captures).toHaveLength(1);
    expect(captures[0].payload).toMatchObject({
      requestedAmount: "10.00",
      feeAmount: quote.marketplace_checkout_fee_amount,
      grossAmount: quote.processor_amount,
    });
    expect(facts.rows.some((row) => row.event_type.startsWith("payments.payment-"))).toBe(false);
    expect((await pools.payments.query("SELECT * FROM notification_outbox")).rows).toHaveLength(0);
  });
  it("shared-reservation mutant prevents the required second funding", async () => {
    const runtime = services();
    await create(runtime, "wfp_synthetic_a");
    await pools.payments.query(
      "CREATE UNIQUE INDEX synthetic_shared_reservation_mutant ON payments_wallet_funding_creation_reservations (account_id)",
    );
    await expect(create(runtime, "wfp_synthetic_b")).rejects.toMatchObject({ code: "23505" });
  });
});

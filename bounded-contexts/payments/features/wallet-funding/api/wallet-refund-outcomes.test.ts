import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryFunction, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { walletRefundCaptures } from "@chase-sets/stripe-payments/wallet-refund-captures";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../tests/test-support/checkout-processing-fee-policy";
import { createWalletFundingRuntime } from "./runtime";
import type { PrepaidRefundAuthority, PrepaidRefundReservation } from "./prepaid-refund-authority";
import type { WalletFundingId } from "../domain/domain";

type Capture = Readonly<{
  httpStatus: number;
  requestId: string;
  idempotentReplayed: boolean;
  response: unknown;
  requestFields?: Readonly<Record<string, string>>;
}>;
type Answer = () => Response | Promise<Response>;

const context: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
};
const at = "2026-09-27T00:00:00.000Z";
const dayAfter = "2026-09-28T06:00:00.000Z";
const accountId = "acc_synthetic" as const;
const captured = (capture: Capture, body: unknown = capture.response): Answer => {
  return () =>
    new Response(JSON.stringify(body), {
      status: capture.httpStatus,
      headers: {
        "Request-Id": capture.requestId,
        ...(capture.idempotentReplayed ? { "Idempotent-Replayed": "true" } : {}),
      },
    });
};
const synthetic =
  (body: unknown, status = 200, requestId: string | null = "req_synthetic"): Answer =>
  () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: requestId ? { "Request-Id": requestId } : {},
    });
const identityOf = (capture: Capture) => ({
  accountId,
  fundingId: capture.requestFields!["metadata[payment_id]"] as WalletFundingId,
  refundId: capture.requestFields!["metadata[refund_id]"]!,
  amount: (Number(capture.requestFields!.amount) / 100).toFixed(2),
  processorPaymentReference: capture.requestFields!.payment_intent!,
});

/**
 * The runtime over the real Stripe adapter. `stripe` is the exact sequence of answers the processor
 * gives: a request with no answer queued, or of another kind than the next one, fails the test.
 */
function harness(
  funding: Readonly<{ fundingId: WalletFundingId; processorPaymentReference: string }>,
  options: Readonly<{ eventStore?: EventStore; authority?: PrepaidRefundAuthority; requestedAmount?: string }> = {},
) {
  const store = options.eventStore ?? createInMemoryEventStore().eventStore;
  const calls: string[] = [];
  const reservations = new Map<string, PrepaidRefundReservation>();
  const authority: PrepaidRefundAuthority = options.authority ?? {
    reserve: vi.fn<PrepaidRefundAuthority["reserve"]>(async (input) => {
      calls.push("reserve");
      const reservation = reservations.get(input.refundId) ?? {
        ...input,
        reservationId: `synthetic:${input.refundId}`,
      };
      reservations.set(input.refundId, reservation);
      return { outcome: "reserved", reservation };
    }),
    commit: vi.fn<PrepaidRefundAuthority["commit"]>(async () => {
      calls.push("commit");
      return { outcome: "committed" };
    }),
    release: vi.fn<PrepaidRefundAuthority["release"]>(async () => {
      calls.push("release");
      return { outcome: "released" };
    }),
    credit: vi.fn<PrepaidRefundAuthority["credit"]>(async () => {
      calls.push("credit");
      return { outcome: "credited" };
    }),
  };
  const stripe: [string, Answer][] = [];
  const requests: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init?: RequestInit) => {
      const target = new URL(String(url));
      const request = `${init?.method ?? "GET"} ${target.pathname}`;
      requests.push(request);
      const next = stripe.shift();
      if (!next || next[0] !== request) throw new Error(`unexpected processor request ${request}`);
      return next[1]();
    }),
  );
  let clock = at;
  const query: PgQueryFunction = async <Row>(sql: string) => ({
    rows: (sql.includes("COALESCE(sum")
      ? [{ amount: "0.00" }]
      : sql.includes("ORDER BY reconciled_at")
        ? [{ funding_id: funding.fundingId }]
        : []) as Row[],
  });
  const pool: PgTransactionalPool = { query, connect: async () => ({ query, release: () => {} }) };
  const gateway = createStripePaymentProcessorGateway({
    secretKey: "sk_test_synthetic",
    publishableKey: "pk_test_synthetic",
    webhookSecret: "whsec_synthetic",
    apiBaseUrl: "https://stripe.synthetic.test",
  });
  const runtime = createWalletFundingRuntime({
    eventStore: store,
    pool,
    processorGateway: gateway,
    prepaidRefundAuthority: authority,
    now: () => new Date(clock),
    environment: { DEPLOYMENT_ENVIRONMENT: "test" },
    walletFundingEligibilityResolver: { resolve: async () => ({ goodStanding: true, paymentsTerms: "not-active" }) },
    checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(quotedCheckoutProcessingFeePolicyValue),
  });
  async function fund() {
    const requestedAmount = options.requestedAmount ?? "10.00";
    await runtime.command(
      funding.fundingId,
      {
        type: "Quote",
        quote: {
          fundingId: funding.fundingId,
          accountId,
          requestedAmount,
          feeAmount: "0.00",
          grossAmount: requestedAmount,
          currencyCode: "usd",
          quoteFingerprint: "synthetic",
          quotedAt: at,
          savedInstrumentId: null,
        },
      },
      context,
    );
    await runtime.command(
      funding.fundingId,
      {
        type: "RecordCreated",
        processorPaymentReference: funding.processorPaymentReference,
        processorRedirectUrl: null,
      },
      context,
    );
    await runtime.command(
      funding.fundingId,
      {
        type: "ObserveFunding",
        outcome: "captured",
        processorPaymentReference: funding.processorPaymentReference,
        at,
      },
      context,
    );
  }
  const refund = (identity: ReturnType<typeof identityOf>) =>
    runtime.refund(
      { fundingId: identity.fundingId, accountId, refundId: identity.refundId, amount: identity.amount },
      context,
    );
  const operation = async (refundId: string) => (await runtime.stateFor(funding.fundingId)).refunds[refundId]!;
  const recorded = async () =>
    (await store.readStream({ streamId: `payments.wallet-funding-${funding.fundingId}` })).map((event) => ({
      type: event.eventType,
      data: event.payload as Record<string, unknown>,
    }));
  // `then` are the answers to what the runtime asks the processor after the webhook's own charge read.
  const webhook = async (event: unknown, charge: Capture, ...then: [string, Answer][]) => {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify(event);
    const signatureHeader = `t=${timestamp},v1=${createHmac("sha256", "whsec_synthetic").update(`${timestamp}.${rawBody}`).digest("hex")}`;
    stripe.push([`GET /v1/charges/${(charge.response as { id: string }).id}`, captured(charge)], ...then);
    const mapped = await gateway.parseWebhook({ rawBody, signatureHeader });
    return runtime.processWebhook(mapped!, context);
  };
  return {
    runtime,
    store,
    gateway,
    authority,
    calls,
    stripe,
    requests,
    reservations,
    fund,
    refund,
    operation,
    recorded,
    webhook,
    setClock: (value: string) => {
      clock = value;
    },
  };
}
const REFUNDS = "POST /v1/refunds";
const LIST = "GET /v1/refunds";
afterEach(() => vi.unstubAllGlobals());

describe("wallet-refund-create-rejected-release", () => {
  const rejected = walletRefundCaptures.createRejected;
  const lists = walletRefundCaptures.listAfterRejection;

  it("releases the exact reservation once after a refused creation and a complete list without it", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.chargeDisputed)], [LIST, captured(lists.chargeDisputed)]);
    expect(await h.refund(identity)).toMatchObject({ status: "released", exception: null });
    expect(h.requests).toEqual([REFUNDS, LIST]);
    expect(h.calls).toEqual(["reserve", "release"]);
    expect(h.authority.release).toHaveBeenCalledWith({
      accountId,
      fundingId: identity.fundingId,
      refundId: identity.refundId,
      currencyCode: "usd",
      amount: "3.00",
      reservationId: `synthetic:${identity.refundId}`,
      evidence: "create-rejected",
      providerRequestId: rejected.chargeDisputed.requestId,
      rejectionCode: "charge_disputed",
      absenceEvidenceId: lists.chargeDisputed.requestId,
    });
    expect(await h.operation(identity.refundId)).toMatchObject({
      processorRefundReference: null,
      rejection: {
        httpStatus: 400,
        providerRequestId: rejected.chargeDisputed.requestId,
        type: "invalid_request_error",
        code: "charge_disputed",
        messageCode: null,
        declineCode: null,
        param: null,
      },
      absenceEvidenceId: lists.chargeDisputed.requestId,
    });
    // Asking again, a day-after reconcile and a restart change nothing and send nothing.
    await h.refund(identity);
    h.setClock(dayAfter);
    expect(await h.runtime.reconcile(context)).toMatchObject({ attentionCount: 0 });
    const restarted = harness(identity, { eventStore: h.store, authority: h.authority });
    await restarted.runtime.reconcile(context);
    expect(restarted.requests).toEqual([]);
    expect(h.calls).toEqual(["reserve", "release"]);
    const state = await h.runtime.stateFor(identity.fundingId);
    expect([state.status, state.refundedAmount]).toEqual(["captured", "0.00"]);
    // The whole amount can be asked for again under a new refund id.
    await expect(
      h.runtime.command(
        identity.fundingId,
        {
          type: "RequestRefund",
          identity: {
            accountId,
            fundingId: identity.fundingId,
            refundId: "wfr_again",
            amount: "10.00",
            currencyCode: "usd",
          },
          at,
        },
        context,
      ),
    ).resolves.toMatchObject({ state: { refunds: { wfr_again: { status: "intent" } } } });
  });

  it("releases on the replayed answer of the same request too", async () => {
    const identity = identityOf(rejected.chargeDisputedReplayed);
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.chargeDisputedReplayed)], [LIST, captured(lists.chargeDisputed)]);
    expect(await h.refund(identity)).toMatchObject({ status: "released" });
    expect(h.authority.release).toHaveBeenCalledOnce();
  });

  it("releases beside another refund of the payment only when that refund is this funding's own", async () => {
    const identity = identityOf(rejected.amountParameter);
    const other = { ...identity, refundId: "wfr_340f55b48b", amount: "3.00" };
    const known = harness(identity, { requestedAmount: "20.00" });
    await known.fund();
    known.stripe.push([REFUNDS, synthetic({ id: "re_6c3b0b620c", status: "succeeded" })]);
    expect(await known.refund(other)).toMatchObject({ status: "committed" });
    known.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    expect(await known.refund(identity)).toMatchObject({ status: "released" });
    expect(known.authority.release).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: "create-rejected",
        refundId: identity.refundId,
        rejectionCode: "invalid_request_error",
        absenceEvidenceId: lists.amountParameter.requestId,
      }),
    );
    expect(known.calls).toEqual(["reserve", "commit", "reserve", "release"]);

    // The same answers, but the listed refund is one this funding never made: nothing is released.
    const unknown = harness(identity, { requestedAmount: "20.00" });
    await unknown.fund();
    unknown.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    expect(await unknown.refund(identity)).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
    });
    unknown.setClock(dayAfter);
    unknown.stripe.push([LIST, captured(lists.amountParameter)]);
    const pass = await unknown.runtime.reconcile(context);
    expect(pass.attention).toEqual([
      {
        fundingId: identity.fundingId,
        refundId: identity.refundId,
        classification: "create-rejected-unknown-live-refund",
      },
    ]);
    expect(unknown.requests).toEqual([REFUNDS, LIST, LIST]);
    expect(unknown.calls).toEqual(["reserve"]);
  });

  it("lets an operator have a held refusal looked at again, and settles only on what the list then says", async () => {
    const identity = identityOf(rejected.amountParameter);
    const listed = lists.amountParameter.response.data[0].id;
    const h = harness(identity, { requestedAmount: "20.00" });
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    expect(await h.refund(identity)).toMatchObject({ exception: "create-rejected-unknown-live-refund" });
    const recheck = (reason: string, acknowledgedRefundReferences: readonly string[]) =>
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: identity.refundId, reason, acknowledgedRefundReferences },
        context,
      );

    // No reason, no look.
    await expect(recheck("  ", [listed])).rejects.toMatchObject({ code: "refund_acknowledgement_reason_required" });
    expect(h.requests).toEqual([REFUNDS, LIST]);
    // A reason alone settles nothing while the list holds a refund the operator did not name.
    h.stripe.push([LIST, captured(lists.amountParameter)]);
    expect(await recheck("Looked at the payment", ["re_another"])).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
    });
    // The list cannot be read: the refund stays held whatever the operator named.
    h.stripe.push([LIST, synthetic({ error: { type: "api_error" } }, 500)]);
    expect(await recheck("Looked at the payment", [listed])).toMatchObject({ status: "unknown" });
    expect(h.calls).toEqual(["reserve"]);

    // Named, with a reason, and the complete list holds nothing else: the reservation is released once.
    h.stripe.push([LIST, captured(lists.amountParameter)]);
    expect(await recheck(" Refund of another order made in the dashboard ", [listed])).toMatchObject({
      status: "released",
      exception: null,
      acknowledgement: {
        reason: "Refund of another order made in the dashboard",
        refundReferences: [listed],
        at: expect.any(String),
      },
    });
    expect(h.calls).toEqual(["reserve", "release"]);
    expect(h.authority.release).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: "create-rejected",
        refundId: identity.refundId,
        absenceEvidenceId: lists.amountParameter.requestId,
      }),
    );
    // The statement is on record with the refund, and a settled refund cannot be looked at this way again.
    expect(JSON.stringify(await h.recorded())).toContain("Refund of another order made in the dashboard");
    await expect(recheck("Again", [listed])).rejects.toMatchObject({ code: "refund_recheck_not_applicable" });
    await expect(
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: "wfr_missing", reason: "r", acknowledgedRefundReferences: [] },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_not_found" });
    expect(h.requests).toEqual([REFUNDS, LIST, LIST, LIST, LIST]);
    expect(h.authority.release).toHaveBeenCalledOnce();
  });

  it("follows the refund itself when a look by an operator finds it in the list", async () => {
    const identity = identityOf(rejected.amountParameter);
    const h = harness(identity, { requestedAmount: "20.00" });
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    await h.refund(identity);
    h.stripe.push([
      LIST,
      synthetic({
        data: [
          {
            id: "re_synthetic",
            status: "succeeded",
            payment_intent: identity.processorPaymentReference,
            amount: Number(identity.amount) * 100,
            currency: "usd",
            metadata: { payment_id: identity.fundingId, refund_id: identity.refundId, purpose: "wallet-funding" },
          },
        ],
        has_more: false,
      }),
    ]);
    expect(
      await h.runtime.recheckRejectedRefund(
        {
          fundingId: identity.fundingId,
          refundId: identity.refundId,
          reason: "Looked at the payment",
          acknowledgedRefundReferences: ["re_synthetic"],
        },
        context,
      ),
    ).toMatchObject({ status: "committed", processorRefundReference: "re_synthetic" });
    expect(h.calls).toEqual(["reserve", "commit"]);
  });

  it("records a released refund the list of a later refusal shows as paid", async () => {
    const first = identityOf(rejected.chargeDisputed);
    const second = { ...first, refundId: "wfr_synthetic_second", amount: "2.00" };
    const h = harness(first);
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.chargeDisputed)], [LIST, captured(lists.chargeDisputed)]);
    expect(await h.refund(first)).toMatchObject({ status: "released", processorRefundReference: null });
    const listedFirst = (status: string) => ({
      id: "re_synthetic_first",
      status,
      payment_intent: first.processorPaymentReference,
      amount: 300,
      currency: "usd",
      metadata: { payment_id: first.fundingId, refund_id: first.refundId, purpose: "wallet-funding" },
    });
    h.stripe.push(
      [REFUNDS, captured(rejected.chargeDisputed)],
      [LIST, synthetic({ data: [listedFirst("succeeded")], has_more: false }, 200, "req_syntheticlist")],
    );
    // The second refusal is settled by its own evidence; the first refund's contradiction is recorded.
    expect(await h.refund(second)).toMatchObject({ status: "released" });
    expect((await h.runtime.stateFor(first.fundingId)).refundAttention).toEqual([
      {
        reason: "refund_terminal_outcome_conflict",
        observation: {
          refundId: first.refundId,
          processorRefundReference: "re_synthetic_first",
          amount: "3.00",
          currencyCode: "usd",
          status: "succeeded",
          evidenceId: "req_syntheticlist",
          at: expect.any(String),
        },
      },
    ]);
    expect(await h.operation(first.refundId)).toMatchObject({ status: "released" });
    expect(h.calls).toEqual(["reserve", "release", "reserve", "release"]);

    // A listed refund of the first identity that failed contradicts nothing.
    const quiet = harness(first);
    await quiet.fund();
    quiet.stripe.push([REFUNDS, captured(rejected.chargeDisputed)], [LIST, captured(lists.chargeDisputed)]);
    await quiet.refund(first);
    quiet.stripe.push(
      [REFUNDS, captured(rejected.chargeDisputed)],
      [LIST, synthetic({ data: [listedFirst("failed")], has_more: false })],
    );
    expect(await quiet.refund(second)).toMatchObject({ status: "released" });
    expect((await quiet.runtime.stateFor(first.fundingId)).refundAttention).toEqual([]);
  });

  it("records a refund reported as paid for a creation that was refused and released", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.chargeDisputed)], [LIST, captured(lists.chargeDisputed)]);
    expect(await h.refund(identity)).toMatchObject({ status: "released", processorRefundReference: null });
    const paid = walletRefundCaptures.failedAfterSuccess.events.find(({ type }) => type === "refund.updated")!;
    const report = (id: string, status: string) => ({
      id,
      type: "refund.updated",
      created: paid.created,
      data: {
        object: {
          ...paid.object,
          id: "re_synthetic_late",
          status,
          charge: "ch_synthetic",
          payment_intent: identity.processorPaymentReference,
          metadata: { payment_id: identity.fundingId, refund_id: identity.refundId, purpose: "wallet-funding" },
        },
      },
    });
    const charge: Capture = {
      httpStatus: 200,
      requestId: "req_synthetic",
      idempotentReplayed: false,
      response: {
        id: "ch_synthetic",
        payment_intent: identity.processorPaymentReference,
        amount_refunded: 300,
        metadata: { payment_id: identity.fundingId },
      },
    };
    // A failed report for it contradicts nothing; a paid one does, and is recorded once.
    await h.webhook(report("evt_synthetic_failed", "failed"), charge);
    expect((await h.runtime.stateFor(identity.fundingId)).refundAttention).toEqual([]);
    await h.webhook(report("evt_synthetic_paid", "succeeded"), charge);
    await h.webhook(report("evt_synthetic_paid_again", "succeeded"), charge);
    expect((await h.runtime.stateFor(identity.fundingId)).refundAttention).toEqual([
      {
        reason: "refund_terminal_outcome_conflict",
        observation: expect.objectContaining({
          refundId: identity.refundId,
          processorRefundReference: "re_synthetic_late",
          amount: "3.00",
          status: "succeeded",
          evidenceId: "evt_synthetic_paid",
        }),
      },
    ]);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released", processorRefundReference: null });
    expect(h.calls).toEqual(["reserve", "release"]);
  });

  it("follows the refund the list does hold instead of releasing", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    const h = harness(identity);
    await h.fund();
    h.stripe.push(
      [REFUNDS, captured(rejected.chargeDisputed)],
      [
        LIST,
        synthetic({
          data: [
            {
              id: "re_synthetic",
              status: "succeeded",
              payment_intent: identity.processorPaymentReference,
              amount: 300,
              currency: "usd",
              metadata: { payment_id: identity.fundingId, refund_id: identity.refundId, purpose: "wallet-funding" },
            },
          ],
          has_more: false,
        }),
      ],
    );
    expect(await h.refund(identity)).toMatchObject({ status: "committed", processorRefundReference: "re_synthetic" });
    expect(h.calls).toEqual(["reserve", "commit"]);
  });

  it("holds while the list is not conclusive, reruns only the list, and then releases once", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.chargeDisputed)], [LIST, captured(lists.paymentMissing)]);
    expect(await h.refund(identity)).toMatchObject({
      status: "unknown",
      exception: "create-rejected-proof-indeterminate",
    });
    h.stripe.push([LIST, synthetic({ data: [], has_more: true })]);
    expect(await h.runtime.reconcile(context)).toMatchObject({
      attention: [{ refundId: identity.refundId, classification: "create-rejected-proof-indeterminate" }],
    });
    expect(h.calls).toEqual(["reserve"]);
    h.stripe.push([LIST, captured(lists.chargeDisputed)]);
    expect(await h.runtime.reconcile(context)).toMatchObject({ attentionCount: 0 });
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released" });
    await h.runtime.reconcile(context);
    expect(h.requests).toEqual([REFUNDS, LIST, LIST, LIST]);
    expect(h.calls).toEqual(["reserve", "release"]);
  });

  it("recovers at each crash point without sending the refund again or releasing twice", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    // The answer arrived but could not be recorded: without it on record a complete list frees nothing.
    const memory = createInMemoryEventStore().eventStore;
    let failRejection = true;
    const lossy: EventStore = {
      ...memory,
      appendToStream: async (input) => {
        if (failRejection && input.events.some((event) => JSON.stringify(event.payload).includes('"rejection":{'))) {
          throw new Error("synthetic persistence failure");
        }
        return memory.appendToStream(input);
      },
    };
    const lost = harness(identity, { eventStore: lossy });
    await lost.fund();
    lost.stripe.push([REFUNDS, captured(rejected.chargeDisputed)]);
    await expect(lost.refund(identity)).rejects.toThrow("synthetic persistence failure");
    expect(await lost.operation(identity.refundId)).toMatchObject({ status: "submitting" });
    failRejection = false;
    lost.stripe.push([LIST, captured(lists.chargeDisputed)]);
    expect(await lost.runtime.reconcile(context)).toMatchObject({
      attention: [
        { refundId: identity.refundId, classification: "refund-provider-outcome-unknown" },
        { refundId: identity.refundId, classification: "provider-outcome-unknown" },
      ],
    });
    expect(lost.calls).toEqual(["reserve"]);

    // Recorded, then stopped before the list: the next pass reads the list and releases.
    const h = harness(identity);
    await h.fund();
    h.stripe.push(
      [REFUNDS, captured(rejected.chargeDisputed)],
      [
        LIST,
        () => {
          throw new TypeError("fetch failed");
        },
      ],
    );
    expect(await h.refund(identity)).toMatchObject({
      status: "unknown",
      exception: "create-rejected-proof-indeterminate",
    });
    // Proven absent, then the authority is down: the proof stands and only the release is retried.
    vi.mocked(h.authority.release).mockRejectedValueOnce(new Error("synthetic outage"));
    h.stripe.push([LIST, captured(lists.chargeDisputed)]);
    await h.runtime.reconcile(context);
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "failure-awaiting-release",
      exception: "authority-unavailable",
    });
    // A restart asks the authority again and sends nothing to the processor.
    const restarted = harness(identity, { eventStore: h.store, authority: h.authority });
    await restarted.runtime.reconcile(context);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released", exception: null });
    expect(h.requests.filter((request) => request === REFUNDS)).toHaveLength(1);
    expect(restarted.requests).toEqual([]);
    expect(vi.mocked(h.authority.release).mock.calls).toHaveLength(2);
    expect(h.authority.commit).not.toHaveBeenCalled();
    expect(h.authority.credit).not.toHaveBeenCalled();
  });

  it("records only closed fields of the answer, never its message", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    const h = harness(identity);
    await h.fund();
    const error = (rejected.chargeDisputed.response as { error: object }).error;
    h.stripe.push(
      [REFUNDS, captured(rejected.chargeDisputed, { error: { ...error, message: "Synthetic secret sk_live_text" } })],
      [LIST, captured(lists.chargeDisputed)],
    );
    await h.refund(identity);
    expect(JSON.stringify(await h.recorded())).not.toContain("Synthetic secret");
    expect(JSON.stringify(vi.mocked(h.authority.release).mock.calls)).not.toContain("Synthetic secret");
  });
});

describe("wallet-refund-failed-after-commit-credit", () => {
  const capture = walletRefundCaptures.failedAfterSuccess;
  const identity = identityOf(capture.create);
  const event = (type: string, nth = 0) => {
    const found = capture.events.filter((candidate) => candidate.type === type)[nth]!;
    return { id: found.id, type: found.type, created: found.created, data: { object: found.object } };
  };
  const failed = () => event("refund.failed");
  // Reading the refund itself: the processor's own answer for it, as it stands at that moment.
  const READ = "GET /v1/refunds/re_d9b3faa319";
  const readsFailed = (): [string, Answer] => [READ, synthetic(failed().data.object)];
  const readsPaid = (): [string, Answer] => [READ, synthetic(event("refund.updated").data.object)];
  const conflicts = async (h: ReturnType<typeof harness>) =>
    (await h.runtime.stateFor(identity.fundingId)).refundAttention.filter(
      (entry) => entry.reason === "refund_terminal_outcome_conflict",
    );
  const creditInput = {
    accountId,
    fundingId: identity.fundingId,
    refundId: identity.refundId,
    currencyCode: "usd",
    amount: "3.00",
    reservationId: `synthetic:${identity.refundId}`,
    processorPaymentReference: identity.processorPaymentReference,
    processorRefundReference: "re_d9b3faa319",
    failureReason: "expired_or_canceled_card",
    failureBalanceTransactionReference: "txn_23dc7af22e",
    factId: `payments.wallet-funding-refund-failed:${identity.fundingId}:${identity.refundId}`,
  };
  const failureFacts = async (h: ReturnType<typeof harness>) =>
    (await h.recorded()).filter((entry) => entry.type === "payments.wallet-funding-refund-failed");

  it("credits a committed refund once when the processor then reports it failed", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    expect(await h.refund(identity)).toMatchObject({ status: "committed" });
    expect((await h.runtime.stateFor(identity.fundingId)).refundedAmount).toBe("3.00");
    await h.webhook(event("refund.created"), capture.chargeAfterSuccess);
    await h.webhook(event("refund.updated"), capture.chargeAfterSuccess);
    expect(h.calls).toEqual(["reserve", "commit"]);

    expect(await h.webhook(failed(), capture.chargeAfterFailure)).toBe(true);
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "credited",
      exception: null,
      processorStatus: "failed",
      failure: { reason: "expired_or_canceled_card", balanceTransactionReference: "txn_23dc7af22e" },
    });
    expect(h.calls).toEqual(["reserve", "commit", "commit", "credit"]);
    expect(h.authority.credit).toHaveBeenCalledWith(creditInput);
    const state = await h.runtime.stateFor(identity.fundingId);
    expect([state.status, state.refundedAmount]).toEqual(["captured", "0.00"]);
    expect(await failureFacts(h)).toEqual([
      {
        type: "payments.wallet-funding-refund-failed",
        data: expect.objectContaining({
          fundingId: identity.fundingId,
          accountId,
          refundId: identity.refundId,
          refundAmount: "3.00",
          reservationId: `synthetic:${identity.refundId}`,
          processorRefundReference: "re_d9b3faa319",
          failureReason: "expired_or_canceled_card",
          failureBalanceTransactionReference: "txn_23dc7af22e",
          factId: creditInput.factId,
        }),
      },
    ]);

    // Redelivery and a second report of the failure change nothing. A success report that arrives
    // late has the refund read again; the processor still says failed, so nothing is recorded.
    await h.webhook(failed(), capture.chargeAfterFailure);
    await h.webhook({ ...failed(), id: "evt_synthetic_second_report" }, capture.chargeAfterFailure);
    await h.webhook(event("refund.updated"), capture.chargeAfterSuccess, readsFailed());
    await h.webhook(event("refund.created"), capture.chargeAfterSuccess, readsFailed());
    expect(h.stripe).toEqual([]);
    expect((await h.operation(identity.refundId)).unverifiedSuccess ?? null).toBeNull();
    h.setClock(dayAfter);
    expect(await h.runtime.reconcile(context)).toMatchObject({ attentionCount: 0 });
    expect(h.calls).toEqual(["reserve", "commit", "commit", "credit"]);
    expect(await failureFacts(h)).toHaveLength(1);
    expect((await h.runtime.stateFor(identity.fundingId)).refundAttention).toEqual([]);
    expect(h.authority.release).not.toHaveBeenCalled();
    // The credited amount no longer counts against what the funding can refund.
    await expect(
      h.runtime.command(
        identity.fundingId,
        {
          type: "RequestRefund",
          identity: {
            accountId,
            fundingId: identity.fundingId,
            refundId: "wfr_again",
            amount: "10.00",
            currencyCode: "usd",
          },
          at,
        },
        context,
      ),
    ).resolves.toMatchObject({ state: { refunds: { wfr_again: { status: "intent" } } } });
  });

  it("commits first when the failure arrives before the success was committed", async () => {
    const h = harness(identity);
    await h.fund();
    vi.mocked(h.authority.commit).mockRejectedValueOnce(new Error("synthetic outage"));
    h.stripe.push([REFUNDS, captured(capture.create)]);
    expect(await h.refund(identity)).toMatchObject({ status: "success-awaiting-commit" });
    await h.webhook(failed(), capture.chargeAfterFailure);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "credited" });
    expect(h.calls).toEqual(["reserve", "commit", "credit"]);
    expect(await failureFacts(h)).toHaveLength(1);
    expect(h.authority.release).not.toHaveBeenCalled();
  });

  it("keeps the failure on record while the authority is down and credits once after a restart", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    // The credit is applied, but its answer never arrives.
    let answerLost = true;
    vi.mocked(h.authority.credit).mockImplementation(async () => {
      h.calls.push("credit");
      if (answerLost) throw new Error("synthetic lost answer");
      return { outcome: "credited" };
    });
    await h.webhook(failed(), capture.chargeAfterFailure);
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "failure-awaiting-credit",
      exception: "authority-unavailable",
    });
    expect((await h.runtime.stateFor(identity.fundingId)).refundedAmount).toBe("0.00");
    // A late success report asks the authority again and cannot undo the recorded failure.
    await h.webhook(event("refund.updated"), capture.chargeAfterSuccess, readsFailed());
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "failure-awaiting-credit" });
    answerLost = false;
    const restarted = harness(identity, { eventStore: h.store, authority: h.authority });
    expect(await restarted.runtime.reconcile(context)).toMatchObject({ attentionCount: 0 });
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "credited", exception: null });
    expect(h.calls).toEqual(["reserve", "commit", "commit", "credit", "commit", "credit", "commit", "credit"]);
    expect(vi.mocked(h.authority.credit).mock.calls.map(([input]) => input)).toEqual([
      creditInput,
      creditInput,
      creditInput,
    ]);
    expect(await failureFacts(h)).toHaveLength(1);
    expect(restarted.requests).toEqual([]);
    expect(h.authority.release).not.toHaveBeenCalled();
  });

  it("releases, and never credits, when the failure is the first thing known of the refund", async () => {
    const h = harness(identity);
    await h.fund();
    // The creation's answer is lost; the failure report arrives first and the success reports after it.
    h.stripe.push([
      REFUNDS,
      () => {
        throw new ProviderTimeoutError(30_000);
      },
    ]);
    expect(await h.refund(identity)).toMatchObject({ status: "unknown", exception: "provider-outcome-unknown" });
    await h.webhook(failed(), capture.chargeAfterFailure);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released" });
    // The older success reports are only late: the refund is read and the processor still says failed.
    await h.webhook(event("refund.updated"), capture.chargeAfterSuccess, readsFailed());
    await h.webhook(event("refund.created"), capture.chargeAfterSuccess, readsFailed());
    expect(h.requests.filter((request) => request === READ)).toHaveLength(2);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released" });
    expect((await h.operation(identity.refundId)).unverifiedSuccess ?? null).toBeNull();
    expect(h.calls).toEqual(["reserve", "release"]);
    expect(await failureFacts(h)).toEqual([]);
    const state = await h.runtime.stateFor(identity.fundingId);
    expect([state.refundedAmount, state.refundAttention]).toEqual(["0.00", []]);
  });

  it("records a success the processor confirms after a release, once, and changes no outcome", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([
      REFUNDS,
      () => {
        throw new ProviderTimeoutError(30_000);
      },
    ]);
    await h.refund(identity);
    await h.webhook(failed(), capture.chargeAfterFailure);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released" });

    // A success arrives after the release, and the processor itself now says the refund was paid.
    await h.webhook(
      { ...event("refund.updated"), id: "evt_synthetic_late_success" },
      capture.chargeAfterSuccess,
      readsPaid(),
    );
    expect(await conflicts(h)).toEqual([
      {
        reason: "refund_terminal_outcome_conflict",
        observation: expect.objectContaining({
          refundId: identity.refundId,
          processorRefundReference: "re_d9b3faa319",
          amount: "3.00",
          status: "succeeded",
          evidenceId: "lookup:re_d9b3faa319:succeeded",
        }),
      },
    ]);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "released", processorStatus: "failed" });
    expect((await h.operation(identity.refundId)).unverifiedSuccess ?? null).toBeNull();

    // The same report again, another one, and a restart add nothing and move no money.
    await h.webhook(
      { ...event("refund.updated"), id: "evt_synthetic_late_success" },
      capture.chargeAfterSuccess,
      readsPaid(),
    );
    await h.webhook(event("refund.created"), capture.chargeAfterSuccess, readsPaid());
    const restarted = harness(identity, { eventStore: h.store, authority: h.authority });
    await restarted.runtime.reconcile(context);
    expect(restarted.requests).toEqual([]);
    expect(await conflicts(h)).toHaveLength(1);
    expect(h.calls).toEqual(["reserve", "release"]);
    expect(await failureFacts(h)).toEqual([]);
  });

  it("records a success the processor confirms after a credit", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    await h.webhook(failed(), capture.chargeAfterFailure);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "credited" });
    expect(await conflicts(h)).toEqual([]);

    await h.webhook(
      { ...event("refund.updated"), id: "evt_synthetic_late_success" },
      capture.chargeAfterSuccess,
      readsPaid(),
    );
    expect(await conflicts(h)).toEqual([
      expect.objectContaining({
        observation: expect.objectContaining({ refundId: identity.refundId, status: "succeeded" }),
      }),
    ]);
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "credited", processorStatus: "failed" });
    expect(h.calls).toEqual(["reserve", "commit", "commit", "credit"]);
    expect(await failureFacts(h)).toHaveLength(1);
  });

  it("keeps an unread success open until the processor answers, and shows it meanwhile", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    await h.webhook(failed(), capture.chargeAfterFailure);

    // The read fails, then answers with a status that settles nothing: the question stays open.
    await h.webhook({ ...event("refund.updated"), id: "evt_synthetic_late_success" }, capture.chargeAfterSuccess, [
      READ,
      synthetic({ error: { type: "api_error" } }, 500),
    ]);
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "credited",
      unverifiedSuccess: { evidenceId: expect.any(String) },
    });
    expect(await conflicts(h)).toEqual([]);
    h.setClock(dayAfter);
    h.stripe.push([READ, synthetic({ ...event("refund.updated").data.object, status: "pending" })]);
    expect(await h.runtime.reconcile(context)).toMatchObject({
      attentionCount: 1,
      attention: [{ refundId: identity.refundId, classification: "refund-success-after-failure-unverified" }],
    });

    // The next pass reads it: paid, so the contradiction is recorded and the question is closed.
    h.stripe.push(readsPaid());
    await h.runtime.reconcile(context);
    expect(await conflicts(h)).toHaveLength(1);
    expect((await h.operation(identity.refundId)).unverifiedSuccess ?? null).toBeNull();
    await h.runtime.reconcile(context);
    expect(h.requests.filter((request) => request === READ)).toHaveLength(3);
    expect(h.calls).toEqual(["reserve", "commit", "commit", "credit"]);
  });

  it("does not take another refund's answer for the one that was asked about", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    await h.webhook(failed(), capture.chargeAfterFailure);
    const paid = event("refund.updated").data.object as Record<string, unknown>;
    await h.webhook({ ...event("refund.updated"), id: "evt_synthetic_late_success" }, capture.chargeAfterSuccess, [
      READ,
      synthetic({ ...paid, metadata: { ...(paid.metadata as object), refund_id: "wfr_other" } }),
    ]);
    expect(await conflicts(h)).toEqual([]);
    expect(await h.operation(identity.refundId)).toMatchObject({ unverifiedSuccess: { at: expect.any(String) } });
  });

  it("treats a refund cancelled after it was paid the same way", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    const cancelled = failed();
    await h.webhook(
      { ...cancelled, data: { object: { ...cancelled.data.object, status: "canceled", failure_reason: undefined } } },
      capture.chargeAfterFailure,
    );
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "credited",
      processorStatus: "cancelled",
      failure: { reason: null, balanceTransactionReference: "txn_23dc7af22e" },
    });
    expect(h.authority.credit).toHaveBeenCalledOnce();
  });

  it("does not take a failure report for another refund reference", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    const other = failed();
    await h.webhook(
      { ...other, data: { object: { ...other.data.object, id: "re_other" } } },
      capture.chargeAfterFailure,
    );
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "committed" });
    expect((await h.runtime.stateFor(identity.fundingId)).refundAttention).toEqual([
      expect.objectContaining({ reason: "refund_provider_reference_conflict" }),
    ]);
    expect(h.authority.credit).not.toHaveBeenCalled();
  });
});

describe("wallet-refund-unknown-retained", () => {
  const rejected = walletRefundCaptures.createRejected;
  const lists = walletRefundCaptures.listAfterRejection;
  const identity = identityOf(rejected.chargeDisputed);
  const error = (type: string, code?: string) => ({ error: { type, ...(code ? { code } : {}) } });
  const emptyList = captured(lists.chargeDisputed);

  it.each([
    ["the captured idempotency error", captured(rejected.idempotencyError)],
    ["the captured missing payment", captured(rejected.paymentMissing)],
    ["an access error (401)", synthetic(error("invalid_request_error"), 401)],
    ["a permission error (403)", synthetic(error("invalid_request_error"), 403)],
    ["a conflict (409)", synthetic(error("idempotency_error"), 409)],
    ["a rate limit (429)", synthetic(error("rate_limit_error"), 429)],
    ["a server error (500)", synthetic(error("api_error"), 500)],
    ["an answer that is not JSON (502)", synthetic("<html>", 502)],
    ["a key still in use (400)", synthetic(error("invalid_request_error", "idempotency_key_in_use"), 400)],
    ["a lock timeout (400)", synthetic(error("invalid_request_error", "lock_timeout"), 400)],
    ["a 400 of another error type", synthetic(error("api_error", "charge_disputed"), 400)],
    ["a 400 without an error type", synthetic({ error: { code: "charge_disputed" } }, 400)],
    ["a 400 without an error body", synthetic({}, 400)],
    ["a 400 whose request id is missing", synthetic(error("invalid_request_error", "charge_disputed"), 400, null)],
    [
      "no answer",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
    [
      "a timeout",
      () => {
        throw new ProviderTimeoutError(30_000);
      },
    ],
  ] as [string, Answer][])("keeps the reservation after %s, through a day-after reconcile", async (_name, answer) => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, answer]);
    const after = await h.refund(identity);
    expect(after).toMatchObject({ status: "unknown", exception: "provider-outcome-unknown" });
    expect(after.rejection ?? null).toBeNull();
    expect(h.requests).toEqual([REFUNDS]);
    // Even a complete list that does not hold the refund frees nothing: the creation was not refused.
    h.setClock(dayAfter);
    h.stripe.push([LIST, emptyList]);
    const pass = await h.runtime.reconcile(context);
    expect(pass.attention).toEqual([
      { fundingId: identity.fundingId, refundId: identity.refundId, classification: "refund-provider-outcome-unknown" },
      { fundingId: identity.fundingId, refundId: identity.refundId, classification: "provider-outcome-unknown" },
    ]);
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "unknown",
      exception: "provider-outcome-unknown",
    });
    expect(h.requests).toEqual([REFUNDS, LIST]);
    expect(h.calls).toEqual(["reserve"]);
    expect(h.reservations.size).toBe(1);
  });

  it("does not record that a refund was not made without a recorded refusal", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([
      REFUNDS,
      () => {
        throw new ProviderTimeoutError(30_000);
      },
    ]);
    await h.refund(identity);
    const absent = {
      type: "RecordRefundNonExecution" as const,
      refundId: identity.refundId,
      absenceEvidenceId: "req_synthetic_list",
      listedRefunds: [],
      at,
    };
    // Neither a complete list nor an operator's statement stands in for the processor's refusal.
    await expect(h.runtime.command(identity.fundingId, absent, context)).rejects.toMatchObject({
      code: "refund_rejection_required",
    });
    await expect(
      h.runtime.command(
        identity.fundingId,
        { ...absent, acknowledgement: { reason: "Looked at the payment", refundReferences: [] } },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_rejection_required" });
    await expect(
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: identity.refundId, reason: "r", acknowledgedRefundReferences: [] },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_recheck_not_applicable" });
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "unknown",
      exception: "provider-outcome-unknown",
    });
    expect(h.calls).toEqual(["reserve"]);
    expect(h.requests).toEqual([REFUNDS]);
  });

  it.each([
    ["the captured missing payment", captured(lists.paymentMissing)],
    ["a server error", synthetic(error("api_error"), 500)],
    ["a rate limit", synthetic(error("rate_limit_error"), 429)],
    ["an empty first page that is not the last", synthetic({ data: [], has_more: true })],
    ["a list without its rows", synthetic({ has_more: false })],
    ["a complete list whose answer has no request id", synthetic({ data: [], has_more: false }, 200, null)],
    [
      "no answer",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ] as [string, Answer][])(
    "keeps the reservation of a refused creation while the list is %s",
    async (_name, answer) => {
      const h = harness(identity);
      await h.fund();
      h.stripe.push([REFUNDS, captured(rejected.chargeDisputed)], [LIST, answer]);
      expect(await h.refund(identity)).toMatchObject({
        status: "unknown",
        exception: "create-rejected-proof-indeterminate",
      });
      h.setClock(dayAfter);
      h.stripe.push([LIST, answer]);
      expect(await h.runtime.reconcile(context)).toMatchObject({
        attention: [{ refundId: identity.refundId, classification: "create-rejected-proof-indeterminate" }],
      });
      expect(h.requests).toEqual([REFUNDS, LIST, LIST]);
      expect(h.calls).toEqual(["reserve"]);
    },
  );
});

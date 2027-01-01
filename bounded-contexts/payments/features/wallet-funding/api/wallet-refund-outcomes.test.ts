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
import type {
  PrepaidOutsideRefundAnswer,
  PrepaidRefundAuthority,
  PrepaidRefundReservation,
} from "./prepaid-refund-authority";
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
    settleOutside: vi.fn<PrepaidRefundAuthority["settleOutside"]>(async ({ outsideRefunds }) => {
      calls.push("settle-outside");
      return { outcome: "settled", refunds: outsideRefunds };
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
    walletFundingEligibilityResolver: {
      resolve: async () => ({
        goodStanding: true,
        accountCreatedAt: "2020-01-01T00:00:00.000Z",
        paymentsTerms: "not-active",
      }),
    },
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
/**
 * A Settlement that can be made unable to act, as it is while it is unreachable or while the
 * Prepaid Balance setting is off: it then throws on commit, release and credit. `calls` holds only
 * what it carried out.
 */
function switchableAuthority() {
  const calls: string[] = [];
  let on = true;
  const act = (name: string) => {
    if (!on) throw new Error("synthetic: Prepaid Balance is off");
    calls.push(name);
  };
  const authority: PrepaidRefundAuthority = {
    reserve: vi.fn<PrepaidRefundAuthority["reserve"]>(async (input) => {
      calls.push("reserve");
      return { outcome: "reserved", reservation: { ...input, reservationId: `synthetic:${input.refundId}` } };
    }),
    commit: vi.fn<PrepaidRefundAuthority["commit"]>(async () => {
      act("commit");
      return { outcome: "committed" };
    }),
    release: vi.fn<PrepaidRefundAuthority["release"]>(async (input) => {
      act(`release:${input.refundId}`);
      return { outcome: "released" };
    }),
    credit: vi.fn<PrepaidRefundAuthority["credit"]>(async () => {
      act("credit");
      return { outcome: "credited" };
    }),
    settleOutside: vi.fn<PrepaidRefundAuthority["settleOutside"]>(async ({ outsideRefunds }) => {
      act("settle-outside");
      return { outcome: "settled", refunds: outsideRefunds };
    }),
  };
  return {
    authority,
    calls,
    set: (value: boolean) => {
      on = value;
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

  it("keeps a refused creation held beside a refund this funding did not make, however often an operator looks", async () => {
    const identity = identityOf(rejected.amountParameter);
    const listed = lists.amountParameter.response.data[0];
    const foreign = { processorRefundReference: listed.id, amount: "3.00", currencyCode: "usd", status: "succeeded" };
    const h = harness(identity, { requestedAmount: "20.00" });
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    // What the list showed is kept with the refund: the other refund's id, amount, currency and status.
    expect(await h.refund(identity)).toMatchObject({
      exception: "create-rejected-unknown-live-refund",
      otherRefunds: {
        foreignRefunds: [foreign],
        liveRefundTotal: "3.00",
        evidenceId: lists.amountParameter.requestId,
      },
    });
    const shownAt = (await h.operation(identity.refundId)).otherRefunds!.at;
    const recheck = (reason: string, by = "usr_operator") =>
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: identity.refundId, reason, by },
        context,
      );

    // No reason, no look.
    await expect(recheck("  ")).rejects.toMatchObject({ code: "refund_recheck_reason_required" });
    await expect(recheck("A reason", " ")).rejects.toMatchObject({ code: "refund_recheck_reason_required" });
    expect(h.requests).toEqual([REFUNDS, LIST]);
    // The list still holds the other refund: nothing is released, whatever the operator says of it.
    // Its money went to the card and was never taken off the balance. The look itself is on record.
    h.setClock(dayAfter);
    h.stripe.push([LIST, captured(lists.amountParameter)]);
    expect(await recheck(" Refund of another order made in the dashboard ")).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
      otherRefunds: { foreignRefunds: [foreign], liveRefundTotal: "3.00", at: shownAt },
      recheck: { by: "usr_operator", reason: "Refund of another order made in the dashboard", at: dayAfter },
    });
    // The list cannot be read: the refund stays held, and that look is on record too.
    h.stripe.push([LIST, synthetic({ error: { type: "api_error" } }, 500)]);
    expect(await recheck("Second look", "usr_second")).toMatchObject({
      status: "unknown",
      otherRefunds: { foreignRefunds: [foreign], at: shownAt },
      recheck: { by: "usr_second", reason: "Second look" },
    });
    // A pass that reads the same list again writes nothing and leaves what was shown as it was.
    h.stripe.push([LIST, captured(lists.amountParameter)]);
    await h.runtime.reconcile(context);
    const length = (await h.recorded()).length;
    h.stripe.push([LIST, captured(lists.amountParameter)]);
    await h.runtime.reconcile(context);
    expect((await h.recorded()).length).toBe(length);
    expect(await h.operation(identity.refundId)).toMatchObject({
      exception: "create-rejected-unknown-live-refund",
      otherRefunds: { at: shownAt },
    });
    expect(h.calls).toEqual(["reserve"]);
    expect(h.authority.release).not.toHaveBeenCalled();
    expect(JSON.stringify(await h.recorded())).toContain("Refund of another order made in the dashboard");
    await expect(
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: "wfr_missing", reason: "r", by: "usr_operator" },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_not_found" });
  });

  it("writes what the list showed once when stored events are read back with their members in another order", async () => {
    // Postgres gives a stored event's members back shortest name first, not in the order written.
    const stored = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(stored)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))
                .map(([name, member]) => [name, stored(member)]),
            )
          : value;
    const memory = createInMemoryEventStore().eventStore;
    const eventStore: EventStore = {
      ...memory,
      readStream: async (input) =>
        (await memory.readStream(input)).map((event) => ({ ...event, payload: stored(event.payload) as never })),
    };
    const identity = identityOf(rejected.amountParameter);
    const h = harness(identity, { requestedAmount: "20.00", eventStore });
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    await h.refund(identity);
    const shown = (await h.operation(identity.refundId)).otherRefunds!;
    const length = (await h.recorded()).length;
    h.setClock(dayAfter);
    h.stripe.push([LIST, captured(lists.amountParameter)]);
    await h.runtime.reconcile(context);
    expect((await h.recorded()).length).toBe(length);
    expect((await h.operation(identity.refundId)).otherRefunds).toEqual(shown);
  });

  it("keeps the money reserved when the whole payment was refunded by a refund this funding did not make", async () => {
    // The processor's own answers: the payment already has a 10.00 refund, and this 3.00 one is refused.
    const identity = identityOf(rejected.chargeAlreadyRefunded);
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.chargeAlreadyRefunded)], [LIST, captured(lists.chargeAlreadyRefunded)]);
    const whole = {
      processorRefundReference: lists.chargeAlreadyRefunded.response.data[0].id,
      amount: "10.00",
      currencyCode: "usd",
      status: "succeeded",
    };
    expect(await h.refund(identity)).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
      rejection: { code: "charge_already_refunded" },
      otherRefunds: { foreignRefunds: [whole], liveRefundTotal: "10.00" },
    });
    // An operator looks, twice, and a day of passes goes by: the 3.00 stays reserved.
    for (const reason of ["The other refund was made in the dashboard", "Looked again"]) {
      h.stripe.push([LIST, captured(lists.chargeAlreadyRefunded)]);
      expect(
        await h.runtime.recheckRejectedRefund(
          { fundingId: identity.fundingId, refundId: identity.refundId, reason, by: "usr_operator" },
          context,
        ),
      ).toMatchObject({ status: "unknown", exception: "create-rejected-unknown-live-refund" });
    }
    h.setClock(dayAfter);
    h.stripe.push([LIST, captured(lists.chargeAlreadyRefunded)]);
    await h.runtime.reconcile(context);
    expect(h.calls).toEqual(["reserve"]);
    expect(h.authority.release).not.toHaveBeenCalled();
    expect(h.reservations.size).toBe(1);
    // The reserved amount still counts against the funding: the whole of it cannot be asked for again.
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
    ).rejects.toMatchObject({ code: "funding_refund_exceeds_requested" });
  });

  it("releases a held refusal once the other refund is no longer live, and answers a repeated look with where it stands", async () => {
    const identity = identityOf(rejected.amountParameter);
    const listed = lists.amountParameter.response.data[0];
    const h = harness(identity, { requestedAmount: "20.00" });
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected.amountParameter)], [LIST, captured(lists.amountParameter)]);
    await h.refund(identity);
    const recheck = (reason: string) =>
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: identity.refundId, reason, by: "usr_operator" },
        context,
      );
    // The processor now lists the other refund as failed: its money did not go to the card.
    h.stripe.push([
      LIST,
      captured(lists.amountParameter, { ...lists.amountParameter.response, data: [{ ...listed, status: "failed" }] }),
    ]);
    expect(await recheck("The other refund failed")).toMatchObject({
      status: "released",
      exception: null,
      otherRefunds: null,
      recheck: { by: "usr_operator", reason: "The other refund failed" },
    });
    expect(h.calls).toEqual(["reserve", "release"]);
    expect(h.authority.release).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: "create-rejected",
        refundId: identity.refundId,
        absenceEvidenceId: lists.amountParameter.requestId,
      }),
    );
    // Asked again after a lost answer: no request to the processor, no second release, the same answer.
    expect(await recheck("Asked again")).toMatchObject({ status: "released", recheck: { reason: "Asked again" } });
    expect(h.requests).toEqual([REFUNDS, LIST, LIST]);
    expect(h.authority.release).toHaveBeenCalledOnce();
  });

  it("does not look again at a refund whose creation was not refused", async () => {
    const identity = identityOf(rejected.chargeDisputed);
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, synthetic({ id: "re_synthetic", status: "succeeded" })]);
    expect(await h.refund(identity)).toMatchObject({ status: "committed" });
    await expect(
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: identity.refundId, reason: "r", by: "usr_operator" },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_recheck_not_applicable" });
    expect(h.requests).toEqual([REFUNDS]);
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
          by: "usr_operator",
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

    // The same report again, another one, and a restart add nothing and move no money. With the
    // contradiction on record they open no new question: nothing is written and the refund is not read again.
    const length = (await h.recorded()).length;
    await h.webhook({ ...event("refund.updated"), id: "evt_synthetic_late_success" }, capture.chargeAfterSuccess);
    await h.webhook(event("refund.created"), capture.chargeAfterSuccess);
    await h.webhook({ ...event("refund.updated"), id: "evt_synthetic_later_success" }, capture.chargeAfterSuccess);
    const restarted = harness(identity, { eventStore: h.store, authority: h.authority });
    await restarted.runtime.reconcile(context);
    expect(restarted.requests).toEqual([]);
    expect((await h.recorded()).length).toBe(length);
    expect(h.requests.filter((request) => request === READ)).toHaveLength(1);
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

  describe("a failure that Settlement could not take when it was recorded", () => {
    const lateSuccess = () => ({ ...event("refund.updated"), id: "evt_synthetic_late_success" });
    const unread = (): [string, Answer] => [READ, synthetic({ error: { type: "api_error" } }, 500)];
    const timeout: [string, Answer] = [
      REFUNDS,
      () => {
        throw new ProviderTimeoutError(30_000);
      },
    ];
    // How the refund came to its recorded failure, with Settlement unable to act from the failure on.
    const paths = {
      "a refund paid on creation and then failed": {
        waiting: "failure-awaiting-credit",
        before: ["reserve", "commit"],
        settled: ["reserve", "commit", "commit", "credit"],
        status: "credited",
        async reach(h: ReturnType<typeof harness>) {
          h.stripe.push([REFUNDS, captured(capture.create)]);
          expect(await h.refund(identity)).toMatchObject({ status: "committed" });
        },
      },
      "a refund reported paid after its creation answer was lost and then failed": {
        waiting: "failure-awaiting-credit",
        before: ["reserve", "commit"],
        settled: ["reserve", "commit", "commit", "credit"],
        status: "credited",
        async reach(h: ReturnType<typeof harness>) {
          h.stripe.push(timeout);
          await h.refund(identity);
          await h.webhook(event("refund.updated"), capture.chargeAfterSuccess);
          expect(await h.operation(identity.refundId)).toMatchObject({ status: "committed" });
        },
      },
      "a refund whose failure was the first thing known of it": {
        waiting: "failure-awaiting-release",
        before: ["reserve"],
        settled: ["reserve", `release:${identity.refundId}`],
        status: "released",
        async reach(h: ReturnType<typeof harness>) {
          h.stripe.push(timeout);
          expect(await h.refund(identity)).toMatchObject({ status: "unknown" });
        },
      },
    } as const;
    const names = Object.keys(paths) as (keyof typeof paths)[];
    async function failedWhileSettlementCannotAct(name: keyof typeof paths) {
      const path = paths[name];
      const settlement = switchableAuthority();
      const h = harness(identity, { authority: settlement.authority });
      await h.fund();
      await path.reach(h);
      settlement.set(false);
      await h.webhook(failed(), capture.chargeAfterFailure);
      expect(await h.operation(identity.refundId)).toMatchObject({
        status: path.waiting,
        exception: "authority-unavailable",
      });
      expect(settlement.calls).toEqual(path.before);
      return { path, settlement, h };
    }
    const passes = async (h: ReturnType<typeof harness>, settlement: ReturnType<typeof switchableAuthority>) => {
      h.setClock(dayAfter);
      const pass = await h.runtime.reconcile(context);
      await h.runtime.reconcile(context);
      const restarted = harness(identity, { eventStore: h.store, authority: settlement.authority });
      await restarted.runtime.reconcile(context);
      expect(restarted.requests).toEqual([]);
      return pass;
    };

    it.each(names)(
      "returns nothing for %s once the processor confirms, when the report arrives, that it was paid",
      async (name) => {
        const { path, settlement, h } = await failedWhileSettlementCannotAct(name);
        await h.webhook(lateSuccess(), capture.chargeAfterSuccess, readsPaid());
        expect(await conflicts(h)).toHaveLength(1);
        // Settlement can act again, as after an outage or after the setting was turned off and on.
        settlement.set(true);
        expect((await passes(h, settlement)).attention).toEqual([
          { fundingId: identity.fundingId, refundId: identity.refundId, classification: "refund-failure-contradicted" },
        ]);
        expect(await h.operation(identity.refundId)).toMatchObject({ status: path.waiting });
        expect(settlement.calls).toEqual(path.before);
        expect(await h.runtime.refundSettlementHold(identity.fundingId, identity.refundId)).toBe("contradicted");
      },
    );

    it.each(names)(
      "returns nothing for %s when Settlement is back before the processor could be read, and it then confirms",
      async (name) => {
        const { path, settlement, h } = await failedWhileSettlementCannotAct(name);
        // Settlement is back first. The report that the refund was paid arrives, and the read fails.
        settlement.set(true);
        await h.webhook(lateSuccess(), capture.chargeAfterSuccess, unread());
        expect(await h.operation(identity.refundId)).toMatchObject({
          status: path.waiting,
          unverifiedSuccess: { evidenceId: "evt_synthetic_late_success" },
        });
        expect(settlement.calls).toEqual(path.before);
        expect(await h.runtime.refundSettlementHold(identity.fundingId, identity.refundId)).toBe("unverified");
        // A pass that still cannot read it returns nothing either.
        h.stripe.push(unread());
        expect((await h.runtime.reconcile(context)).attention).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ classification: "refund-success-after-failure-unverified" }),
          ]),
        );
        expect(settlement.calls).toEqual(path.before);
        // The pass that reads it finds the refund paid: the contradiction is recorded and nothing moves.
        h.stripe.push(readsPaid());
        await passes(h, settlement);
        expect(await conflicts(h)).toHaveLength(1);
        expect(await h.operation(identity.refundId)).toMatchObject({ status: path.waiting });
        expect((await h.operation(identity.refundId)).unverifiedSuccess ?? null).toBeNull();
        expect(settlement.calls).toEqual(path.before);
      },
    );

    it.each(names)(
      "returns the money for %s once, after the processor says the late report was only late",
      async (name) => {
        const { path, settlement, h } = await failedWhileSettlementCannotAct(name);
        // The report arrives while Settlement still cannot act, and the read fails.
        await h.webhook(lateSuccess(), capture.chargeAfterSuccess, unread());
        settlement.set(true);
        h.stripe.push([READ, synthetic({ ...event("refund.updated").data.object, status: "pending" })]);
        await h.runtime.reconcile(context);
        expect(settlement.calls).toEqual(path.before);
        // The processor still says failed: the question is closed and the failure is settled once.
        h.stripe.push(readsFailed());
        await passes(h, settlement);
        expect(await conflicts(h)).toEqual([]);
        expect(await h.operation(identity.refundId)).toMatchObject({ status: path.status, exception: null });
        expect(settlement.calls).toEqual(path.settled);
        expect(await h.runtime.refundSettlementHold(identity.fundingId, identity.refundId)).toBeNull();
      },
    );
  });

  it("records a success one reader confirms although another reader has already closed the question", async () => {
    const h = harness(identity);
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    await h.webhook(failed(), capture.chargeAfterFailure);
    await h.webhook({ ...event("refund.updated"), id: "evt_synthetic_late_success" }, capture.chargeAfterSuccess, [
      READ,
      synthetic({ error: { type: "api_error" } }, 500),
    ]);
    const open = (await h.operation(identity.refundId)).unverifiedSuccess!;
    const check = (confirmed: boolean, evidenceId = open.evidenceId) =>
      h.runtime.command(
        identity.fundingId,
        {
          type: "RecordRefundSuccessCheck",
          refundId: identity.refundId,
          evidenceId,
          confirmed: confirmed
            ? {
                refundId: identity.refundId,
                processorRefundReference: "re_d9b3faa319",
                amount: "3.00",
                currencyCode: "usd",
                status: "succeeded",
                evidenceId: "lookup:re_d9b3faa319:succeeded",
                at: dayAfter,
              }
            : null,
          at: dayAfter,
        },
        context,
      );
    // An answer for another question than the one that is open closes nothing.
    expect((await check(false, "evt_synthetic_other")).newEvents).toEqual([]);
    expect((await h.operation(identity.refundId)).unverifiedSuccess).toEqual(open);
    // Both readers saw the question open. The first read "failed" and closes it.
    expect((await check(false)).newEvents).toHaveLength(1);
    expect((await h.operation(identity.refundId)).unverifiedSuccess ?? null).toBeNull();
    // The second read "succeeded": that is recorded although the question is already closed.
    expect((await check(true)).newEvents).toHaveLength(1);
    expect(await conflicts(h)).toEqual([
      expect.objectContaining({
        reason: "refund_terminal_outcome_conflict",
        observation: expect.objectContaining({ refundId: identity.refundId, status: "succeeded" }),
      }),
    ]);
    // Said again, it is recorded once.
    expect((await check(true)).newEvents).toEqual([]);
    expect(await conflicts(h)).toHaveLength(1);
  });

  it("keeps a recorded matter on record, and what it holds, after an operator takes it on", async () => {
    const settlement = switchableAuthority();
    const h = harness(identity, { authority: settlement.authority });
    await h.fund();
    h.stripe.push([REFUNDS, captured(capture.create)]);
    await h.refund(identity);
    settlement.set(false);
    await h.webhook(failed(), capture.chargeAfterFailure);
    await h.webhook(
      { ...event("refund.updated"), id: "evt_synthetic_late_success" },
      capture.chargeAfterSuccess,
      readsPaid(),
    );
    settlement.set(true);
    const acknowledge = (index: number, by: string, reason: string) =>
      h.runtime.acknowledgeRefundAttention({ fundingId: identity.fundingId, index, by, reason }, context);
    await expect(acknowledge(1, "usr_operator", "Seen")).rejects.toMatchObject({ code: "refund_attention_not_found" });
    await expect(acknowledge(-1, "usr_operator", "Seen")).rejects.toMatchObject({ code: "refund_attention_not_found" });
    await expect(acknowledge(0.5, "usr_operator", "Seen")).rejects.toMatchObject({
      code: "refund_attention_not_found",
    });
    await expect(acknowledge(0, "usr_operator", "  ")).rejects.toMatchObject({
      code: "refund_attention_acknowledgement_invalid",
    });
    await expect(acknowledge(0, " ", "Seen")).rejects.toMatchObject({
      code: "refund_attention_acknowledgement_invalid",
    });

    h.setClock(dayAfter);
    const acknowledgement = {
      by: "usr_operator",
      reason: "Money sent to the card; balance being corrected",
      at: dayAfter,
    };
    expect(await acknowledge(0, " usr_operator ", " Money sent to the card; balance being corrected ")).toEqual({
      fundingId: identity.fundingId,
      index: 0,
      reason: "refund_terminal_outcome_conflict",
      acknowledgement,
    });
    // The first acknowledgement stands; a second one writes nothing.
    const length = (await h.recorded()).length;
    expect(await acknowledge(0, "usr_second", "Later")).toMatchObject({ acknowledgement });
    expect((await h.recorded()).length).toBe(length);
    // The matter is still on record, once, with the acknowledgement beside it.
    expect(await conflicts(h)).toEqual([
      expect.objectContaining({
        reason: "refund_terminal_outcome_conflict",
        observation: expect.objectContaining({ refundId: identity.refundId }),
        acknowledgement,
      }),
    ]);
    // The same matter reported again neither adds an entry nor drops the acknowledgement.
    await h.webhook({ ...event("refund.updated"), id: "evt_synthetic_later_success" }, capture.chargeAfterSuccess);
    expect(await conflicts(h)).toHaveLength(1);
    expect((await conflicts(h))[0]).toMatchObject({ acknowledgement });
    // Taking it on moves no money: the failure is still not credited.
    await h.runtime.reconcile(context);
    expect(await h.runtime.refundSettlementHold(identity.fundingId, identity.refundId)).toBe("contradicted");
    expect(await h.operation(identity.refundId)).toMatchObject({ status: "failure-awaiting-credit" });
    expect(settlement.calls).toEqual(["reserve", "commit"]);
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
    // Neither a complete list nor an operator's look stands in for the processor's refusal.
    await expect(h.runtime.command(identity.fundingId, absent, context)).rejects.toMatchObject({
      code: "refund_rejection_required",
    });
    await expect(
      h.runtime.command(
        identity.fundingId,
        { type: "RecordRefundRecheck", refundId: identity.refundId, by: "usr_operator", reason: "Looked", at },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_recheck_not_applicable" });
    await expect(
      h.runtime.recheckRejectedRefund(
        { fundingId: identity.fundingId, refundId: identity.refundId, reason: "r", by: "usr_operator" },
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

describe("wallet-refund-outside-settlement", () => {
  const rejected = walletRefundCaptures.createRejected.amountParameter;
  const identity = identityOf(rejected);
  const settledAt = dayAfter;
  type Listed = Readonly<{ id: string; amount: number; status?: string; currency?: string; refundId?: string }>;
  const listed = ({ id, amount, status = "succeeded", currency = "usd", refundId }: Listed) => ({
    id,
    status,
    payment_intent: identity.processorPaymentReference,
    amount,
    currency,
    metadata: refundId ? { payment_id: identity.fundingId, refund_id: refundId, purpose: "wallet-funding" } : {},
  });
  const list = (...refunds: Listed[]): [string, Answer] => [
    LIST,
    synthetic({ data: refunds.map(listed), has_more: false }, 200, "req_syntheticlist"),
  ];
  const outside = { id: "re_outside", amount: 700 };
  /** A funding with one refused refund, held because the payment has a refund made elsewhere. */
  async function heldBeside(...refunds: Listed[]) {
    const h = harness(identity, { requestedAmount: "20.00" });
    await h.fund();
    h.stripe.push([REFUNDS, captured(rejected)], list(...refunds));
    expect(await h.refund(identity)).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
    });
    h.setClock(settledAt);
    const settle = (
      processorRefundReferences: readonly string[] = ["re_outside"],
      changes: Partial<Parameters<typeof h.runtime.settleOutsideRefunds>[0]> = {},
    ) =>
      h.runtime.settleOutsideRefunds(
        {
          fundingId: identity.fundingId,
          refundId: identity.refundId,
          processorRefundReferences,
          unrelatedAdjustmentIds: [],
          reason: " Refunded in the dashboard ",
          by: " usr_operator ",
          ...changes,
        },
        context,
      );
    return { ...h, settle };
  }

  it("asks Settlement once for the whole settlement and ends the held refund on its answer", async () => {
    const h = await heldBeside(outside);
    h.stripe.push(list(outside));
    const answer = await h.settle(["re_outside"], { unrelatedAdjustmentIds: ["adj_1"] });
    expect(answer).toMatchObject({
      outcome: "settled",
      refund: {
        refundId: identity.refundId,
        status: "released",
        exception: null,
        otherRefunds: null,
        absenceEvidenceId: "req_syntheticlist",
        outsideSettlement: {
          refunds: [{ processorRefundReference: "re_outside", amount: "7.00" }],
          by: "usr_operator",
          reason: "Refunded in the dashboard",
          evidenceId: "req_syntheticlist",
          requestedAt: settledAt,
          settledAt,
        },
      },
    });
    expect(h.authority.settleOutside).toHaveBeenCalledExactlyOnceWith({
      accountId,
      fundingId: identity.fundingId,
      refundId: identity.refundId,
      currencyCode: "usd",
      amount: identity.amount,
      reservationId: `synthetic:${identity.refundId}`,
      providerRequestId: rejected.requestId,
      rejectionCode: "invalid_request_error",
      absenceEvidenceId: "req_syntheticlist",
      outsideRefunds: [{ processorRefundReference: "re_outside", amount: "7.00" }],
      unrelatedAdjustmentIds: ["adj_1"],
      confirmOnly: false,
    });
    // Settlement did both in one step: Payments never asks for the release as well.
    expect(h.calls).toEqual(["reserve", "settle-outside"]);

    // Asked again, by a pass or by the operator, nothing is read, asked or written.
    const length = (await h.recorded()).length;
    expect(await h.settle()).toEqual(answer);
    expect(await h.settle(["re_other"])).toEqual({ ...answer, outcome: "settled-otherwise" });
    expect(await h.runtime.reconcile(context)).toMatchObject({ attentionCount: 0, operatorAttentionCount: 0 });
    expect((await h.recorded()).length).toBe(length);
    expect(h.requests).toEqual([REFUNDS, LIST, LIST]);
    expect(h.calls).toEqual(["reserve", "settle-outside"]);
  });

  it("counts settled outside refunds against what can still go back to the card, and holds nothing for them", async () => {
    const h = await heldBeside(outside);
    h.stripe.push(list(outside));
    await h.settle();
    const ask = (refundId: string, amount: string) => h.refund({ ...identity, refundId, amount });
    await expect(ask("wfr_too_much", "13.01")).rejects.toMatchObject({ code: "funding_refund_exceeds_requested" });
    // Another refusal of the same payment is released: the list's only other refund was settled.
    h.stripe.push([REFUNDS, captured(rejected)], list(outside));
    expect(await ask("wfr_second", "13.00")).toMatchObject({ status: "released" });
    // A refund made elsewhere since then holds the next one again.
    h.stripe.push([REFUNDS, captured(rejected)], list(outside, { id: "re_new", amount: 100 }));
    expect(await ask("wfr_third", "5.00")).toMatchObject({
      status: "unknown",
      exception: "create-rejected-unknown-live-refund",
      otherRefunds: { foreignRefunds: [{ processorRefundReference: "re_new" }] },
    });
  });

  it.each([
    ["one that was left out", [outside, { id: "re_b", amount: 100 }], ["re_outside"], "list_differs"],
    ["one that is not in the list", [outside], ["re_outside", "re_b"], "list_differs"],
    ["one that has failed since", [{ ...outside, status: "failed" }], ["re_outside"], "list_differs"],
    ["one that is not paid yet", [{ ...outside, status: "pending" }], ["re_outside"], "refund_not_paid"],
    ["one in another currency", [{ ...outside, currency: "eur" }], ["re_outside"], "refund_not_paid"],
  ] as [string, Listed[], string[], string][])(
    "refuses %s, and asks Settlement nothing",
    async (_name, now, named, code) => {
      const h = await heldBeside(outside);
      const length = (await h.recorded()).length;
      h.stripe.push(list(...now));
      await expect(h.settle(named)).rejects.toMatchObject({ code: `refund_outside_settlement_${code}` });
      expect((await h.recorded()).length).toBe(length);
      expect(h.calls).toEqual(["reserve"]);
      expect(await h.operation(identity.refundId)).toMatchObject({ status: "unknown" });
    },
  );

  it("needs a reason, an operator and each refund named once", async () => {
    const h = await heldBeside(outside);
    for (const [named, changes, code] of [
      [["re_outside"], { reason: " " }, "refund_outside_settlement_reason_required"],
      [["re_outside"], { by: " " }, "refund_outside_settlement_reason_required"],
      [[], {}, "refund_outside_settlement_refunds_required"],
      [["re_outside", "re_outside"], {}, "refund_outside_settlement_refunds_required"],
      [["re_outside"], { refundId: "wfr_missing" }, "refund_not_found"],
    ] as const) {
      if (code !== "refund_not_found") h.stripe.push(list(outside));
      await expect(h.settle(named, changes)).rejects.toMatchObject({ code });
    }
    expect(h.stripe).toEqual([]);
    expect(h.calls).toEqual(["reserve"]);
  });

  it("refuses when the list holds one of the funding's own refunds that is not explained yet", async () => {
    const h = await heldBeside(outside);
    h.stripe.push([REFUNDS, synthetic({ id: "re_own", status: "succeeded" })]);
    expect(await h.refund({ ...identity, refundId: "wfr_own", amount: "2.00" })).toMatchObject({ status: "committed" });
    const own = { id: "re_own", amount: 200, refundId: "wfr_own" };
    for (const wrong of [
      { ...own, amount: 300 },
      { ...own, id: "re_another" },
    ]) {
      h.stripe.push(list(outside, wrong));
      await expect(h.settle()).rejects.toMatchObject({ code: "refund_outside_settlement_list_unexplained" });
    }
    h.stripe.push(list(outside, own));
    expect(await h.settle()).toMatchObject({ outcome: "settled" });
  });

  it.each([
    ["the list cannot be read", [LIST, synthetic({ error: { type: "api_error" } }, 500)], "list_unavailable"],
    ["the list is not complete", [LIST, synthetic({ data: [], has_more: true })], "list_unavailable"],
    [
      "the list holds the refused refund after all",
      list({ id: "re_x", amount: 300, refundId: identity.refundId }),
      "not_held",
    ],
  ] as [string, [string, Answer], string][])("refuses while %s", async (_name, answer, code) => {
    const h = await heldBeside(outside);
    h.stripe.push(answer);
    await expect(h.settle()).rejects.toMatchObject({ code: `refund_outside_settlement_${code}` });
    expect(h.calls).toEqual(["reserve"]);
  });

  it("refuses a refund that is not a held refused creation", async () => {
    const h = harness(identity, { requestedAmount: "20.00" });
    await h.fund();
    h.stripe.push([REFUNDS, synthetic({ id: "re_own", status: "succeeded" })]);
    expect(await h.refund(identity)).toMatchObject({ status: "committed" });
    // The processor is not asked at all.
    await expect(
      h.runtime.settleOutsideRefunds(
        {
          fundingId: identity.fundingId,
          refundId: identity.refundId,
          processorRefundReferences: ["re_outside"],
          unrelatedAdjustmentIds: [],
          reason: "r",
          by: "usr_operator",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "refund_outside_settlement_not_held" });
    expect(h.calls).toEqual(["reserve", "commit"]);
  });

  it("keeps the refund held when Settlement refuses, and can be asked again", async () => {
    const h = await heldBeside(outside);
    const refusal = {
      outcome: "refused" as const,
      reason: "adjustment-review-required" as const,
      adjustments: [{ adjustmentId: "adj_1", ledgerEntryId: "led_1", amount: "5.00", postedAt: at }],
    };
    vi.mocked(h.authority.settleOutside).mockResolvedValueOnce(refusal);
    h.stripe.push(list(outside));
    expect(await h.settle()).toEqual(refusal);
    const operation = await h.operation(identity.refundId);
    expect(operation).toMatchObject({ status: "unknown", exception: "create-rejected-unknown-live-refund" });
    expect(operation.outsideSettlement ?? null).toBeNull();
    // The refused request stays in the stream, with who asked and why.
    expect(JSON.stringify(await h.recorded())).toContain("Refunded in the dashboard");
    h.stripe.push(list(outside));
    expect(await h.settle(["re_outside"], { unrelatedAdjustmentIds: ["adj_1"] })).toMatchObject({ outcome: "settled" });
  });

  it("finds out first whether an unanswered request was carried out, and takes nothing off twice", async () => {
    const h = await heldBeside(outside);
    // Settlement did it, and its answer was lost.
    vi.mocked(h.authority.settleOutside).mockRejectedValueOnce(new Error("synthetic: connection reset"));
    h.stripe.push(list(outside));
    await expect(h.settle()).rejects.toMatchObject({ code: "refund_outside_settlement_unconfirmed" });
    expect(await h.operation(identity.refundId)).toMatchObject({
      status: "unknown",
      outsideSettlement: { settledAt: null, refunds: [{ processorRefundReference: "re_outside" }] },
    });
    // Still no answer: nothing more is asked for.
    vi.mocked(h.authority.settleOutside).mockRejectedValueOnce(new Error("synthetic: connection reset"));
    await expect(h.settle()).rejects.toMatchObject({ code: "refund_outside_settlement_unconfirmed" });
    // The next request is told that the balance shows it. No list is read and no second change is asked for.
    expect(await h.settle()).toMatchObject({ outcome: "settled", refund: { status: "released" } });
    expect(vi.mocked(h.authority.settleOutside).mock.calls.map(([ask]) => ask.confirmOnly)).toEqual([
      false,
      true,
      true,
    ]);
    expect(h.requests).toEqual([REFUNDS, LIST, LIST]);
  });

  describe("while another request is on its way", () => {
    const second = { id: "re_b", amount: 100 };
    const a = { processorRefundReference: "re_outside", amount: "7.00" };
    const b = { processorRefundReference: "re_b", amount: "1.00" };
    type Ask = PrepaidOutsideRefundAnswer | Error;
    /** The first request names one refund and the second both. Settlement answers when the test says so. */
    async function overlapping() {
      const h = await heldBeside(outside);
      const answers: ((answer: Ask) => void)[] = [];
      const asked = (count: number) => vi.waitFor(() => expect(answers).toHaveLength(count));
      vi.mocked(h.authority.settleOutside).mockImplementation(async ({ confirmOnly }) => {
        // Nothing has reached the balance yet when the second request first looks.
        if (confirmOnly) return { outcome: "not-settled" };
        const answer = await new Promise<Ask>((resolve) => answers.push(resolve));
        if (answer instanceof Error) throw answer;
        return answer;
      });
      h.stripe.push(list(outside));
      const first = h.settle(["re_outside"], { by: "usr_first", reason: "First" });
      await asked(1);
      h.stripe.push(list(outside, second));
      const later = h.settle(["re_outside", "re_b"], { by: "usr_second", reason: "Second" });
      await asked(2);
      return { ...h, first, later, answer: (index: number, value: Ask) => answers[index]!(value) };
    }
    const settledFirst = { outcome: "settled" as const, refunds: [a] };
    const onlyFirst = { refunds: [a], by: "usr_first", reason: "First", settledAt };

    it.each([
      ["the first is answered first", [0, 1]],
      ["the second is answered first", [1, 0]],
    ])("records as settled only what came off the balance when %s", async (_name, order) => {
      const h = await overlapping();
      const requests = [h.first, h.later];
      const answered = [];
      for (const index of order) {
        h.answer(index, settledFirst);
        answered[index] = await requests[index]!;
      }
      expect(answered[0]).toMatchObject({ outcome: "settled", refund: { outsideSettlement: { refunds: [a] } } });
      // The second asked for more. It is told what came off, and nothing says the rest did.
      expect(answered[1]).toMatchObject({
        outcome: "settled-otherwise",
        refund: { outsideSettlement: { refunds: [a] } },
      });
      const operation = await h.operation(identity.refundId);
      expect(operation).toMatchObject({ status: "released", outsideSettlement: { refunds: [a], settledAt } });
      if (order[0] === 0) expect(operation.outsideSettlement).toMatchObject(onlyFirst);
      // So the other one still holds the next refused refund.
      h.stripe.push([REFUNDS, captured(rejected)], list(outside, second));
      expect(await h.refund({ ...identity, refundId: "wfr_next", amount: "5.00" })).toMatchObject({
        status: "unknown",
        exception: "create-rejected-unknown-live-refund",
        otherRefunds: { foreignRefunds: [{ processorRefundReference: "re_b" }] },
      });
    });

    it("records both when the second is the one that was carried out", async () => {
      const h = await overlapping();
      h.answer(1, { outcome: "settled", refunds: [a, b] });
      expect(await h.later).toMatchObject({ outcome: "settled", refund: { outsideSettlement: { by: "usr_second" } } });
      h.answer(0, { outcome: "settled", refunds: [a, b] });
      expect(await h.first).toMatchObject({ outcome: "settled-otherwise" });
      expect((await h.operation(identity.refundId)).outsideSettlement).toMatchObject({
        refunds: [a, b],
        by: "usr_second",
        reason: "Second",
      });
    });

    it("keeps the second request on record when the first is refused, and the other way round", async () => {
      const refused = { outcome: "refused" as const, reason: "insufficient-unspent" as const, adjustments: [] };
      const h = await overlapping();
      h.answer(0, refused);
      expect(await h.first).toEqual(refused);
      expect((await h.operation(identity.refundId)).outsideSettlement).toMatchObject({
        refunds: [a, b],
        settledAt: null,
      });
      h.answer(1, new Error("synthetic: connection reset"));
      await expect(h.later).rejects.toMatchObject({ code: "refund_outside_settlement_unconfirmed" });

      const other = await overlapping();
      other.answer(1, refused);
      expect(await other.later).toEqual(refused);
      other.answer(0, settledFirst);
      expect(await other.first).toMatchObject({ outcome: "settled", refund: { outsideSettlement: onlyFirst } });
    });
  });

  it("asks again in full when the unanswered request was never carried out", async () => {
    const h = await heldBeside(outside);
    vi.mocked(h.authority.settleOutside)
      .mockRejectedValueOnce(new Error("synthetic: connection refused"))
      .mockResolvedValueOnce({ outcome: "not-settled" });
    h.stripe.push(list(outside));
    await expect(h.settle()).rejects.toMatchObject({ code: "refund_outside_settlement_unconfirmed" });
    // Meanwhile another refund was made elsewhere. The request that never ran binds nobody to it.
    h.stripe.push(list(outside, { id: "re_b", amount: 100 }));
    expect(await h.settle(["re_b", "re_outside"])).toMatchObject({
      outcome: "settled",
      refund: {
        outsideSettlement: {
          refunds: [
            { processorRefundReference: "re_outside", amount: "7.00" },
            { processorRefundReference: "re_b", amount: "1.00" },
          ],
        },
      },
    });
    expect(vi.mocked(h.authority.settleOutside).mock.calls.map(([ask]) => ask.confirmOnly)).toEqual([
      false,
      true,
      false,
    ]);
  });
});

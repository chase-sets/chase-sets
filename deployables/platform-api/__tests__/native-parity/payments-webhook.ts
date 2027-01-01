import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench, Subject } from "./bench";
import { accounts, id, insert } from "./callers";
import { sides, type Side } from "./databases";
import { align } from "./identity-attempts";
import { orderId, payment, session } from "./payments-fixtures";
import { paymentsAtStripe } from "./payments-stripe";
import { tell } from "./settlement-preview";
import { asks } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { deliveriesTo, event, lately, outcomeOf, signaturesOf, statusOf, type Outcome } from "./stripe-deliveries";
import { day } from "./times";

export type Row = Readonly<Record<string, unknown>>;
type Fact = readonly [kind: string, payload: JsonObject];

/** What Stripe tells by itself. It is answered by whether it was taken in. */
export const paymentsHears: Subject = {
  ...paymentsAtStripe,
  grants: {
    ...paymentsAtStripe.grants,
    payments: [
      ...(paymentsAtStripe.grants.payments ?? []),
      "SELECT, INSERT ON payments_provider_webhook_events, payments_card_decline_events",
      "SELECT, INSERT, UPDATE, DELETE ON payments_card_decline_counters",
      `SELECT, INSERT, UPDATE ON payments_provider_idempotency_keys, payments_provider_operations,
        payments_saved_checkout_instruments, payments_work_claims`,
      "SELECT, UPDATE ON payments_payment_creation_reservations, payments_saved_checkout_setup_sessions",
      "SELECT ON payments_payment_orders, payments_provider_customers, payments_revoked_agent_grants",
      "SELECT, UPDATE ON payments_order_cancellation_refund_effects, payments_support_refund_effects",
      "SELECT, INSERT ON payments_reconciliation_runs",
    ],
  },
};

export const delivery = deliveriesTo("/api/payments/provider/webhooks");
/** When everything here began. */
export const then = new Date(Date.now() - day).toISOString();

export const on = ({ databases }: Bench, side: Side) => databases.on(side, "payments");
export const everywhere = async (bench: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await on(bench, side).query(sql, [...values]);
};
export const add = async (bench: Bench, table: string, row: Row) => {
  for (const side of sides) await insert(on(bench, side), table, row);
};

/** The names of one buyer, of their payment, and of what is theirs at Stripe. They all end the same. */
export const namesOf = (n: number) => ({
  account: id("acc", n),
  payment: payment(n),
  order: orderId(n),
  intent: `pi_parity_${n}`,
  session: `cs_parity_${n}`,
  charge: `ch_parity_${n}`,
  setup: `seti_parity_${n}`,
  method: `pm_parity_${n}`,
  customer: `cus_parity_${n}`,
});

/** Everything that is stored of one buyer is the same on both sides. */
export async function stored(bench: Bench, name: string, n: number) {
  const { account, payment: paymentId } = namesOf(n);
  const digits = account.slice("acc_".length);
  const whole = "to_jsonb(row)";
  const of = async (what: string, table: string, row: string, where: string, order: string) =>
    bench.compare.rows(
      `${name}: ${what}`,
      (side) => on(bench, side),
      `SELECT (${row})::text AS row FROM ${table} row WHERE ${where} ORDER BY ${order}`,
    );
  await of(
    "events",
    "event_store_events",
    `${whole} - 'global_position'`,
    // A refund for a fraud is named after the warning.
    `(stream_id LIKE '%${digits}%' OR stream_id LIKE '%parity\\_${n}')`,
    "stream_id, stream_version",
  );
  await of(
    "inbox",
    "payments_provider_webhook_events",
    whole,
    `provider_object_reference LIKE '%${n}'`,
    "provider_event_id",
  );
  await of(
    "reservations",
    "payments_payment_creation_reservations",
    whole,
    `payment_id = '${paymentId}'`,
    "payment_id",
  );
  await of("keys", "payments_provider_idempotency_keys", whole, `account_id = '${account}'`, "operation_key");
  await of("requests", "payments_provider_operations", whole, `account_id = '${account}'`, "operation_key");
  await of(
    "claims",
    "payments_work_claims",
    `${whole} - 'claim_expires_at'`,
    `entity_id LIKE '%${n}'`,
    "work_kind, entity_id",
  );
  for (const [what, table] of [
    ["cancellations", "payments_order_cancellation_refund_effects"],
    ["cases", "payments_support_refund_effects"],
  ] as const)
    await of(what, table, whole, `payment_id = '${paymentId}'`, "refund_id");
  await of(
    "what an operator is told",
    "payments_reconciliation_runs",
    whole,
    `summary->>'payment_id' = '${paymentId}'`,
    "completed_at",
  );
  await of(
    "setups",
    "payments_saved_checkout_setup_sessions",
    whole,
    `account_id = '${account}'`,
    "setup_reference_id",
  );
  await of("methods", "payments_saved_checkout_instruments", whole, `account_id = '${account}'`, "instrument_id");
  await of(
    "notes",
    "payments_saved_checkout_instrument_audit",
    whole,
    `account_id = '${account}'`,
    "created_at, action, instrument_id",
  );
}

/** Both sides take in a delivery to the same end, ask Stripe the same, and store the same of its buyer. */
export async function hears(
  bench: Bench,
  name: string,
  n: number,
  body: unknown,
  outcome: Outcome,
  replies: readonly Reply[] = [],
) {
  // One side can take a position for what it then takes back, where the other sees first that it has to.
  await align(bench, "payments");
  const { native } = await asks(bench, name, statusOf(outcome), delivery(body), replies);
  const is = outcomeOf(native.text);
  bench.compare.note(name, is === outcome ? null : `is ${is}, not ${outcome}`);
  await stored(bench, name, n);
}

/** What a payment's own stream may say. */
export const factsOf = (n: number) => {
  const own = namesOf(n);
  const fact = (kind: string, payload: JsonObject): Fact => [
    `payments.payment${kind}`,
    { paymentId: own.payment, ...payload },
  ];
  const whole = {
    buyerAccountId: own.account,
    orderIds: [own.order],
    orderRefundCaps: [{ orderId: own.order, amount: "15.50" }],
    amount: "15.50",
    balanceCreditAmount: "0.00",
    processorAmount: "15.50",
    marketplaceSalesFeeAmount: "1.25",
    marketplaceCheckoutFeeAmount: "0.75",
    marketplaceCheckoutFeePolicyVersion: "marketplace-checkout-fee-v1",
    marketplaceCheckoutFeeQuoteFingerprint: null,
    paymentMethodCategory: "card",
    savedCheckoutInstrumentId: null,
    sellerNetAmount: "13.50",
    sellerPayoutAmount: "13.50",
    sellerPayouts: [{ orderId: own.order, sellerAccountId: accounts.stranger, amount: "13.50" }],
    currencyCode: "usd",
    processorName: "stripe",
    threeDSecureRequest: null,
    threeDSecureReasonCodes: [],
    sourceContext: "checkout",
    sourceReferenceId: session(n),
    createdAt: then,
  };
  const provider = {
    processorPaymentKind: "payment-intent",
    processorPaymentReference: own.intent,
    processorClientSecret: `${own.intent}_secret`,
    processorRedirectUrl: null,
    processorStatus: "requires_action",
  };
  const repeated = { orderIds: [own.order], buyerAccountId: own.account };
  return {
    fact,
    created: (change: JsonObject = {}) => fact("-created", { ...whole, ...provider, ...change }),
    /** Recorded before Stripe was asked for it. */
    recorded: (branch: string, change: JsonObject = {}) =>
      fact(".creation-recorded.v1", {
        ...whole,
        branch,
        operationKey: `payment:${own.payment}:create`,
        idempotencyKey: `key-${n}`,
        wireKey: `payment-${n}`,
        providerRequestedAt: then,
        window: null,
        journalDeadline: null,
        providerRequestDigest: null,
        recipe: null,
        ...change,
      }),
    attached: (change: JsonObject = {}) =>
      fact(".provider-session-attached.v1", { ...provider, attachedAt: then, ...change }),
    rejected: () =>
      fact(".provider-rejected.v1", {
        proof: "provider-rejection",
        processorPaymentReference: null,
        rejectedAt: then,
      }),
    authorized: () => fact("-authorized", { processorStatus: "processing", authorizedAt: then }),
    captured: () => fact("-captured", { ...repeated, processorStatus: "succeeded", capturedAt: then }),
    failed: (failureCode = "card_declined") =>
      fact("-failed", {
        ...repeated,
        processorStatus: "requires_payment_method",
        failureCode,
        failureMessage: "Declined.",
        failedAt: then,
      }),
    cancelled: () => fact("-cancelled", { cancelledAt: then }),
    refunded: (amount: string) =>
      fact("-refunded", {
        ...repeated,
        refundId: id("rfd", n),
        amount,
        refundedAmount: amount,
        processorStatus: "succeeded",
        refundedAt: then,
      }),
    disputed: () =>
      fact("-disputed", {
        ...repeated,
        providerEventId: `evt_before_${n}`,
        providerDisputeId: `dp_before_${n}`,
        processorStatus: "needs_response",
        disputeStatus: "charge.dispute.created",
        disputeMessage: "needs_response",
        disputedAt: then,
      }),
  };
};

/** How a payment may stand, by what its stream says after it was created. */
export const standings = (n: number): Readonly<Record<string, readonly Fact[]>> => {
  const facts = factsOf(n);
  return {
    open: [],
    authorized: [facts.authorized()],
    captured: [facts.authorized(), facts.captured()],
    failed: [facts.failed()],
    cancelled: [facts.cancelled()],
    "refunded in part": [facts.captured(), facts.refunded("3.50")],
    refunded: [facts.captured(), facts.refunded("15.50")],
    disputed: [facts.captured(), facts.disputed()],
  };
};

const pageOf = (n: number, change: Row = {}): Row => {
  const own = namesOf(n);
  return {
    payment_id: own.payment,
    buyer_account_id: own.account,
    order_ids: [own.order],
    amount: "15.50",
    processor_amount: "15.50",
    marketplace_sales_fee_amount: "1.25",
    marketplace_checkout_fee_amount: "0.75",
    payment_method_category: "card",
    seller_net_amount: "13.50",
    seller_payout_amount: "13.50",
    currency_code: "usd",
    processor_name: "stripe",
    processor_payment_kind: "payment-intent",
    processor_payment_reference: own.intent,
    processor_status: "requires_action",
    source_context: "checkout",
    source_reference_id: session(n),
    status: "pending-confirmation",
    created_at: then,
    updated_at: then,
    ...change,
  };
};
const reservationOf = (n: number, change: Row = {}): Row => {
  const own = namesOf(n);
  return {
    payment_id: own.payment,
    buyer_account_id: own.account,
    order_set_key: JSON.stringify([own.order]),
    order_ids: [own.order],
    source_context: "checkout",
    source_reference_id: session(n),
    status: "active",
    created_at: then,
    updated_at: then,
    ...change,
  };
};

export type Known = Readonly<{
  /** How its page differs from that of a payment that waits for its buyer, or null where it has none yet. */
  page?: Row | null;
  events?: readonly Fact[];
  /** How what it holds its orders by differs from that of one that waits, or null where it holds none. */
  reservation?: Row | null;
}>;

/** A payment that waits for its buyer, or how it is said to be, with all that is on record of it. */
export async function begins(bench: Bench, n: number, known: Known = {}) {
  const { page = {}, events: told = [factsOf(n).created()], reservation = {} } = known;
  if (told.length > 0) await tell(bench, `payments.payment-${payment(n)}`, told, "payments");
  if (page !== null) {
    await add(bench, "payments_payment_pages", pageOf(n, page));
    await add(bench, "payments_payment_orders", { payment_id: payment(n), order_id: orderId(n) });
  }
  if (reservation !== null) await add(bench, "payments_payment_creation_reservations", reservationOf(n, reservation));
}

/** What Stripe says of a payment, in its own words. */
const intentOf = (n: number, change: Row = {}): Row => ({
  id: namesOf(n).intent,
  object: "payment_intent",
  amount: 1_550,
  currency: "usd",
  metadata: { payment_id: payment(n) },
  ...change,
});
export const processing = (n: number, change: Row = {}, more: Row = {}) =>
  event("payment_intent.processing", intentOf(n, { status: "processing", ...change }), more);
export const succeeded = (n: number, change: Row = {}, more: Row = {}) =>
  event("payment_intent.succeeded", intentOf(n, { status: "succeeded", ...change }), more);
/** Stripe's words for a card that was declined. A buyer is told them, and no log. */
export const declined = "parity-card-words";
export const refused = (n: number, change: Row = {}, more: Row = {}) =>
  event(
    "payment_intent.payment_failed",
    intentOf(n, {
      status: "requires_payment_method",
      last_payment_error: { code: "card_declined", message: `${declined}.`, type: "card_error" },
      ...change,
    }),
    more,
  );
export const canceled = (n: number, change: Row = {}, more: Row = {}) =>
  event("payment_intent.canceled", intentOf(n, { status: "canceled", ...change }), more);
export const sessionOf = (n: number, change: Row = {}): Row => ({
  id: namesOf(n).session,
  object: "checkout.session",
  mode: "payment",
  status: "complete",
  payment_status: "paid",
  metadata: { payment_id: payment(n) },
  ...change,
});
/** The payment intent of a card that was declined, which is asked for its method. */
export const askedFor = (n: number, change: Row = {}): Reply => ({ body: intentOf(n, change) });

/** Who sent a delivery is known by how it is signed and by nothing else. */
export const signatures = (bench: Bench) => signaturesOf(bench, delivery, "handler-failure");

/** What nobody takes in, or does not say about what it is. */
export async function unread(bench: Bench) {
  const n = 1_000;
  const says = (name: string, body: unknown, outcome: Outcome) => hears(bench, name, n, body, outcome);
  for (const kind of ["payment_intent.created", "charge.succeeded", "payout.paid", "", " payment_intent.succeeded"])
    await says(`a kind: "${kind}"`, event(kind, intentOf(n)), "unknown-event");
  for (const kind of ["payment_intent.succeeded", "review.opened", "charge.dispute.created", "charge.succeeded"])
    for (const [name, object] of [
      ["nothing", undefined],
      ["null", null],
      ["no name", {}],
      ["an empty name", { id: "  " }],
      ["a list", []],
    ] as const)
      await says(`${kind} of ${name}`, event(kind, object), "unknown-event");
  await says("no data", { id: "evt_parity_none", type: "payment_intent.succeeded" }, "unknown-event");
  for (const [name, change] of [
    ["a name that is a number", { id: 5 }],
    ["a status that is a number", { status: 5 }],
    ["a payment that is a number", { metadata: { payment_id: 5 } }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await says(name, succeeded(n, change), "handler-failure");
  for (const kind of ["used", "deactivated"])
    for (const [name, object] of [
      ["a token", { id: `gt_${n}`, status: "used" }],
      ["a token for a payment", { id: `gt_other_${n}`, payment_intent: namesOf(n).intent }],
      ["a token without a name", { metadata: { payment_id: payment(n) } }],
    ] as const satisfies readonly (readonly [string, Row])[]) {
      const report = event(`shared_payment.granted_token.${kind}`, object);
      await says(`${name}, ${kind}`, report, "ignored");
      await says(`${name}, ${kind}, again`, report, "inbox-conflict");
    }
}

/** Every report of how a payment went, whatever is on record of it. */
export async function course(bench: Bench) {
  let n = 2_000;
  const kinds = {
    processing: (n: number) => processing(n),
    succeeded: (n: number) => succeeded(n),
    refused: (n: number) => refused(n),
    canceled: (n: number) => canceled(n),
  } as const;
  /** What each standing never takes in. */
  const never: Readonly<Record<string, readonly (keyof typeof kinds)[]>> = {
    captured: ["refused", "canceled"],
    cancelled: ["succeeded", "refused"],
    "refunded in part": ["succeeded", "refused", "canceled"],
    refunded: ["succeeded", "refused", "canceled"],
    disputed: ["succeeded", "refused", "canceled"],
  };
  for (const kind of Object.keys(kinds) as (keyof typeof kinds)[])
    for (const standing of Object.keys(standings(0))) {
      n += 1;
      await begins(bench, n, { events: [factsOf(n).created(), ...standings(n)[standing]!] });
      const report = kinds[kind](n);
      const outcome = never[standing]?.includes(kind) ? "never" : "taken";
      const replies = kind === "refused" ? [askedFor(n)] : [];
      await hears(bench, `${kind} when ${standing}`, n, report, outcome, replies);
      await hears(bench, `${kind} when ${standing}, again`, n, report, "inbox-conflict", replies);
      await hears(bench, `${kind} when ${standing}, anew`, n, kinds[kind](n), outcome, replies);
    }

  const case_ = async (
    name: string,
    outcome: Outcome,
    report: (n: number) => Row,
    known: (n: number) => Known = () => ({}),
    replies: (n: number) => readonly Reply[] = () => [],
  ) => {
    n += 1;
    await begins(bench, n, known(n));
    await hears(bench, name, n, report(n), outcome, replies(n));
  };
  // Money that was paid or not taken has to be what was asked for, unless nothing is said of it.
  const money = [
    ["succeeded with all of it", succeeded, { amount_received: 1_550 }, "taken"],
    ["succeeded with a part", succeeded, { amount_received: 1 }, "never"],
    ["succeeded with nothing", succeeded, { amount_received: 0 }, "never"],
    ["succeeded in another currency", succeeded, { amount_received: 1_550, currency: "eur" }, "never"],
    ["succeeded in no currency", succeeded, { amount_received: 1_550, currency: null }, "never"],
    ["succeeded without an amount, in another currency", succeeded, { currency: "eur" }, "taken"],
    ["canceled with another amount", canceled, { amount: 1 }, "never"],
    ["canceled with no money", canceled, { amount: 0 }, "taken"],
    ["canceled in another currency", canceled, { currency: "eur" }, "never"],
    ["canceled without an amount", canceled, { amount: null, currency: "eur" }, "taken"],
    ["processing with another amount", processing, { amount: 1 }, "taken"],
  ] as const satisfies readonly (readonly [string, typeof succeeded, Row, Outcome])[];
  for (const [name, report, change, outcome] of money) await case_(name, outcome, (n) => report(n, change));
  const less = {
    succeeded: (n: number) => succeeded(n, { amount_received: 1 }),
    canceled: (n: number) => canceled(n, { amount: 1 }),
  } as const;
  for (const [standing, page, kind, outcome] of [
    ["captured", { captured_at: then, status: "captured" }, "succeeded", "taken"],
    ["captured", { captured_at: then, status: "captured" }, "canceled", "never"],
    ["captured", {}, "succeeded", "never"],
    ["cancelled", { status: "cancelled" }, "succeeded", "never"],
    ["cancelled", { status: "cancelled" }, "canceled", "taken"],
    ["cancelled", {}, "canceled", "never"],
    ["failed", { status: "failed" }, "succeeded", "never"],
    ["failed", { status: "failed" }, "canceled", "never"],
  ] as const satisfies readonly (readonly [string, Row, keyof typeof less, Outcome])[])
    await case_(
      `${kind} with another amount when ${standing}${Object.keys(page).length > 0 ? "" : ", and its page is behind"}`,
      outcome,
      less[kind],
      (n) => ({ events: [factsOf(n).created(), ...standings(n)[standing]!], page }),
    );
  const none = { metadata: {} };
  await case_("by its name at Stripe", "taken", (n) => succeeded(n, none));
  await case_("by its name at Stripe, with no metadata", "taken", (n) => succeeded(n, { metadata: null }));
  await case_(
    "of another processor",
    "unknown-event",
    (n) => succeeded(n, none),
    () => ({ page: { processor_name: "other" } }),
  );
  await case_(
    "nobody's",
    "unknown-event",
    (n) => succeeded(n, none),
    () => ({ page: null, events: [] }),
  );
  for (const [name, report] of [
    ["processing", processing],
    ["canceled", canceled],
  ] as const)
    await case_(
      `nobody's, ${name}`,
      "handler-failure",
      (n) => report(n, none),
      () => ({ page: null, events: [] }),
    );
  await case_(
    "nobody's, refused",
    "handler-failure",
    (n) => refused(n, none),
    () => ({ page: null, events: [] }),
    (n) => [askedFor(n)],
  );
  await case_(
    "no page yet",
    "handler-failure",
    (n) => succeeded(n),
    () => ({ page: null }),
  );
  await case_(
    "a page without a history",
    "never",
    (n) => succeeded(n),
    () => ({ events: [] }),
  );
  for (const [name, events] of [
    ["a history that begins twice", (n: number) => [factsOf(n).created(), factsOf(n).created()]],
    ["a history that does not begin", (n: number) => [factsOf(n).captured()]],
    ["a history of another payment", (n: number) => [factsOf(n).created({ paymentId: payment(1) })]],
    [
      "a history with something of another payment",
      (n: number) => [factsOf(n).created(), factsOf(n).fact("-authorized", { paymentId: payment(1) })],
    ],
  ] as const)
    await case_(
      name,
      "handler-failure",
      (n) => succeeded(n),
      (n) => ({ events: events(n) }),
    );
  for (const [name, change, outcome] of [
    ["no status", { status: null }, "taken"],
    ["an empty status", { status: " " }, "never"],
    ["a status with space", { status: " succeeded " }, "taken"],
    ["a payment's name with space", undefined, "taken"],
  ] as const satisfies readonly (readonly [string, Row | undefined, Outcome])[])
    for (const [kind, report] of [
      ["succeeded", succeeded],
      ["processing", processing],
    ] as const)
      await case_(`${kind} with ${name}`, outcome, (n) =>
        report(n, change ?? { metadata: { payment_id: ` ${payment(n)} ` } }),
      );
  await case_("canceled with an empty status", "taken", (n) => canceled(n, { status: " " }));
  await case_(
    "refused with an empty status",
    "never",
    (n) => refused(n, { status: "" }),
    undefined,
    (n) => [askedFor(n)],
  );
  for (const [name, created, outcome] of [
    ["seconds as text", ` ${lately} `, "taken"],
    ["a time in words", new Date(lately * 1_000 + 5).toISOString(), "taken"],
    ["parts of a second", lately + 0.0625, "taken"],
    ["no time", null, "taken"],
    ["words that are no time", "soon", "taken"],
    ["a time nobody lives to see", 1e14, "handler-failure"],
  ] as const)
    await case_(name, outcome, (n) => succeeded(n, {}, { created }));

  for (const [name, last_payment_error] of [
    ["no reason", null],
    ["a reason without words", { code: "expired_card" }],
    ["words without a reason", { message: `${declined} alone` }],
  ] as const)
    await case_(
      `refused for ${name}`,
      "taken",
      (n) => refused(n, { last_payment_error }),
      undefined,
      (n) => [askedFor(n)],
    );
  const charge = (n: number, change: Row = {}): Reply => ({
    body: { id: namesOf(n).charge, object: "charge", amount: 1_550, amount_refunded: 0, ...change },
  });
  for (const [name, change, open, failed] of [
    ["none of it", {}, "taken", "taken"],
    ["a part of it", { amount_refunded: 1 }, "taken", "never"],
    ["all of it", { amount_refunded: 1_550, refunded: true }, "never", "never"],
    ["it is in dispute", { disputed: true, refunded: true }, "taken", "never"],
  ] as const satisfies readonly (readonly [string, Row, Outcome, Outcome])[])
    for (const [standing, outcome] of [
      ["open", open],
      ["failed", failed],
      ["captured", "taken"],
    ] as const)
      await case_(
        `returned: ${name}, when ${standing}`,
        outcome,
        (n) => succeeded(n, { latest_charge: namesOf(n).charge }),
        (n) => ({
          events: [factsOf(n).created(), ...standings(n)[standing]!],
          page: standing === "captured" ? { captured_at: then } : {},
        }),
        (n) => [charge(n, change)],
      );
}

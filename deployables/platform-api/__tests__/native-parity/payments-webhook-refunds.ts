import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { id } from "./callers";
import {
  add,
  askedFor,
  begins,
  factsOf,
  hears,
  namesOf,
  standings,
  then,
  type Known,
  type Row,
} from "./payments-webhook";
import { tell } from "./settlement-preview";
import type { Reply } from "./stripe";
import { event, type Outcome } from "./stripe-deliveries";

type Fact = readonly [kind: string, payload: JsonObject];

export const refundOf = (n: number) => id("rfd", n);
export const madeOf = (n: number) => `re_parity_${n}`;
const orders = (n: number, count: number) => Array.from({ length: count }, (_, at) => id("ord", n * 100 + at));

/** What Stripe says of a charge, with all that was refunded of it. */
export const chargeOf = (n: number, change: Row = {}): Reply => ({
  body: {
    id: namesOf(n).charge,
    object: "charge",
    payment_intent: namesOf(n).intent,
    amount_refunded: 350,
    disputed: false,
    ...change,
  },
});

/** A refund as Stripe tells of it. `metadata` is what it was made with. */
const refund = (n: number, change: Row = {}, metadata: Row | null = {}) =>
  event("refund.updated", {
    id: madeOf(n),
    object: "refund",
    status: "succeeded",
    charge: namesOf(n).charge,
    payment_intent: namesOf(n).intent,
    amount: 350,
    currency: "usd",
    metadata: metadata && { payment_id: namesOf(n).payment, order_ids: namesOf(n).order, ...metadata },
    ...change,
  });

export const paid = (n: number, page: Row = {}, more: readonly Fact[] = [], created: JsonObject = {}): Known => ({
  events: [factsOf(n).created(created), factsOf(n).captured(), ...more],
  page: { status: "captured", captured_at: then, ...page },
});

/** Refunds that somebody made at Stripe itself. */
export async function unasked(bench: Bench) {
  let n = 8_000;
  const case_ = async (
    name: string,
    outcome: Outcome,
    report: (n: number) => Row,
    known: (n: number) => Known = paid,
    replies: (n: number) => readonly Reply[] = (n) => [chargeOf(n)],
  ) => {
    n += 1;
    await begins(bench, n, known(n));
    await hears(bench, name, n, report(n), outcome, replies(n));
  };
  for (const standing of Object.keys(standings(0))) {
    n += 1;
    await begins(bench, n, { events: [factsOf(n).created(), ...standings(n)[standing]!] });
    const isTaken = ["captured", "refunded in part", "disputed"].includes(standing);
    const outcome: Outcome = isTaken ? "taken" : "handler-failure";
    const total = chargeOf(n, { amount_refunded: standing === "refunded in part" ? 700 : 350 });
    const report = refund(n);
    await hears(bench, `when ${standing}`, n, report, outcome, [total]);
    await hears(bench, `when ${standing}, again`, n, report, isTaken ? "inbox-conflict" : outcome, [total]);
    await hears(bench, `when ${standing}, anew`, n, refund(n), isTaken ? "ignored" : outcome, [total]);
  }
  for (const [name, outcome, change, metadata] of [
    ["all of it, which the total denies", "handler-failure", { amount: 1_550 }, {}],
    ["no orders", "ignored", {}, { order_ids: null }],
    ["another order", "ignored", {}, { order_ids: id("ord", 1) }],
    ["another currency", "ignored", { currency: "eur" }, {}],
    ["no currency", "ignored", { currency: null }, {}],
    ["capitals", "taken", { currency: "USD" }, {}],
    ["no amount", "ignored", { amount: null }, {}],
    ["nothing", "ignored", { amount: 0 }, {}],
    ["orders that are cut short", "ignored", {}, { order_ids_truncated: "true" }],
    ["orders that are not cut short", "taken", {}, { order_ids_truncated: "false" }],
    ["a pending status", "ignored", { status: "pending" }, {}],
    ["a status to be confirmed", "ignored", { status: "requires_action" }, {}],
    ["a failure", "ignored", { status: "failed", failure_reason: "unknown" }, {}],
    ["the name of nobody's payment", "handler-failure", {}, { payment_id: namesOf(1_234).payment }],
  ] as const satisfies readonly (readonly [string, Outcome, Row, Row])[])
    await case_(`with ${name}`, outcome, (n) => refund(n, change, metadata));
  await case_("by its name at Stripe", "taken", (n) => refund(n, {}, { payment_id: null }));
  await case_("without metadata", "ignored", (n) => refund(n, {}, null));
  for (const [name, outcome, change, total] of [
    ["all of it", "taken", { amount: 1_550 }, 1_550],
    ["more than was paid", "handler-failure", { amount: 1_551 }, 1_551],
    ["nobody says the total", "taken", {}, null],
    ["another total", "handler-failure", {}, 351],
  ] as const satisfies readonly (readonly [string, Outcome, Row, number | null])[])
    await case_(
      name,
      outcome,
      (n) => refund(n, change),
      paid,
      (n) => [chargeOf(n, { amount_refunded: total })],
    );
  await case_(
    "it says the total itself",
    "taken",
    (n) => refund(n, { amount_refunded: 350 }),
    paid,
    () => [],
  );
  await case_(
    "of a charge",
    "taken",
    (n) => refund(n, { payment_intent: null }, { payment_id: null }),
    paid,
    (n) => [chargeOf(n, { metadata: { payment_id: namesOf(n).payment } })],
  );
  await case_(
    "Stripe does not know the charge",
    "handler-failure",
    (n) => refund(n),
    paid,
    () => [{ status: 404, body: { error: { type: "invalid_request_error" } } }],
  );
  const two = (n: number) => {
    const ids = orders(n, 2);
    const orderRefundCaps = [
      { orderId: ids[0]!, amount: "2.00" },
      { orderId: ids[1]!, amount: "13.50" },
    ];
    return paid(n, { order_ids: ids }, [], { orderIds: ids, orderRefundCaps });
  };
  for (const [name, outcome, named] of [
    ["both orders", "taken", (n: number) => orders(n, 2)],
    ["both orders, the other way", "taken", (n: number) => orders(n, 2).reverse()],
    ["an order that is named twice", "taken", (n: number) => [orders(n, 2)[1]!, orders(n, 2)[1]!]],
    ["more than an order has left", "handler-failure", (n: number) => [orders(n, 2)[0]!]],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => readonly string[]])[])
    await case_(name, outcome, (n) => refund(n, {}, { order_ids: named(n).join(" , ") }), two);

  // A payment that is known by its Checkout Session is refunded by its payment intent.
  const session = (n: number) => ({
    processorPaymentKind: "checkout-session",
    processorPaymentReference: namesOf(n).session,
  });
  const recorded =
    (attached: (n: number) => JsonObject) =>
    (n: number): Known => ({
      page: null,
      events: [
        factsOf(n).recorded("checkout-session"),
        factsOf(n).attached(attached(n)),
        factsOf(n).created(attached(n)),
        factsOf(n).captured(),
      ],
    });
  for (const [name, outcome, answer] of [
    ["its intent", "taken", (n: number) => ({ payment_intent: namesOf(n).intent })],
    ["another intent", "never", () => ({ payment_intent: "pi_else" })],
    ["no intent", "handler-failure", () => ({ payment_intent: null })],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Row])[])
    await case_(
      `of a session: ${name}`,
      outcome,
      (n) => refund(n),
      recorded(session),
      (n) => [chargeOf(n), { body: { id: namesOf(n).session, object: "checkout.session", ...answer(n) } }],
    );
  await case_(
    "of a session Stripe does not tell of",
    "handler-failure",
    (n) => refund(n),
    recorded(session),
    (n) => [chargeOf(n), { status: 500, body: {} }],
  );
  await case_(
    "of another intent",
    "never",
    (n) => refund(n),
    recorded(() => ({ processorPaymentReference: "pi_else" })),
  );
  await case_(
    "recorded first",
    "taken",
    (n) => refund(n),
    recorded(() => ({})),
  );
  await case_(
    "that Stripe did not name yet",
    "handler-failure",
    (n) => refund(n),
    (n) => ({ page: null, events: [factsOf(n).recorded("saved")] }),
  );
}

export type Reserved = Readonly<{
  /** What of it goes back to the balance. */
  credit?: string;
  orders?: readonly string[];
  created?: JsonObject;
  /** How the payment's request differs, or null where the payment has none. */
  request?: JsonObject | null;
  /** How the refund's own differs, or null where it has none. */
  own?: JsonObject | null;
  /** What was recorded of it since. */
  since?: readonly Fact[];
  /** How the operation differs from one that Stripe took, or null where there is none. */
  operation?: Row | null;
  /** How what waits for it stands. */
  effect?: string;
  page?: Row | null;
}>;

/** A refund of 3.50 that was asked for, with all that is on record of it. */
export async function reserves(bench: Bench, n: number, reserved: Reserved = {}) {
  const { credit, created = {}, request = {}, own = {}, since = [], operation = {}, effect, page = {} } = reserved;
  const names = namesOf(n);
  const ids = reserved.orders ?? [names.order];
  const orderRefundCaps = ids.map((orderId) => ({ orderId, amount: "15.50" }));
  const known = paid(n, {}, [], { orderIds: [...ids], orderRefundCaps, ...created });
  await begins(bench, n, { ...known, page: page && { ...known.page, order_ids: ids, ...page } });
  const whole = { refundId: refundOf(n), orderIds: [...ids], amount: "3.50", requestedAt: then };
  const part = credit === undefined ? {} : { balanceCreditRefundAmount: credit };
  if (request !== null) {
    const asked = factsOf(n).fact("-refund-requested", { ...whole, ...part, ...request });
    await tell(bench, `payments.payment-${names.payment}`, [asked], "payments");
  }
  const paidOutOf = { paymentId: names.payment, currencyCode: "usd", reason: "Parity.", processorName: "stripe" };
  const facts: Fact[] = own === null ? [] : [["payments.refund-requested", { ...whole, ...paidOutOf, ...own }]];
  if (facts.length + since.length > 0)
    await tell(bench, `payments.refund-${refundOf(n)}`, [...facts, ...since], "payments");
  const key = `payments:refund:${refundOf(n)}`;
  const times = { created_at: then, updated_at: then };
  if (operation !== null)
    await add(bench, "payments_provider_operations", {
      operation_key: key,
      provider_name: "stripe",
      operation_kind: "refund-effect",
      account_id: names.account,
      payment_id: names.payment,
      idempotency_key: key,
      provider_object_reference: madeOf(n),
      status: "succeeded",
      completed_at: then,
      creation_protocol: "reserve-before-send",
      ...times,
      ...operation,
    });
  if (effect === undefined) return;
  const waits = {
    order_id: ids[0],
    payment_id: names.payment,
    refund_id: refundOf(n),
    requested_amount: "3.50",
    status: effect,
    failure_message: "Before.",
    attempts: 2,
    ...times,
  };
  await add(bench, "payments_order_cancellation_refund_effects", waits);
  await add(bench, "payments_support_refund_effects", {
    ...waits,
    support_request_id: id("sup", n),
    refund_effect_id: `sre_parity_${n}`,
    resolution_type: "full-refund",
  });
}

const settled = (n: number, change: JsonObject): JsonObject => ({
  refundId: refundOf(n),
  paymentId: namesOf(n).payment,
  orderIds: [namesOf(n).order],
  amount: "3.50",
  currencyCode: "usd",
  reason: "Parity.",
  processorName: "stripe",
  ...change,
});
export const issued = (n: number, processorRefundReference = madeOf(n)): Fact => [
  "payments.refund-issued",
  settled(n, { processorRefundReference, processorStatus: "succeeded", issuedAt: then }),
];
export const failed = (n: number): Fact => [
  "payments.refund-failed",
  settled(n, { processorStatus: "failed", failureCode: null, failureMessage: "It failed.", failedAt: then }),
];

/** What Stripe tells of a refund that was asked for here. */
export const own = (n: number, change: Row = {}, metadata: Row = {}) =>
  refund(n, change, { refund_id: refundOf(n), ...metadata });

/** Refunds that were asked for here, which Stripe paid out. */
export async function asked(bench: Bench) {
  let n = 8_200;
  const case_ = async (
    name: string,
    outcome: Outcome,
    reserved: (n: number) => Reserved = () => ({}),
    report: (n: number) => Row = own,
    total: unknown = 350,
  ) => {
    n += 1;
    await reserves(bench, n, reserved(n));
    const replies = [chargeOf(n, { amount_refunded: total })];
    await hears(bench, name, n, report(n), outcome, replies);
    await hears(bench, `${name}, anew`, n, report(n), outcome === "taken" ? "ignored" : outcome, replies);
  };
  for (const effect of ["processing", "manual-review", "refund-requested", "failed"])
    for (const [status, operation] of [
      ["pending", { status: "pending", completed_at: null }],
      ["parked", { status: "failed", error_message: "Before." }],
      ["sent", {}],
      ["not on record", null],
    ] as const)
      await case_(`${status}, for one that is ${effect}`, "taken", () => ({ effect, operation }));
  const balance = { balanceCreditAmount: "5.50", processorAmount: "10.00" };
  const credited = () => ({ credit: "1.25", created: balance });
  const told = (amount: number) => (n: number) => own(n, { amount });
  await case_("a part of it from a balance", "taken", credited, told(225), 225);
  await case_("all of it, though a part was from a balance", "taken", credited, told(350), 350);
  await case_("less than Stripe's part", "ignored", credited, told(224), 224);
  await case_("a part of it", "ignored", () => ({}), told(349), 349);
  await case_("more than it", "ignored", () => ({}), told(351), 351);
  await case_("another total", "handler-failure", () => ({}), own, 700);

  const many = (n: number) => ({ orders: orders(n, 3) });
  const named =
    (at: readonly number[], metadata: Row = {}) =>
    (n: number) =>
      own(n, {}, { order_ids: at.map((at) => orders(n, 3)[at]!).join(","), ...metadata });
  const short = { order_ids_truncated: "true" };
  for (const [name, outcome, report] of [
    ["all its orders", "taken", named([0, 1, 2])],
    ["another order of them", "ignored", named([1, 0, 2])],
    ["one order less", "ignored", named([0, 1])],
    ["the first of them", "taken", named([0, 1], short)],
    ["all of them, and it says there are more", "taken", named([0, 1, 2], short)],
    ["some that are not the first", "ignored", named([1], short)],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Row])[])
    await case_(name, outcome, many, report);

  await case_("the payment does not know it", "ignored", () => ({ request: null }));
  await case_("only the payment knows it", "ignored", () => ({ own: null }));
  await case_("nobody knows it", "handler-failure", () => ({ request: null, own: null }));
  for (const [name, change] of [
    ["of another payment", { paymentId: id("pay", 1) }],
    ["of another processor", { processorName: "other" }],
    ["in another currency", { currencyCode: "eur" }],
    ["of another amount", { amount: "3.49" }],
    ["for another order", { orderIds: [id("ord", 1)] }],
  ] as const)
    await case_(name, "ignored", () => ({ own: { ...change } as JsonObject }));
  await case_("the payment asked for less", "ignored", () => ({ request: { amount: "3.49" } }));
  await case_("a history of another refund", "handler-failure", () => ({ own: { refundId: id("rfd", 1) } }));
  await case_("a history that begins twice", "handler-failure", (n) => ({
    since: [["payments.refund-requested", { refundId: refundOf(n) }]],
  }));
  await case_("it is issued already", "taken", (n) => ({ since: [issued(n)], effect: "processing" }));
  await case_("it is issued by another name", "ignored", (n) => ({ since: [issued(n, "re_else")] }));
  await case_("it had failed", "taken", (n) => ({ since: [failed(n)], effect: "manual-review" }));
}

/** Refunds that Stripe took and then did not make. */
export async function undone(bench: Bench) {
  let n = 8_300;
  const case_ = async (
    name: string,
    outcome: Outcome,
    reserved: (n: number) => Reserved = () => ({}),
    change: Row = {},
    metadata: Row = {},
  ) => {
    n += 1;
    await reserves(bench, n, reserved(n));
    const report = own(n, { status: "failed", failure_reason: "lost_or_stolen_card", ...change }, metadata);
    await hears(bench, name, n, report, outcome, [chargeOf(n)]);
    const again = outcome === "handler-failure" ? outcome : "inbox-conflict";
    await hears(bench, `${name}, again`, n, report, again, [chargeOf(n)]);
  };
  for (const effect of ["processing", "manual-review", "refund-requested", "failed"])
    await case_(`for one that is ${effect}`, "taken", () => ({ effect }));
  const effect = "refund-requested";
  for (const [status, outcome] of [
    ["failed", "taken"],
    ["canceled", "taken"],
    ["cancelled", "taken"],
    ["pending", "ignored"],
    ["requires_action", "ignored"],
  ] as const)
    for (const failure_reason of ["insufficient_funds", "Some words.", null])
      await case_(`${status} for ${failure_reason}`, outcome, () => ({ effect }), { status, failure_reason });
  const pending = { status: "pending", completed_at: null };
  const forFraud = { operation_kind: "early-fraud-refund", creation_protocol: null };
  await case_("not settled yet", "handler-failure", () => ({ operation: pending }));
  await case_("not settled yet, for a fraud", "handler-failure", () => ({ operation: { ...pending, ...forFraud } }));
  await case_("sent for a fraud", "taken", () => ({ operation: forFraud }));
  await case_("parked already", "ignored", () => ({ operation: { status: "failed" }, effect: "manual-review" }));
  await case_("Stripe made another", "ignored", () => ({ operation: { provider_object_reference: "re_else" } }));
  await case_("no operation", "taken", () => ({ operation: null }));
  await case_("no operation, and it had failed", "ignored", (n) => ({ operation: null, since: [failed(n)] }));
  await case_("sent again after it had failed", "taken", (n) => ({ since: [failed(n)], effect }));
  await case_("issued", "taken", (n) => ({ since: [issued(n)], effect }));
  await case_("issued, with no operation", "taken", (n) => ({ operation: null, since: [issued(n)], effect }));
  await case_("issued by another name", "ignored", (n) => ({ since: [issued(n, "re_else")] }));
  await case_("issued and parked", "ignored", (n) => ({ since: [issued(n)], operation: { status: "failed" } }));
  await case_("a payment without a page", "taken", () => ({ page: null }));
  await case_("a payment with another name at Stripe", "taken", () => ({
    page: { processor_payment_reference: "pi_else" },
  }));
  await case_("nobody knows it", "ignored", () => ({ own: null }));
  await case_("of another payment", "ignored", undefined, {}, { payment_id: id("pay", 1) });
  await case_("of no payment", "taken", undefined, {}, { payment_id: null });
  await case_("of no refund", "ignored", undefined, {}, { refund_id: null });
  await case_("of another processor", "ignored", () => ({ own: { processorName: "other" } }));
  await case_("a history of another refund", "handler-failure", () => ({ own: { refundId: id("rfd", 1) } }));
}

export const warning = (n: number, change: Row = {}) =>
  event("radar.early_fraud_warning.created", {
    id: `issfr_parity_${n}`,
    object: "radar.early_fraud_warning",
    charge: namesOf(n).charge,
    payment_intent: namesOf(n).intent,
    fraud_type: "made_with_stolen_card",
    actionable: true,
    ...change,
  });
export const made = (n: number): Reply => ({ body: { id: madeOf(n), object: "refund", status: "succeeded" } });

/** Stripe warns that a payment was a fraud. What is left of it is given back at once. */
export async function warnings(bench: Bench) {
  let n = 8_500;
  const case_ = async (
    name: string,
    outcome: Outcome,
    known: (n: number) => Known = paid,
    replies: (n: number) => readonly Reply[] = (n) => [chargeOf(n), made(n)],
    report: (n: number) => Row = warning,
  ) => {
    n += 1;
    await begins(bench, n, known(n));
    const first = report(n);
    await hears(bench, name, n, first, outcome, replies(n));
    const again = outcome === "handler-failure" ? outcome : "inbox-conflict";
    // One that is taken in is known before Stripe is asked for more than its charge.
    const asked = outcome === "handler-failure" ? replies(n) : replies(n).slice(0, 1);
    await hears(bench, `${name}, again`, n, first, again, asked);
  };
  const alone = (n: number) => [chargeOf(n)];
  /** Stripe is asked for the payment of an intent that no page has. */
  const named = (n: number) => [chargeOf(n), askedFor(n)];
  await case_("a payment that was captured", "taken");
  // Told anew, it is the same warning and the same refund.
  await hears(bench, "the same warning, anew", n, warning(n), "taken", alone(n));
  const other = warning(n, { id: `issfr_else_parity_${n}` });
  await hears(bench, "another warning", n, other, "handler-failure", alone(n));
  const out = refund(n, { amount: 1_550 }, { refund_id: `rfd_fraud_issfr_parity_${n}` });
  await hears(bench, "it is paid out", n, out, "taken", [chargeOf(n, { amount_refunded: 1_550 })]);
  await hears(bench, "the same warning, once it is paid out", n, warning(n), "taken", alone(n));
  for (const standing of Object.keys(standings(0)))
    await case_(
      `a page without a capture, ${standing}`,
      "taken",
      (n) => ({ events: [factsOf(n).created(), ...standings(n)[standing]!] }),
      alone,
    );
  for (const standing of ["open", "failed", "refunded", "disputed"])
    await case_(
      `a page that says it was captured, ${standing}`,
      "handler-failure",
      (n) => ({ ...paid(n), events: [factsOf(n).created(), ...standings(n)[standing]!] }),
      alone,
    );
  // The bank has decided, and the page does not know of the dispute yet.
  for (const [name, outcome, disputes] of [
    ["won", "taken", [["dp_1", "won", "15.50"]]],
    ["lost all of it", "taken", [["dp_1", "lost", "15.50"]]],
    ["lost some of it", "taken", [["dp_1", "lost", "4.25"]]],
    [
      "won one, and lost another",
      "taken",
      [
        ["dp_1", "won", "3.00"],
        ["dp_2", "lost", "2.00"],
      ],
    ],
    [
      "lost one, and has another",
      "handler-failure",
      [
        ["dp_1", "lost", "3.00"],
        ["dp_2", "updated", "2.00"],
      ],
    ],
  ] as const satisfies readonly (readonly [string, Outcome, readonly (readonly [string, string, string])[]])[])
    await case_(
      `a dispute that its seller ${name}`,
      outcome,
      (n) =>
        paid(
          n,
          {},
          disputes.map(([providerDisputeId, disputeLifecycleState, amount]) => {
            const [, payload] = factsOf(n).disputed();
            const of = { amount, disputeLifecycleState, providerEventId: `evt_${providerDisputeId}_${n}` };
            return factsOf(n).fact("-disputed", { ...payload, ...of, providerDisputeId: `${providerDisputeId}_${n}` });
          }),
        ),
      name === "won" ? undefined : alone,
    );
  const part = (n: number) => [factsOf(n).refunded("3.50")];
  const inPart = { status: "partially-refunded", refunded_amount: "3.50" };
  await case_("some of it was given back", "taken", (n) => paid(n, inPart, part(n)));
  await case_("some was given back, and its page is behind", "handler-failure", (n) => paid(n, {}, part(n)), alone);
  await case_("its page says nothing is left", "taken", (n) => paid(n, { refunded_amount: "15.50" }), alone);
  await case_("it was in dispute", "taken", (n) => paid(n, { disputed_at: then }), alone);
  await case_("the charge is in dispute", "taken", paid, (n) => [chargeOf(n, { disputed: true })]);
  const held = (n: number) =>
    factsOf(n).fact("-refund-requested", {
      refundId: refundOf(n),
      orderIds: [namesOf(n).order],
      amount: "3.50",
      requestedAt: then,
    });
  await case_("some of it is being given back", "handler-failure", (n) => paid(n, {}, [held(n)]), alone);
  const balance = (n: number, balanceCreditAmount: string, processorAmount: string) =>
    paid(n, {}, [], { balanceCreditAmount, processorAmount });
  await case_("some of it was from a balance", "taken", (n) => balance(n, "5.50", "10.00"));
  await case_("all of it was from a balance", "taken", (n) => balance(n, "15.50", "0.00"), alone);
  await case_("no page yet", "handler-failure", (n) => ({ ...paid(n), page: null }), named);
  await case_("nobody's", "handler-failure", () => ({ page: null, events: [] }), named);

  const recorded = (n: number, attached: JsonObject = {}, page: Row | null = null): Known => ({
    page,
    events: [
      factsOf(n).recorded("saved"),
      factsOf(n).attached(attached),
      factsOf(n).created(attached),
      factsOf(n).captured(),
    ],
  });
  const captured = { status: "captured", captured_at: then };
  await case_("recorded first", "taken", (n) => recorded(n, {}, captured));
  await case_("recorded first, without a page", "handler-failure", (n) => recorded(n), named);
  await case_("recorded first, and its page is behind", "handler-failure", (n) => recorded(n, {}, {}), alone);
  const elsewhere = { processorPaymentReference: "pi_else" };
  await case_("recorded first, for another intent", "never", (n) => recorded(n, elsewhere), named);
  const unnamed = (n: number) => ({ page: null, events: [factsOf(n).recorded("saved")] });
  await case_("recorded first, and Stripe did not name it yet", "handler-failure", unnamed, named);
  // Stripe keeps the names of 14 such orders at most.
  for (const count of [2, 20])
    await case_(`${count} orders`, "taken", (n) => {
      const ids = orders(n, count);
      const orderRefundCaps = ids.map((orderId, at) => ({ orderId, amount: at === 0 ? "15.50" : "0.00" }));
      return paid(n, { order_ids: ids }, [], { orderIds: ids, orderRefundCaps });
    });

  for (const [name, change] of [
    ["no kind of fraud", { fraud_type: null }],
    ["nothing to be done", { actionable: false }],
    ["a name with other signs", { id: "--issfr..else--" }],
    ["a charge alone", { payment_intent: null }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await case_(name, "taken", paid, undefined, (n) => warning(n, change));
  await case_(
    "no charge",
    "taken",
    paid,
    () => [],
    (n) => warning(n, { charge: null }),
  );

  // What came of the request is found out later, by the reconciliation of payments and under the same key.
  for (const [name, reply] of [
    ["refuses it", { status: 400, body: { error: { type: "invalid_request_error", code: "charge_disputed" } } }],
    ["is busy", { status: 503, body: {} }],
    ["says nothing", { ends: "unsaid" }],
    ["says half of it", { body: { id: "re_half", status: "succeeded" }, ends: "early" }],
    ["does not name it", { body: { status: "succeeded" } }],
    ["has not made it yet", { body: { id: "re_later", status: "pending" } }],
    ["did not make it", { body: { id: "re_failed", status: "failed", failure_reason: "unknown" } }],
  ] as const satisfies readonly (readonly [string, Reply])[])
    await case_(`Stripe ${name}`, "taken", paid, (n) => [chargeOf(n), reply]);
}

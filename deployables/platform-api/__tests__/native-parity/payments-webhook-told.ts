import type { JsonObject } from "@chase-sets/primitives/json";
import type { Bench } from "./bench";
import { sides } from "./databases";
import { payment } from "./payments-fixtures";
import {
  add,
  askedFor,
  begins,
  canceled,
  everywhere,
  factsOf,
  hears,
  namesOf,
  on,
  processing,
  refused,
  sessionOf,
  standings,
  succeeded,
  then,
  type Known,
  type Row,
} from "./payments-webhook";
import { refusal } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { event, lately, type Outcome } from "./stripe-deliveries";
import { day } from "./times";

const inSessions = { processor_payment_kind: "checkout-session" } as const;
const ofSession = (n: number) => ({ ...inSessions, processor_payment_reference: namesOf(n).session });
const session =
  (kind: string) =>
  (n: number, change: Row = {}) =>
    event(`checkout.session.${kind}`, sessionOf(n, change));

/** Payments that were recorded before Stripe was asked for them, and those of Checkout Sessions. */
export async function creations(bench: Bench) {
  let n = 3_000;
  const case_ = async (
    name: string,
    outcome: Outcome,
    report: (n: number) => Row,
    known: (n: number) => Known,
    replies: (n: number) => readonly Reply[] = () => [],
  ) => {
    n += 1;
    await begins(bench, n, known(n));
    await hears(bench, name, n, report(n), outcome, replies(n));
    await hears(bench, `${name}, anew`, n, report(n), outcome, replies(n));
  };
  const waits = { page: null } as const;
  const asked =
    (branch: string) =>
    (n: number): Known => ({ ...waits, events: [factsOf(n).recorded(branch)] });
  const asks = (n: number) => [askedFor(n)];
  const none = () => [];
  const own = session("completed");

  for (const branch of ["saved", "agentic", "buyer-inline"])
    for (const [name, report, outcome, replies] of [
      ["processing", processing, "taken", none],
      ["succeeded", succeeded, "taken", none],
      ["refused", refused, "taken", asks],
      ["canceled", canceled, "taken", none],
      ["succeeded with another amount", (n: number) => succeeded(n, { amount_received: 1 }), "never", none],
      ["canceled with another amount", (n: number) => canceled(n, { amount: 1 }), "never", none],
      ["a session", own, "ignored", none],
    ] as const)
      await case_(`${branch}: ${name}`, outcome, (n) => report(n), asked(branch), replies);
  for (const [name, report, outcome] of [
    ["completed", own, "taken"],
    ["completed and not paid", (n: number) => own(n, { payment_status: "unpaid" }), "taken"],
    ["paid later", session("async_payment_succeeded"), "taken"],
    ["not paid after all", session("async_payment_failed"), "ignored"],
    ["expired", (n: number) => session("expired")(n, { status: "expired", payment_status: "unpaid" }), "ignored"],
    ["an intent", succeeded, "ignored"],
    ["completed with all of it", (n: number) => own(n, { amount_total: 1_550, currency: "USD" }), "taken"],
    ["completed with another amount", (n: number) => own(n, { amount_total: 1, currency: "usd" }), "never"],
    ["completed in another currency", (n: number) => own(n, { amount_total: 1_550, currency: "eur" }), "never"],
    [
      "completed with another amount and not paid",
      (n: number) => own(n, { amount_total: 1, currency: "usd", payment_status: "unpaid" }),
      "taken",
    ],
    [
      "expired with another amount",
      (n: number) => session("expired")(n, { status: "expired", payment_status: "unpaid", amount_total: 1 }),
      "ignored",
    ],
  ] as const)
    await case_(`a session: ${name}`, outcome, (n) => report(n), asked("checkout-session"));
  await case_("by balance: an intent", "ignored", (n) => succeeded(n), asked("balance"));

  // The other payment has a page and no history.
  for (const [name, change, outcome] of [
    ["another payment", { metadata: { payment_id: payment(1) } }, "never"],
    ["no payment", { metadata: null }, "unknown-event"],
  ] as const)
    await case_(`recorded: ${name}`, outcome, (n) => succeeded(n, change), asked("saved"));
  await case_("recorded: no status", "handler-failure", (n) => succeeded(n, { status: " " }), asked("saved"));
  await case_(
    "recorded: canceled without a status",
    "handler-failure",
    (n) => canceled(n, { status: " " }),
    asked("saved"),
  );
  await case_(
    "recorded: it holds no order",
    "taken",
    (n) => refused(n),
    (n) => ({ ...asked("saved")(n), reservation: null }),
    asks,
  );
  await case_(
    "recorded: a dispute",
    "handler-failure",
    (n) =>
      event("charge.dispute.created", {
        id: `dp_${n}`,
        payment_intent: namesOf(n).intent,
        metadata: { payment_id: payment(n) },
      }),
    asked("saved"),
  );
  const attached =
    (change = {}) =>
    (n: number): Known => ({
      ...waits,
      events: [factsOf(n).recorded("saved"), factsOf(n).attached(change), factsOf(n).created(change)],
    });
  await case_("attached: succeeded", "taken", (n) => succeeded(n), attached());
  await case_("attached: refused", "taken", (n) => refused(n), attached(), asks);
  await case_(
    "attached to another intent",
    "ignored",
    (n) => succeeded(n),
    attached({ processorPaymentReference: "pi_else" }),
  );
  // Only a payment intent that is over ends its payment here. What a session leaves is found out by the reconciliation.
  await case_(
    "attached to a session that expired with another amount",
    "ignored",
    (n) => session("expired")(n, { status: "expired", payment_status: "unpaid", amount_total: 1, currency: "eur" }),
    (n) => attached({ processorPaymentKind: "checkout-session", processorPaymentReference: namesOf(n).session })(n),
  );
  await case_(
    "attached to a session",
    "ignored",
    (n) => succeeded(n),
    attached({ processorPaymentKind: "checkout-session" }),
  );
  await case_(
    "rejected",
    "ignored",
    (n) => succeeded(n),
    (n) => ({
      ...waits,
      events: [factsOf(n).recorded("saved"), factsOf(n).rejected()],
    }),
  );
  await case_(
    "recorded for another processor",
    "ignored",
    (n) => succeeded(n),
    (n) => ({
      ...waits,
      events: [factsOf(n).recorded("saved", { processorName: "other" })],
    }),
  );

  const inSession =
    (standing = "open") =>
    (n: number): Known => ({
      page: ofSession(n),
      events: [
        factsOf(n).created({ processorPaymentKind: "checkout-session", processorPaymentReference: namesOf(n).session }),
        ...standings(n)[standing]!,
      ],
    });
  await case_("in a session: completed", "taken", (n) => own(n), inSession());
  await case_("in a session: completed, by its name", "taken", (n) => own(n, { metadata: {} }), inSession());
  await case_(
    "in a session: completed, not known",
    "handler-failure",
    (n) => own(n, { metadata: {}, id: `cs_else_${n}` }),
    inSession(),
  );
  await case_(
    "in a session: not paid after all",
    "taken",
    (n) => session("async_payment_failed")(n, { payment_intent: namesOf(n).intent }),
    inSession(),
    asks,
  );
  await case_(
    "in a session: not paid, without its intent",
    "taken",
    (n) => session("async_payment_failed")(n),
    inSession(),
  );
  await case_("in a session: expired", "ignored", (n) => session("expired")(n), inSession());
  await case_("in a session: its intent is canceled", "ignored", (n) => canceled(n), inSession());
  await case_("in a session: its intent has succeeded", "taken", (n) => succeeded(n), inSession());
  await case_(
    "a page that does not say what it is",
    "ignored",
    (n) => canceled(n),
    () => ({ page: { processor_payment_kind: null } }),
  );

  /** One that failed, and what else there is of its order. */
  const again = async (
    name: string,
    outcome: Outcome,
    first: (n: number) => Promise<unknown>,
    own: (n: number) => Known = () => ({}),
  ) => {
    n += 1;
    await begins(bench, n, {
      reservation: { status: "failed" },
      events: [factsOf(n).created(), factsOf(n).failed()],
      ...own(n),
    });
    await first(n);
    await hears(bench, `paid after all: ${name}`, n, succeeded(n), outcome);
  };
  const nothing = async () => {};
  /** Another payment of the same buyer, for the same order. */
  const other =
    (standing: string, reservation: Row | null = null) =>
    async (n: number) => {
      const { account, order } = namesOf(n);
      const m = n + 50_000;
      await begins(bench, m, {
        page: { buyer_account_id: account, order_ids: [order], status: standing === "failed" ? "failed" : "captured" },
        events: [factsOf(m).created({ buyerAccountId: account, orderIds: [order] }), ...standings(m)[standing]!],
        reservation: reservation && { buyer_account_id: account, order_ids: [order], ...reservation },
      });
      await everywhere(bench, "UPDATE payments_payment_orders SET order_id = $2 WHERE payment_id = $1", [
        payment(m),
        order,
      ]);
    };
  await again("nothing else", "taken", nothing);
  await again("it still holds its order", "taken", nothing, () => ({ reservation: {} }));
  await again("it held none", "taken", nothing, () => ({ reservation: null }));
  await again("another failed", "taken", other("failed"));
  await again("another was canceled", "taken", other("cancelled"));
  await again("another waits", "never", other("open"));
  await again("another was paid", "never", other("captured"));
  await again("another waits and holds the order", "never", other("open", {}));
  await again("another is about to begin", "never", (n) =>
    add(bench, "payments_payment_creation_reservations", {
      payment_id: payment(n + 50_000),
      buyer_account_id: namesOf(n).account,
      order_set_key: "else",
      order_ids: [namesOf(n).order, "ord_else"],
      status: "active",
      created_at: then,
      updated_at: then,
    }),
  );
  await again("it was never made", "never", nothing, (n) => ({
    events: [factsOf(n).created(), factsOf(n).failed("payment_creation_rejected")],
  }));
  await again("some was paid from a balance", "never", nothing, (n) => ({
    events: [factsOf(n).created({ balanceCreditAmount: "1.00" }), factsOf(n).failed()],
  }));
}

const chargeOf = (n: number, change: Row = {}): Reply => ({
  body: { id: namesOf(n).charge, object: "charge", payment_intent: namesOf(n).intent, disputed: false, ...change },
});
const nobody = (n: number) => chargeOf(n, { payment_intent: null });
const charged = (n: number): Known => ({
  events: [factsOf(n).created(), ...standings(n).captured!],
  page: { captured_at: then },
});

/** What is told of a payment besides its course: that it is in dispute, or looked at, and who bears it. */
export async function asides(bench: Bench) {
  let n = 4_000;
  const begin = async (known: (n: number) => Known = charged) => {
    n += 1;
    await begins(bench, n, known(n));
  };
  const dispute = (kind: string, change: Row = {}) =>
    event(`charge.dispute.${kind}`, {
      id: `dp_parity_${n}`,
      object: "dispute",
      charge: namesOf(n).charge,
      payment_intent: namesOf(n).intent,
      amount: 1_550,
      currency: "usd",
      status: "needs_response",
      reason: "fraudulent",
      evidence_details: { due_by: lately + 7 * 86_400 },
      balance_transactions: [{ fee: 1_500, currency: "usd" }],
      ...change,
    });
  for (const standing of Object.keys(standings(0))) {
    await begin((n) => ({ events: [factsOf(n).created(), ...standings(n)[standing]!] }));
    const isPaid = !["open", "authorized", "failed", "cancelled"].includes(standing);
    await hears(bench, `a dispute when ${standing}`, n, dispute("created"), isPaid ? "taken" : "handler-failure");
  }
  await begin();
  for (const [kind, status] of [
    ["created", "warning_needs_response"],
    ["updated", "under_review"],
    ["updated", "Won"],
    ["closed", "lost"],
    ["closed", "warning_closed"],
    ["closed", null],
    ["updated", null],
  ] as const) {
    const report = dispute(kind, { status });
    await hears(bench, `a dispute ${kind} as ${status}`, n, report, "taken");
    await hears(bench, `a dispute ${kind} as ${status}, again`, n, report, "inbox-conflict");
  }
  for (const [name, change, outcome] of [
    ["no amount", { amount: null }, "taken"],
    ["an amount of nothing", { amount: 0 }, "taken"],
    ["a part", { amount: 5 }, "taken"],
    ["another currency", { currency: "eur" }, "taken"],
    ["no reason", { reason: null }, "taken"],
    ["a reason beside it", { reason: null, outcome: { reason: "general" } }, "taken"],
    ["no charge", { charge: null }, "taken"],
    ["a charge as a whole", { charge: { id: `ch_whole_${n}` } }, "taken"],
    ["no transactions", { balance_transactions: null }, "taken"],
    ["an empty status", { status: " " }, "handler-failure"],
    ["a payment that is named", { metadata: { payment_id: payment(n) }, payment_intent: "pi_else" }, "never"],
    ["no time to answer", { evidence_details: null }, "taken"],
    ["a time as text", { evidence_details: { due_by: ` ${lately} ` } }, "taken"],
    ["a time in words", { evidence_details: { due_by: "2027-01-02" } }, "taken"],
    ["words that are no time", { evidence_details: { due_by: "soon" } }, "taken"],
    ["a time that is none", { evidence_details: { due_by: true } }, "taken"],
    ["a time nobody lives to see", { evidence_details: { due_by: 1e14 } }, "handler-failure"],
  ] as const satisfies readonly (readonly [string, Row, Outcome])[]) {
    await hears(bench, `a dispute with ${name}`, n, dispute("created", change), outcome);
  }
  // What the bank began by asking about can become a dispute after the payment was refunded. Stripe then says that it
  // took nothing, and only that is recorded.
  const told = (n: number, message: string, change: JsonObject = {}) =>
    factsOf(n).fact("-disputed", {
      orderIds: [namesOf(n).order],
      buyerAccountId: namesOf(n).account,
      providerEventId: `evt_${message}_${n}`,
      providerDisputeId: `dp_parity_${n}`,
      amount: "15.50",
      processorStatus: message,
      disputeStatus: "charge.dispute.created",
      disputeMessage: message,
      disputeLifecycleState: "created",
      disputedAt: then,
      ...change,
    });
  const wanted = (n: number, amount: string) =>
    factsOf(n).fact("-refund-requested", {
      refundId: `rfd_parity_${n}`,
      orderIds: [namesOf(n).order],
      amount,
      requestedAt: then,
    });
  const asks = "warning_needs_response";
  const whole = (n: number) => [told(n, asks), factsOf(n).refunded("15.50")];
  const nothing = [{ amount: 0, fee: 0, currency: "usd" }];
  const taken = [...nothing, { amount: -1_550, fee: 1_500, currency: "usd" }];
  for (const [name, history, change, tookNothing] of [
    ["nothing", whole, { balance_transactions: nothing }, true],
    ["nothing, without a transaction", whole, { balance_transactions: [] }, true],
    ["nothing, and is lost", whole, { balance_transactions: nothing, status: "lost" }, true],
    ["the money", whole, { balance_transactions: taken }, false],
    ["it does not say what", whole, { balance_transactions: null }, false],
    ["it does not say how much", whole, {}, false],
    ["nothing, and only asks", whole, { balance_transactions: nothing, status: "warning_under_review" }, false],
    ["nothing before a refund", (n) => [told(n, asks)], { balance_transactions: nothing }, false],
    ["nothing before a refund of all", (n) => [told(n, asks), wanted(n, "15.50")], { balance_transactions: [] }, true],
    [
      "nothing before the rest is refunded",
      (n) => [told(n, asks), factsOf(n).refunded("3.50"), wanted(n, "12.00")],
      { balance_transactions: [] },
      true,
    ],
    [
      "nothing before a refund of a part",
      (n) => [told(n, asks), factsOf(n).refunded("3.50"), wanted(n, "11.99")],
      { balance_transactions: [] },
      false,
    ],
    ["nothing, and never asked", (n) => [factsOf(n).refunded("15.50")], { balance_transactions: nothing }, false],
    [
      "nothing, and asked about another",
      (n) => [told(n, asks, { providerDisputeId: "dp_else" }), factsOf(n).refunded("15.50")],
      { balance_transactions: nothing },
      false,
    ],
    [
      "nothing, and its question came late",
      (n) => [
        factsOf(n).refunded("15.50"),
        told(n, "needs_response", { disputedAt: new Date(Date.parse(then) + 60_000).toISOString() }),
        told(n, asks),
      ],
      { balance_transactions: nothing },
      true,
    ],
  ] as const satisfies readonly (readonly [string, (n: number) => NonNullable<Known["events"]>, Row, boolean])[]) {
    const label = `a dispute for which Stripe took ${name}`;
    await begin((n) => ({ events: [factsOf(n).created(), factsOf(n).captured(), ...history(n)] }));
    await hears(bench, label, n, dispute("updated", change), "taken");
    const { rows } = await on(bench, sides[1]).query<{ said: boolean | null }>(
      `SELECT (payload->>'fundsWithdrawn')::boolean AS said FROM event_store_events
        WHERE stream_id = $1 AND event_type = 'payments.payment-disputed' ORDER BY stream_version DESC LIMIT 1`,
      [`payments.payment-${payment(n)}`],
    );
    const said = rows[0]?.said ?? null;
    bench.compare.note(label, said === (tookNothing ? false : null) ? null : `is recorded as ${said}`);
  }
  const byCharge = { payment_intent: null };
  await begin();
  await hears(bench, "a dispute by its charge", n, dispute("created", byCharge), "taken", [chargeOf(n)]);
  await hears(bench, "a dispute by a charge of nobody", n, dispute("created", byCharge), "handler-failure", [
    nobody(n),
    refusal(404),
  ]);
  await hears(bench, "a dispute by a charge of a payment", n, dispute("created", byCharge), "never", [
    chargeOf(n, { payment_intent: null, metadata: { payment_id: payment(n) } }),
  ]);
  for (const [name, reply] of [
    ["nobody knows", refusal(404)],
    ["Stripe cannot tell of", refusal(500)],
    ["nothing is said of", { ends: "unsaid" }],
    ["is a page", { body: "<html></html>" }],
  ] as const satisfies readonly (readonly [string, Reply])[])
    await hears(bench, `a dispute by a charge that ${name}`, n, dispute("created", byCharge), "handler-failure", [
      reply,
    ]);

  const review = (kind: string, change: Row = {}) =>
    event(`review.${kind}`, {
      id: `prv_parity_${n}`,
      object: "review",
      charge: namesOf(n).charge,
      payment_intent: namesOf(n).intent,
      reason: kind === "opened" ? "rule" : "approved",
      closed_reason: kind === "opened" ? null : "approved",
      ...change,
    });
  for (const standing of ["open", "captured", "cancelled"]) {
    await begin((n) => ({ events: [factsOf(n).created(), ...standings(n)[standing]!] }));
    for (const [name, kind, change] of [
      ["opened", "opened", {}],
      ["opened twice", "opened", {}],
      ["closed", "closed", {}],
      ["closed twice", "closed", {}],
      ["closed otherwise", "closed", { closed_reason: "refunded" }],
      ["opened again", "opened", { reason: null, outcome: { reason: "manual" } }],
      ["closed without a reason", "closed", { closed_reason: null, outcome: { type: "authorized" }, status: "done" }],
      ["closed with a status alone", "closed", { closed_reason: null, status: "done" }],
      ["another, closed", "closed", { id: `prv_other_${n}` }],
      ["opened without its charge", "opened", { id: `prv_third_${n}`, charge: null }],
    ] as const satisfies readonly (readonly [string, string, Row])[])
      await hears(
        bench,
        `a review ${name}, when ${standing}`,
        n,
        review(kind, change),
        "taken",
        name.includes("without its charge") ? [] : [chargeOf(n)],
      );
  }
  await hears(
    bench,
    "a review by its charge",
    n,
    review("opened", { id: `prv_4_${n}`, payment_intent: null }),
    "taken",
    [chargeOf(n)],
  );
  await hears(
    bench,
    "a review by a charge of nobody",
    n,
    review("opened", { payment_intent: null }),
    "handler-failure",
    [nobody(n), refusal(404)],
  );
  await hears(bench, "a review of a charge nobody knows", n, review("opened"), "handler-failure", [refusal(404)]);

  const secure = (n: number, result: unknown, change: Row = {}) =>
    chargeOf(n, {
      payment_method_details: { card: { three_d_secure: { result } } },
      outcome: { risk_level: "elevated" },
      ...change,
    });
  for (const requested of ["any", "automatic", "else", null])
    for (const result of ["authenticated", "attempt_acknowledged", "failed", "not_supported", "else", null]) {
      if (requested !== "any" && result === "not_supported") continue;
      await begin(() => ({}));
      const report = succeeded(n, {
        latest_charge: namesOf(n).charge,
        metadata: { payment_id: payment(n), three_d_secure_requested: requested },
      });
      await hears(bench, `asked for ${requested} and got ${result}`, n, report, "taken", [secure(n, result)]);
      await hears(
        bench,
        `asked for ${requested} and got ${result}, anew`,
        n,
        { ...report, id: `evt_anew_${n}` },
        "taken",
        [secure(n, "failed")],
      );
    }
  for (const [requested, code, replies] of [
    ["any", "payment_intent_authentication_failure", 0],
    ["automatic", "authentication_required", 0],
    ["any", "card_declined", 1],
    [null, "authentication_required", 1],
  ] as const) {
    await begin(() => ({}));
    const report = refused(n, {
      last_payment_error: { code },
      metadata: { payment_id: payment(n), three_d_secure_requested: requested },
      outcome: { risk_level: "highest" },
    });
    await hears(
      bench,
      `asked for ${requested} and refused as ${code}`,
      n,
      report,
      "taken",
      replies ? [askedFor(n)] : [],
    );
  }
}

const methodOf = (n: number, change: Row = {}): Reply => ({
  body: {
    id: namesOf(n).method,
    object: "payment_method",
    type: "card",
    customer: namesOf(n).customer,
    allow_redisplay: "always",
    card: { brand: "visa", last4: "4242", fingerprint: `fp_parity_${n}` },
    ...change,
  },
});
const setupOf = (n: number, change: Row = {}): Reply => ({
  body: {
    id: namesOf(n).setup,
    object: "setup_intent",
    status: "succeeded",
    payment_method: namesOf(n).method,
    ...change,
  },
});
const known = (n: number, change: Row = {}): Row => ({
  instrument_id: `sci_pm_parity_${n}`,
  account_id: namesOf(n).account,
  payment_method_category: "card",
  provider: "stripe",
  provider_customer_reference: namesOf(n).customer,
  provider_reference: namesOf(n).method,
  display_label: "Visa ending in 1111",
  confirmation_experience: "off-session-token",
  readiness: "ready",
  is_default: true,
  created_at: then,
  updated_at: then,
  ...change,
});
const keep = (bench: Bench, n: number, change: Row = {}) =>
  add(bench, "payments_saved_checkout_instruments", known(n, change));
const grant = "agr_parity";

/** Payment methods that a buyer saves, or has no more. */
export async function methods(bench: Bench) {
  let n = 5_000;
  const began = (n: number, change: Row = {}) =>
    add(bench, "payments_saved_checkout_setup_sessions", {
      setup_reference_id: `setup_parity_${n}`,
      account_id: namesOf(n).account,
      provider: "stripe",
      provider_customer_reference: `cus_before_${n}`,
      processor_setup_reference: namesOf(n).session,
      processor_status: "open",
      consent_id: `consent_${n}`,
      consent_text: "Save it.",
      created_at: then,
      updated_at: then,
      ...change,
    });
  const setUp = (n: number, change: Row = {}) =>
    event(
      "checkout.session.completed",
      sessionOf(n, {
        mode: "setup",
        setup_intent: namesOf(n).setup,
        metadata: null,
        payment_status: "no_payment_required",
        ...change,
      }),
    );
  const case_ = async (
    name: string,
    outcome: Outcome,
    replies: (n: number) => readonly Reply[],
    first: (n: number) => Promise<unknown> = async () => {},
    change: Row = {},
  ) => {
    n += 1;
    await began(n, change);
    await first(n);
    const report = setUp(n);
    await hears(bench, name, n, report, outcome, replies(n));
    return report;
  };
  const both =
    (change: Row = {}) =>
    (n: number) => [setupOf(n), methodOf(n, change)];

  const report = await case_("a first method", "taken", both());
  await hears(bench, "a first method, again", n, report, "inbox-conflict", both()(n));
  await hears(bench, "a first method, anew", n, setUp(n), "taken", both()(n));
  for (const [name, change] of [
    ["a bank account", { type: "us_bank_account", us_bank_account: { bank_name: "Parity Bank", last4: "6789" } }],
    ["a bank account without a name", { type: "us_bank_account", us_bank_account: { last4: "6789" } }],
    ["Link", { type: "link" }],
    ["a card in a wallet", { card: { brand: "visa", last4: "1881", wallet: { type: "apple_pay" } } }],
    ["a card that says little", { card: {}, allow_redisplay: null }],
    ["a brand of several words", { card: { brand: "cartes_bancaires", last4: "1" } }],
    ["a customer as a whole", { customer: { id: "cus_whole" } }],
    ["nobody's method", { customer: null }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await case_(name, "taken", both(change));
  await case_("a kind that is not kept", "taken", both({ type: "cashapp" }));
  await case_("a setup that has not succeeded", "taken", (n) => [setupOf(n, { status: "processing" })]);
  await case_("a setup without a method", "taken", (n) => [setupOf(n, { payment_method: null })]);
  await case_("a setup nobody knows at Stripe", "handler-failure", () => [refusal(404)]);
  await case_("a method nobody knows at Stripe", "handler-failure", (n) => [setupOf(n), refusal(404)]);
  await case_("a method that says nothing", "handler-failure", (n) => [setupOf(n), { ends: "unsaid" }]);
  await case_("a method without a name", "handler-failure", both({ id: " " }));

  const second =
    (change: Row = {}) =>
    (n: number) =>
      keep(bench, n, { instrument_id: `sci_other_${n}`, provider_reference: `pm_other_${n}`, ...change });
  await case_("a second method", "taken", both(), second());
  await case_(
    "a second method, and the first was removed",
    "taken",
    both(),
    second({ readiness: "removed", is_default: false }),
  );
  await case_("one that is known and is the default", "taken", both(), (n) =>
    keep(bench, n, { instrument_id: `sci_old_${n}` }),
  );
  await case_("one that is known among others", "taken", both(), async (n) => {
    await second()(n);
    await keep(bench, n, { is_default: false });
  });
  await case_("one that was removed", "taken", both(), (n) =>
    keep(bench, n, { readiness: "removed", removed_at: then, is_default: false }),
  );
  await case_("one that was somebody else's", "taken", both(), (n) =>
    keep(bench, n, { account_id: namesOf(n + 50_000).account }),
  );

  const revoked = (n: number) =>
    add(bench, "payments_revoked_agent_grants", {
      account_id: namesOf(n).account,
      agent_grant_id: grant,
      revoked_at: new Date(Date.now() - day / 2).toISOString(),
    });
  const under = { agent_grant_id: grant };
  await case_("saved for an agent", "taken", both(), undefined, under);
  const detached = (n: number) => methodOf(n, { customer: null });
  const all =
    (...more: ((n: number) => Reply)[]) =>
    (n: number) => [...both()(n), ...more.map((reply) => reply(n))];
  await case_(
    "for an agent who may no more",
    "taken",
    all((n) => methodOf(n), detached),
    revoked,
    under,
  );
  await hears(bench, "for an agent who may no more, anew", n, setUp(n), "taken", both()(n));
  await case_("that is detached already", "taken", all(detached), revoked, under);
  await case_(
    "that was known",
    "taken",
    all((n) => methodOf(n), detached),
    async (n) => {
      await revoked(n);
      await keep(bench, n, { instrument_id: `sci_old_${n}` });
    },
    under,
  );
  await case_(
    "that was known for the agent",
    "taken",
    all((n) => methodOf(n), detached),
    async (n) => {
      await revoked(n);
      await keep(bench, n, under);
    },
  );
  await case_(
    "Stripe does not know it",
    "taken",
    all(() => refusal(404)),
    revoked,
    under,
  );
  await case_(
    "Stripe cannot tell of it",
    "taken",
    all(() => refusal(500)),
    revoked,
    under,
  );
  await case_(
    "Stripe does not detach it",
    "taken",
    all(
      (n) => methodOf(n),
      () => refusal(500),
    ),
    revoked,
    under,
  );
  await case_(
    "nobody says whether it is detached",
    "taken",
    all(
      (n) => methodOf(n),
      () => ({ ends: "unsaid" }),
    ),
    revoked,
    under,
  );
  await case_(
    "somebody detaches it",
    "taken",
    both(),
    async (n) => {
      await revoked(n);
      await add(bench, "payments_work_claims", {
        work_kind: "payment-webhook-effect",
        entity_id: `payments:revoked-grant-detach:${namesOf(n).method}`,
        owner_id: "parity",
        claim_expires_at: new Date(Date.now() + day).toISOString(),
        attempts: 1,
        updated_at: then,
      });
    },
    under,
  );

  n += 1;
  await hears(bench, "a setup nobody began", n, setUp(n), "handler-failure", both()(n));
  const byIntent = { processor_setup_reference: "" };
  const intent = (kind: string, change: Row = {}) =>
    event(`setup_intent.${kind}`, { id: namesOf(n).setup, status: kind, ...change });
  for (const [name, report, replies] of [
    ["succeeded", () => intent("succeeded"), both()],
    ["failed", () => intent("setup_failed", { last_payment_error: { code: "else" } }), () => []],
  ] as const) {
    n += 1;
    await hears(bench, `a setup intent ${name}, of nobody`, n, report(), "handler-failure", replies(n));
    await began(n, { ...byIntent, processor_setup_reference: namesOf(n).setup });
    await hears(bench, `a setup intent ${name}`, n, report(), "taken", replies(n));
  }
  for (const kind of ["expired", "async_payment_failed"]) {
    n += 1;
    await began(n);
    const report = event(
      `checkout.session.${kind}`,
      sessionOf(n, { mode: "setup", status: null, payment_status: "no_payment_required" }),
    );
    await hears(bench, `a setup that is ${kind}`, n, report, "taken");
  }

  const gone = (change: Row = {}) =>
    event("payment_method.detached", { ...(methodOf(n).body as Row), customer: null, ...change });
  n += 1;
  await hears(bench, "a method nobody has is detached", n, gone(), "ignored");
  await keep(bench, n);
  await second()(n);
  const left = gone();
  await hears(bench, "a method is detached", n, left, "taken");
  await hears(bench, "a method is detached, again", n, left, "inbox-conflict");
  await hears(bench, "a method is detached, anew", n, gone({ card: null }), "taken");
  await hears(bench, "a method of no kind is detached", n, gone({ type: null }), "taken");

  const paid = (n: number, change: Row = {}) =>
    succeeded(n, { metadata: { payment_id: payment(n), saved_payment_consent_id: `consent_${n}`, ...change } });
  const asked = (n: number, change: Row = {}) => [
    askedFor(n, { payment_method: namesOf(n).method }),
    methodOf(n, change),
  ];
  const buys = async (
    name: string,
    change: Row,
    replies: (n: number) => readonly Reply[],
    first?: (n: number) => Promise<unknown>,
  ) => {
    n += 1;
    await begins(bench, n);
    await first?.(n);
    await hears(bench, `paid, and ${name}`, n, paid(n, change), "taken", replies(n));
  };
  const customer = (n: number) =>
    add(bench, "payments_provider_customers", {
      account_id: namesOf(n).account,
      provider: "stripe",
      provider_customer_reference: `cus_kept_${n}`,
    });
  await buys("kept", {}, asked);
  await buys("kept with words", { saved_payment_consent_text: " Yes. " }, asked);
  await buys("kept beside others", {}, asked, second());
  await buys("of a customer on record", {}, (n) => asked(n, { customer: null }), customer);
  await buys("of nobody", {}, (n) => asked(n, { customer: null }));
  await buys("without a method", {}, (n) => [askedFor(n)]);
  await buys("not kept", { saved_payment_consent_id: " " }, () => []);
  await buys("for an agent who may no more", {}, asked, async (n) => {
    await revoked(n);
    await keep(bench, n, under);
  });
  n += 1;
  await begins(bench, n, { events: [factsOf(n).created(), factsOf(n).cancelled()] });
  await hears(bench, "paid when canceled, and nothing is kept", n, paid(n), "never", asked(n));
}

/** A card that is declined is counted, whoever pays with it, and once for each delivery. */
export async function declines(bench: Bench) {
  let n = 6_000;
  const counted = async (name: string) => {
    await bench.compare.rows(
      `${name}: counters`,
      (side) => on(bench, side),
      `SELECT jsonb_build_object('of', fingerprint_digest, 'count', decline_count,
          'isOver', reset_at BETWEEN now() + interval '55 minutes' AND now() + interval '1 hour')::text AS row
        FROM payments_card_decline_counters ORDER BY fingerprint_digest`,
    );
    await bench.compare.rows(
      `${name}: receipts`,
      (side) => on(bench, side),
      "SELECT to_jsonb(row)::text AS row FROM payments_card_decline_events row ORDER BY event_id",
    );
  };
  const by =
    (card: unknown, change: Row = {}) =>
    (n: number) => [
      askedFor(n, { payment_method: namesOf(n).method }),
      methodOf(n, { card: { fingerprint: card }, ...change }),
    ];
  const case_ = async (
    name: string,
    replies: (n: number) => readonly Reply[],
    outcome: Outcome = "taken",
    known: Known = {},
  ) => {
    n += 1;
    await begins(bench, n, known);
    const report = refused(n);
    await hears(bench, name, n, report, outcome, replies(n));
    await counted(name);
    return report;
  };
  for (let times = 1; times <= 7; times += 1) await case_(`declined ${times} times`, by("fp_same"));
  const report = await case_("another card", by("fp_else"));
  await hears(bench, "another card, again", n, report, "inbox-conflict", by("fp_else")(n));
  await counted("another card, again");
  await hears(bench, "the same delivery of a third card", n, report, "handler-failure", by("fp_third")(n));
  await counted("the same delivery of a third card");
  const early = await case_("a payment nobody has yet", by(" fp_early "), "handler-failure", {
    page: null,
    events: [],
    reservation: null,
  });
  await begins(bench, n);
  await hears(bench, "a payment somebody has now", n, early, "taken", by(" fp_early ")(n));
  await counted("a payment somebody has now");
  await case_("a bank account", by("fp_bank", { type: "us_bank_account" }));
  await case_("a card without a print", by(null));
  await case_("a card with an empty print", by("  "));
  await case_("a kind that is not kept", by("fp_cash", { type: "cashapp" }));
  await everywhere(bench, "UPDATE payments_card_decline_counters SET reset_at = $1", [then]);
  await case_("declined after its hour", by("fp_same"));
  const { rows } = await on(bench, sides[1]).query<{ count: number }>(
    "SELECT decline_count AS count FROM payments_card_decline_counters",
  );
  const is = rows.map(({ count }) => count).join();
  bench.compare.note("declined after its hour", is === "1" ? null : `counts ${is}`);
  const said = bench.hosts.logs().includes("payments.card-decline.fingerprint");
  bench.compare.note("a card that was declined too often", said ? null : "is not logged");
  for (const card of ["fp_same", "fp_else"])
    bench.compare.note("what is logged", bench.hosts.logs().includes(card) ? "names a card" : null);
  stripeOf(bench).answers([]);
}

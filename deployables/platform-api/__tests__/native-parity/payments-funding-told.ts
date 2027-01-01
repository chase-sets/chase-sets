import { taking } from "./added-money";
import { atOnce, type Bench, type Subject } from "./bench";
import { accounts } from "./callers";
import { sides, type Side } from "./databases";
import { under } from "./environment";
import {
  atStripe,
  begun,
  cancelled,
  claimed,
  does,
  fact,
  fundingOf,
  gaps,
  intentOf,
  made,
  paid,
  paymentsAdds,
  quoteOf,
  quoted,
  ready,
  records,
  refundOf,
  returning,
  streamOf,
  type Fact,
  type Quote,
} from "./payments-funding";
import { byBank, debited, debitOf, isCounted, refusedBy, underWay } from "./payments-funding-bank";
import { arrives, operationOf, refundAt } from "./payments-funding-refunds";
import { add, delivery, on, paymentsHears, then, type Row } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { event, outcomeOf, statusOf, type Outcome } from "./stripe-deliveries";
import { ago, day } from "./times";
import { deaths, times, writesIn } from "./writes";

const settlement = writesIn("settlement");
const payments = writesIn("payments");

/** What Stripe tells of money that is added to a balance, and what is done about its refunds. */
export const paymentsHearsOfFundings: Subject = {
  ...paymentsAdds,
  grants: {
    ...paymentsAdds.grants,
    payments: [...(paymentsAdds.grants.payments ?? []), ...(paymentsHears.grants.payments ?? [])],
  },
};

const charge = (n: number, change: Row = {}): Reply => ({
  body: {
    id: `ch_fund_${n}`,
    object: "charge",
    amount: 2_089,
    amount_refunded: 0,
    refunded: false,
    disputed: false,
    payment_intent: intentOf(n),
    metadata: { payment_id: fundingOf(n) },
    ...change,
  },
});
type Says = Readonly<{ charge?: Row; refund?: string | Reply; intent?: Row }>;
/** What Stripe says to whatever is asked of the payment `n`. */
const says =
  (n: number, quote: Quote, { charge: held, refund, intent }: Says = {}) =>
  (path: string): Reply => {
    if (path.startsWith("/v1/charges/")) return charge(n, held);
    if (path.startsWith("/v1/refunds"))
      return typeof refund === "object" ? refund : { body: refundAt(n, refund ?? "succeeded") };
    return { body: atStripe(n, quote, "succeeded", { payment_method: null, ...intent }) };
  };

const inbox = (bench: Bench, name: string) =>
  bench.compare.rows(
    `${name}: inbox`,
    (side: Side) => on(bench, side),
    "SELECT to_jsonb(row)::text AS row FROM payments_provider_webhook_events row ORDER BY provider_event_id",
  );

/** Both sides take in a report to the same end, ask Stripe the same, and store the same of the money and the wallets. */
async function hears(
  bench: Bench,
  name: string,
  report: Row,
  outcome: Outcome,
  answers: (path: string) => Reply = () => ({ status: 500 }),
) {
  const { native } = await does(bench, name, statusOf(outcome), delivery(report), [], { says: answers });
  const is = outcomeOf(native.text);
  bench.compare.note(name, is === outcome ? null : `is ${is}, not ${outcome}`);
  await inbox(bench, name);
}

/** It counts against its account's limit from when it was asked for. */
const reserves = (bench: Bench, n: number, change: Row = {}) =>
  add(bench, "payments_wallet_funding_creation_reservations", {
    funding_id: fundingOf(n),
    account_id: accounts.owner,
    requested_amount: "20.00",
    created_at: then,
    ...change,
  });
/** Its page, by which it is found under its name at Stripe. */
const page = (bench: Bench, n: number) =>
  add(bench, "payments_wallet_funding_pages", {
    funding_id: fundingOf(n),
    account_id: accounts.owner,
    state: JSON.stringify({ fundingId: fundingOf(n) }),
    status: "pending-confirmation",
    processor_payment_reference: intentOf(n),
    last_stream_version: 3,
    updated_at: then,
  });

const reports = {
  processing: "payment_intent.processing",
  succeeded: "payment_intent.succeeded",
  requires_payment_method: "payment_intent.payment_failed",
  canceled: "payment_intent.canceled",
} as const;
type Status = keyof typeof reports;
const told = (n: number, quote: Quote, status: Status, change: Row = {}) => {
  const declined = { last_payment_error: { code: "card_declined", message: "Declined.", type: "card_error" } };
  return event(
    reports[status],
    atStripe(n, quote, status, { ...(status === "requires_payment_method" ? declined : {}), ...change }),
  );
};
const failed = () => fact("failed", { occurredAt: then, reason: "provider_failed" });

/** Every report of how the payment went, whatever is on record of it. */
export async function course(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  let n = 7_000;
  const standings: Readonly<Record<string, (n: number) => readonly Fact[]>> = {
    "only quoted": (n) => [quoted(n, quote)],
    "that was asked for": (n) => [quoted(n, quote), claimed()],
    "that waits": (n) => begun(n, quote),
    "that is on its way": (n) => [...begun(n, quote), fact("authorized", { occurredAt: then })],
    "that was paid": (n) => [...begun(n, quote), paid()],
    "that was canceled": (n) => [...begun(n, quote), cancelled()],
    "that failed": (n) => [...begun(n, quote), failed()],
    "that failed unasked": (n) => [quoted(n, quote), failed()],
  };
  for (const [standing, events] of Object.entries(standings))
    for (const status of Object.keys(reports) as Status[]) {
      n += 1;
      await records(bench, n, events(n));
      await reserves(bench, n);
      const name = `money ${standing}, ${status}`;
      const report = told(n, quote, status);
      await hears(bench, name, report, "taken", says(n, quote));
      await hears(bench, `${name}, again`, report, "inbox-conflict", says(n, quote));
      await hears(bench, `${name}, told anew`, told(n, quote, status), "taken", says(n, quote));
    }

  // What the charge says of money that went back, before and after the capture is on record.
  for (const [what, held] of [
    ["all given back", { amount_refunded: 2_089, refunded: true }],
    ["given back in part", { amount_refunded: 500 }],
    ["in dispute", { disputed: true }],
  ] as const)
    for (const isPaid of [false, true]) {
      n += 1;
      await records(bench, n, [...begun(n, quote), ...(isPaid ? [paid()] : [])]);
      await reserves(bench, n);
      const name = `money that ${isPaid ? "was paid" : "waits"}, ${what}`;
      await hears(bench, name, told(n, quote, "succeeded"), "taken", says(n, quote, { charge: held }));
    }

  // Other money than was asked for is taken in and recorded nowhere, unless the capture is on record.
  for (const [what, status, change] of [
    ["paid with another amount", "succeeded", { amount_received: 1 }],
    ["paid with nothing", "succeeded", { amount_received: 0 }],
    ["paid in another currency", "succeeded", { currency: "eur" }],
    ["paid without an amount", "succeeded", { amount_received: null }],
    ["canceled with another amount", "canceled", { amount: 1 }],
    ["canceled with no money", "canceled", { amount: 0 }],
    ["canceled in another currency", "canceled", { currency: "eur" }],
  ] as const satisfies readonly (readonly [string, Status, Row])[])
    for (const isPaid of [false, true]) {
      n += 1;
      await records(bench, n, [...begun(n, quote), ...(isPaid ? [paid()] : [])]);
      await reserves(bench, n);
      const name = `money that ${isPaid ? "was paid" : "waits"}, ${what}`;
      await hears(bench, name, told(n, quote, status, change), "taken", says(n, quote));
    }

  // Whose it is, and what is on record under that name.
  const unnamed = { metadata: null };
  for (const [what, outcome, events, hasPage, change] of [
    ["found by its name at Stripe", "taken", (n: number) => begun(n, quote), true, unnamed],
    ["that names a payment too", "taken", (n: number) => begun(n, quote), true, { metadata: { payment_id: "pay_1" } }],
    ["with another name at Stripe", "handler-failure", (n: number) => [quoted(n, quote), made(n, "pi_else")], true, {}],
    ["that nobody asked for", "handler-failure", () => [], false, {}],
    ["without a quote", "handler-failure", (n: number) => [made(n)], false, {}],
    ["of another", "handler-failure", (n: number) => [quoted(n + 500, quote), made(n)], false, {}],
    ["with an unknown event", "handler-failure", (n: number) => [...begun(n, quote), fact("noted", {})], false, {}],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => readonly Fact[], boolean, Row])[]) {
    n += 1;
    if (events(n).length > 0) await records(bench, n, events(n));
    if (hasPage) await page(bench, n);
    const report = told(n, quote, "succeeded", change);
    await hears(bench, `money ${what}`, report, outcome, says(n, quote));
  }
}

/** Every report of a debit. One that failed is closed at Stripe once that is on record. */
export async function debits(bench: Bench) {
  await ready(bench);
  await taking(bench, ["card", "bank-account"]);
  const quote = await debitOf(bench);
  let n = 7_600;
  const byHand = { payment_method_category: "bank-account" };
  const standings: Readonly<Record<string, (n: number) => readonly Fact[]>> = {
    "that was asked for": (n) => [quoted(n, quote, byBank), claimed()],
    "that waits": (n) => debited(n, quote),
    "that is under way": (n) => [...debited(n, quote), underWay()],
    "that was paid": (n) => [...debited(n, quote), paid()],
    "that was refused": (n) => [...debited(n, quote), refusedBy("insufficient-funds")],
    "that was cancelled": (n) => [...debited(n, quote), refusedBy("debit-refused"), cancelled()],
    "that was given up": (n) => [quoted(n, quote, byBank), claimed(), refusedBy("never_created")],
  };
  /** Stripe has it as the report says, and cancels it when it is asked to. */
  const has =
    (n: number, status: Status, change: Row, ends: Reply = { body: atStripe(n, quote, "canceled") }) =>
    (path: string): Reply =>
      path.endsWith("/cancel") ? ends : says(n, quote, { intent: { ...atStripe(n, quote, status, change) } })(path);
  const why = (code: string) => ({
    last_payment_error: { code, message: "2 Market St", type: "invalid_request_error" },
  });
  for (const [standing, events] of Object.entries(standings))
    for (const status of Object.keys(reports) as Status[]) {
      n += 1;
      await records(bench, n, events(n));
      await reserves(bench, n, { ...byHand, released: standing === "that was given up" });
      const change = status === "requires_payment_method" ? why("insufficient_funds") : {};
      const name = `a debit ${standing}, ${status}`;
      const report = told(n, quote, status, change);
      await hears(bench, name, report, "taken", has(n, status, change));
      await hears(bench, `${name}, again`, report, "inbox-conflict", has(n, status, change));
      await hears(bench, `${name}, told anew`, told(n, quote, status, change), "taken", has(n, status, change));
    }

  const unpaid = "requires_payment_method";
  const broke = why("insufficient_funds");
  for (const [what, code] of [
    ["a closed account", "account_closed"],
    ["an account that cannot be used", "bank_account_unusable"],
    ["no account", "no_account"],
    ["anything else", "debit_not_authorized"],
  ] as const) {
    n += 1;
    await records(bench, n, debited(n, quote));
    await reserves(bench, n, byHand);
    await hears(
      bench,
      `a debit that failed for ${what}`,
      told(n, quote, unpaid, why(code)),
      "taken",
      has(n, unpaid, why(code)),
    );
  }
  // Until Stripe has cancelled it, it may still be paid.
  for (const [what, ends, counted, now = unpaid, then] of [
    ["a failure of Stripe's", { status: 500 }, true],
    ["a refusal", { status: 400, body: { error: { type: "invalid_request_error", message: "2 Market St" } } }, true],
    ["no answer", { ends: "unsaid" }, true],
    ["one that is tried again", { status: 500 }, true, unpaid, "processing"],
    ["one that is under way by then", { status: 500 }, true, "processing"],
    ["one that is paid by then", { status: 500 }, true, "succeeded"],
    ["one that is canceled by then", { status: 500 }, false, "canceled"],
  ] as const satisfies readonly (readonly [string, Reply, boolean, Status?, Status?])[]) {
    n += 1;
    await records(bench, n, debited(n, quote));
    await reserves(bench, n, byHand);
    const name = `a debit that failed, and ${what}`;
    const answer = then ? { body: atStripe(n, quote, then) } : ends;
    await hears(bench, name, told(n, quote, unpaid, broke), "taken", has(n, now, now === unpaid ? broke : {}, answer));
    await isCounted(bench, name, n, counted);
  }

  // A bank can take one back long after it was paid. However often that is told, it is lost once.
  for (const [what, paidAt] of [
    ["soon", ago(day)],
    ["after weeks", ago(50 * day)],
  ] as const) {
    n += 1;
    await records(bench, n, [...debited(n, quote), underWay(), fact("captured", { occurredAt: paidAt })]);
    await page(bench, n);
    const name = `a debit the bank took back ${what}`;
    const returned = () =>
      event("charge.dispute.closed", {
        id: `dp_fund_${n}`,
        object: "dispute",
        charge: `ch_fund_${n}`,
        payment_intent: intentOf(n),
        amount: Math.round(Number(quote.processor_amount) * 100),
        currency: "usd",
        status: "lost",
        reason: "insufficient_funds",
        balance_transactions: [{ fee: 400, currency: "usd" }],
      });
    const first = returned();
    await hears(bench, name, first, "taken", says(n, quote));
    await hears(bench, `${name}, again`, first, "inbox-conflict", says(n, quote));
    await hears(bench, `${name}, told anew`, returned(), "taken", says(n, quote));
    const { rows } = await on(bench, "native").query<{ lost: number }>(
      "SELECT count(*)::int AS lost FROM event_store_events WHERE stream_id = $1 AND event_type = $2",
      [streamOf(n), "payments.wallet-funding-dispute-recorded"],
    );
    bench.compare.note(name, rows[0]!.lost === 1 ? null : `it is lost ${rows[0]!.lost} times`);
  }
  await taking(bench, null);
}

const warned = (n: number, change: Row = {}) =>
  event("radar.early_fraud_warning.created", {
    id: `issfr_fund_${n}`,
    object: "radar.early_fraud_warning",
    actionable: true,
    charge: `ch_fund_${n}`,
    payment_intent: intentOf(n),
    fraud_type: "made_with_stolen_card",
    ...change,
  });
const reviewed = (n: number, kind: "opened" | "closed") =>
  event(`review.${kind}`, {
    id: `prv_fund_${n}`,
    object: "review",
    charge: `ch_fund_${n}`,
    payment_intent: intentOf(n),
    reason: "rule",
    open: kind === "opened",
  });

/** Warnings and reviews, by whoever knows whose they are. */
export async function warnings(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  let n = 7_200;
  for (const [what, hasPage, change] of [
    ["on its page", true, { metadata: null }],
    ["that only its charge names", false, {}],
    ["that only Stripe's intent names", false, { metadata: null }],
  ] as const) {
    n += 1;
    await arrives(bench, n, quote);
    if (hasPage) await page(bench, n);
    const answers = says(n, quote, { charge: change });
    const first = warned(n);
    for (const [name, report, outcome] of [
      ["a warning", first, "taken"],
      ["a warning, again", first, "inbox-conflict"],
      ["a warning, told anew", warned(n), "taken"],
      ["another warning", warned(n, { id: `issfr_else_${n}` }), "taken"],
      ["a review", reviewed(n, "opened"), "taken"],
      ["its end", reviewed(n, "closed"), "taken"],
    ] as const)
      await hears(bench, `${name} of money ${what}`, report, outcome, answers);
  }
  n += 1;
  const nobodys = says(n, quote, { charge: { metadata: null }, intent: { metadata: null } });
  await hears(bench, "a warning of nobody's money", warned(n), "handler-failure", nobodys);
}

const refundTold = (n: number, status: string | null, change: Row = {}) =>
  event("refund.updated", refundAt(n, status, { charge: null, ...change }));
const stands = async (bench: Bench, name: string, n: number, right: string | undefined) => {
  const is = (await operationOf(bench, n))?.status;
  bench.compare.note(name, is === right ? null : `stands as ${is}, not ${right}`);
};

/** Refunds that were asked for, from what Stripe first said to what it reports since. */
export async function refunds(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  let n = 7_300;
  const lost: Reply = { status: 500, body: {} };
  /** What Stripe reports, how it stands when it is asked, and how our refund stands then. */
  type Step = readonly [status: string, right: string, isNow?: string];
  for (const [name, first, steps] of [
    [
      "on its way",
      "pending",
      [
        ["pending", "pending"],
        ["succeeded", "committed"],
        ["pending", "committed"],
      ],
    ],
    [
      "on its way, then failed",
      "pending",
      [
        ["failed", "released"],
        ["failed", "released"],
      ],
    ],
    ["on its way, then canceled", "pending", [["canceled", "released"]]],
    [
      "that waits for something",
      "pending",
      [
        ["requires_action", "unknown"],
        ["succeeded", "committed"],
      ],
    ],
    ["whose answer was lost", lost, [["succeeded", "committed"]]],
    ["whose answer was lost, then failed", lost, [["failed", "released"]]],
    [
      "paid, then failed",
      "succeeded",
      [
        ["failed", "credited"],
        ["failed", "credited"],
      ],
    ],
    ["paid, then canceled", "succeeded", [["canceled", "credited"]]],
    [
      "that failed and is reported paid late",
      "failed",
      [
        ["succeeded", "released", "failed"],
        ["succeeded", "released", "failed"],
      ],
    ],
    ["that failed and is paid after all", "failed", [["succeeded", "released", "succeeded"]]],
    ["that failed and nobody can say", "failed", [["succeeded", "released", "pending"]]],
    [
      "that came back and is reported paid late",
      "succeeded",
      [
        ["failed", "credited"],
        ["succeeded", "credited", "failed"],
      ],
    ],
  ] as const satisfies readonly (readonly [string, string | Reply, readonly Step[]])[]) {
    n += 1;
    await arrives(bench, n, quote);
    const answers = says(n, quote, { refund: first });
    await does(bench, `a refund ${name}`, 202, returning(bench, n), [], { says: answers });
    for (const [at, [status, right, isNow]] of (steps as readonly Step[]).entries()) {
      const what = `a refund ${name}, ${at + 1}: ${status}`;
      const report = refundTold(n, status);
      const now = says(n, quote, { refund: isNow ?? status });
      await hears(bench, what, report, "taken", now);
      await stands(bench, what, n, right);
      await hears(bench, `${what}, again`, report, "inbox-conflict", now);
    }
  }

  // What does not say which refund of ours it is, or says something else of it, is kept for an operator.
  for (const [what, change] of [
    ["without our name", { metadata: { payment_id: fundingOf(0) } }],
    ["we never asked for", { metadata: { payment_id: fundingOf(0), refund_id: refundOf(9_999) } }],
    ["without an amount", { amount: null }],
    ["of nothing", { amount: 0 }],
    ["of another amount", { amount: 501 }],
    ["in another currency", { currency: "eur" }],
    ["with another name at Stripe", { id: "re_else" }],
    ["that failed for a reason", { failure_reason: "expired_or_canceled_card", failure_balance_transaction: "txn_9" }],
  ] as const satisfies readonly (readonly [string, Row])[])
    for (const status of ["succeeded", "failed"]) {
      n += 1;
      await arrives(bench, n, quote);
      const answers = says(n, quote, { refund: "pending" });
      await does(bench, `a refund before one ${what}`, 202, returning(bench, n), [], { says: answers });
      const { metadata, ...others } = change as Row;
      const own = metadata ? { metadata: { ...(metadata as Row), payment_id: fundingOf(n) } } : {};
      const report = () => refundTold(n, status, { ...others, ...own });
      await hears(bench, `a refund ${what}, ${status}`, report(), "taken", answers);
      await hears(bench, `a refund ${what}, ${status}, told anew`, report(), "taken", answers);
    }

  // Reported before our request is known to be sent, and with a charge that says what was given back in all.
  n += 1;
  await arrives(bench, n, quote);
  await page(bench, n);
  const charged = { charge: `ch_fund_${n}`, metadata: { refund_id: refundOf(n) } };
  await hears(bench, "a refund nobody asked for here", refundTold(n, "succeeded", charged), "taken", says(n, quote));

  // While Settlement holds no such money the end is on record and waits.
  n += 1;
  await arrives(bench, n, quote);
  const waits = says(n, quote, { refund: "pending" });
  await does(bench, "a refund before the setting is off", 202, returning(bench, n), [], { says: waits });
  await under(bench, { SETTLEMENT_PREPAID_BALANCE_ENABLED: "" }, async () => {
    await hears(bench, "a refund while the setting is off", refundTold(n, "succeeded"), "taken", waits);
    await stands(bench, "a refund while the setting is off", n, "success-awaiting-commit");
  });
}

/** The host dies while a report is stored, and many come at once. Each is recorded once, and its money moves once. */
export async function interruptions(bench: Bench) {
  await ready(bench);
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const quote = await quoteOf(bench);
  let n = 7_500;
  const once = async (name: string, context: "payments" | "settlement", kind: string, of: number) => {
    const { rows } = await bench.databases.on("native", context).query<{ count: number }>(
      `SELECT count(*)::int AS count FROM event_store_events
        WHERE event_type = $1 AND (stream_id = $2 OR payload->>'fundingId' = $3)`,
      [kind, streamOf(of), fundingOf(of)],
    );
    compare.note(name, rows[0]!.count === 1 ? null : `there are ${rows[0]!.count} of ${kind}`);
  };
  const captured = "payments.wallet-funding-captured";
  const refunded = "payments.wallet-funding-refunded";
  const committed = "settlement.wallet.prepaid-refund-committed.v1";

  for (const death of deaths(captured)) {
    n += 1;
    await records(bench, n, begun(n, quote));
    stripe.answers([], says(n, quote));
    const ask = delivery(told(n, quote, "succeeded"));
    await payments.dies(bench, death, ask, 400);
    for (const door of ["front", "back"] as const) await compare.alone("again", "native", ask, door, 200);
    await once(`a capture after a death at ${death[0]}`, "payments", captured, n);
  }
  for (const [where, writes, kind] of [
    ["what was reported", payments, refunded],
    ["what Settlement took", settlement, committed],
  ] as const)
    for (const death of deaths(kind)) {
      n += 1;
      await arrives(bench, n, quote);
      stripe.answers([], says(n, quote, { refund: "pending" }));
      for (const side of sides) await compare.alone("a refund", side, returning(bench, n), "front", 202);
      // One that is told to Settlement ends without it, whatever becomes of that.
      await writes.dies(bench, death, delivery(refundTold(n, "succeeded")), writes === payments ? 400 : 200);
      const name = `a refund after a death at ${where}, ${death[0]}`;
      const anew = delivery(refundTold(n, "succeeded"));
      for (const door of ["front", "back"] as const) await compare.alone(name, "native", anew, door, 200);
      await compare.alone(name, "native", returning(bench, n), "front", 202);
      await once(name, "payments", refunded, n);
      await once(name, "settlement", committed, n);
      await stands(bench, name, n, "committed");
    }

  n += 1;
  await records(bench, n, begun(n, quote));
  stripe.answers([], says(n, quote));
  const kinds = [told(n, quote, "succeeded"), told(n, quote, "requires_payment_method"), told(n, quote, "succeeded")];
  const several = times((at) => delivery(kinds[at % kinds.length]!));
  await atOnce(bench, "a capture told many times", [200, 400], several);
  for (const ask of several) await compare.alone("a capture told many times, again", "native", ask, "front", 200);
  await once("a capture told many times", "payments", captured, n);

  n += 1;
  await arrives(bench, n, quote);
  stripe.answers([], says(n, quote, { refund: "pending" }));
  for (const side of sides) await compare.alone("a refund", side, returning(bench, n), "front", 202);
  const ends = Array.from({ length: 4 }, () => refundTold(n, "succeeded"));
  const many = times((at) => delivery(ends[at % ends.length]!));
  await atOnce(bench, "a refund told many times", [200, 400], many);
  for (const ask of many) await compare.alone("a refund told many times, again", "native", ask, "front", 200);
  await once("a refund told many times", "payments", refunded, n);
  await once("a refund told many times", "settlement", committed, n);
  await stands(bench, "a refund told many times", n, "committed");
  await gaps(bench);
  await settlement.gaps(bench);
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of ["_secret_parity", "Declined.", "made_with_stolen_card"])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}

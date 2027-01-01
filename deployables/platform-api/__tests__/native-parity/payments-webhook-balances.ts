import type { JsonObject } from "@chase-sets/primitives/json";
import { atOnce, type Bench } from "./bench";
import { id } from "./callers";
import { add, askedFor, delivery, hears, namesOf, on, then, type Row } from "./payments-webhook";
import { tell } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { event, type Outcome } from "./stripe-deliveries";
import { crowded, writesIn } from "./writes";

type Fact = readonly [kind: string, payload: JsonObject];
const fact = (kind: string, payload: JsonObject): Fact => [`payments.wallet-funding-${kind}`, payload];
const fundingOf = (n: number) => id("wfp", n);
const quoted = (n: number): Fact =>
  fact("quoted", {
    fundingId: fundingOf(n),
    accountId: namesOf(n).account,
    requestedAmount: "15.00",
    feeAmount: "0.50",
    grossAmount: "15.50",
    currencyCode: "usd",
    quoteFingerprint: "ab".repeat(32),
    quotedAt: then,
    savedInstrumentId: null,
  });
const claimed = fact("submission-claimed", { at: then });
const made = (n: number, reference = namesOf(n).intent): Fact =>
  fact("created", { processorPaymentReference: reference, processorRedirectUrl: null });
const paid = fact("captured", { occurredAt: then });

/** What is on record of money that was added to a balance: its events, and whether its page has Stripe's name for it. */
type Kept = Readonly<{ events?: readonly Fact[]; hasPage?: boolean }>;
async function begins(bench: Bench, n: number, { events, hasPage = true }: Kept = {}) {
  const told = events ?? [quoted(n), claimed, made(n), paid];
  if (told.length > 0) await tell(bench, `payments.wallet-funding-${fundingOf(n)}`, told, "payments");
  if (hasPage)
    await add(bench, "payments_wallet_funding_pages", {
      funding_id: fundingOf(n),
      account_id: namesOf(n).account,
      state: JSON.stringify({ fundingId: fundingOf(n) }),
      status: "captured",
      processor_payment_reference: namesOf(n).intent,
      last_stream_version: told.length,
      updated_at: then,
    });
}

const fee = { balance_transactions: [{ fee: 1_500, currency: "usd" }] };
/** What Stripe tells of a dispute, from its beginning to its end. */
const told = (n: number, kind: "created" | "updated" | "closed", status: string, change: Row = {}) =>
  event(`charge.dispute.${kind}`, {
    id: `dp_parity_${n}`,
    object: "dispute",
    charge: namesOf(n).charge,
    payment_intent: namesOf(n).intent,
    amount: 1_550,
    currency: "usd",
    status,
    reason: "fraudulent",
    ...fee,
    ...change,
  });

/** A dispute of money that was added to a balance is recorded with that money, and with no payment. */
export async function balances(bench: Bench) {
  let n = 6_600;
  const stripe = stripeOf(bench);
  /** Only Stripe knows that the intent is for a balance. */
  const asked = (n: number): Reply => askedFor(n, { metadata: { payment_id: fundingOf(n) } });
  const opened = (n: number, change: Row = {}) => told(n, "created", "needs_response", change);

  // Each way it goes is recorded once, and its end stands.
  for (const [end, status] of [
    ["won", "won"],
    ["lost", "lost"],
  ] as const) {
    n += 1;
    await begins(bench, n);
    const first = opened(n);
    const last = told(n, "closed", status);
    const other = told(n, "closed", end === "won" ? "lost" : "won");
    for (const [what, report, outcome] of [
      ["opened", first, "taken"],
      ["opened, again", first, "inbox-conflict"],
      ["opened, told anew", opened(n), "taken"],
      ["looked at", told(n, "updated", "under_review"), "taken"],
      ["another one", opened(n, { id: `dp_else_${n}` }), "taken"],
      [end, last, "taken"],
      [`${end}, again`, last, "inbox-conflict"],
      [`${end}, told anew`, told(n, "closed", status), "taken"],
      [`opened after it was ${end}`, opened(n), "taken"],
      [`the other way after it was ${end}`, other, "handler-failure"],
    ] as const satisfies readonly (readonly [string, Row, Outcome])[])
      await hears(bench, `a balance in dispute, ${what}`, n, report, outcome);
  }

  // What the dispute itself says of the money, and what it leaves out.
  for (const [what, outcome, change] of [
    ["of a part", "taken", () => ({ amount: 1_000 })],
    ["with no fee yet", "taken", () => ({ balance_transactions: [] })],
    ["without a word on the fee", "handler-failure", () => ({ balance_transactions: null })],
    ["without an amount", "handler-failure", () => ({ amount: null })],
    ["in another currency", "handler-failure", () => ({ currency: "eur" })],
    ["that names the money", "taken", (n) => ({ metadata: { payment_id: fundingOf(n) } })],
    ["that names a payment", "taken", (n) => ({ metadata: { payment_id: namesOf(n).payment } })],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Row])[]) {
    n += 1;
    await begins(bench, n);
    await hears(bench, `a balance in dispute, ${what}`, n, opened(n, change(n)), outcome);
  }

  // What is on record of the money, and who knows whose the payment intent is.
  for (const [what, outcome, kept, replies] of [
    ["on no page yet", "taken", () => ({ hasPage: false }), (n) => [asked(n)]],
    ["whose name at Stripe was lost", "taken", (n) => ({ events: [quoted(n), claimed] }), () => []],
    [
      "whose name at Stripe was lost, on no page",
      "taken",
      (n) => ({ events: [quoted(n), claimed], hasPage: false }),
      (n) => [asked(n)],
    ],
    [
      "with another name at Stripe",
      "handler-failure",
      (n) => ({ events: [quoted(n), claimed, made(n, `pi_else_${n}`), paid] }),
      () => [],
    ],
    ["that nobody paid", "taken", (n) => ({ events: [quoted(n), claimed, made(n)] }), () => []],
    ["with no history", "handler-failure", () => ({ events: [] }), () => []],
    ["that nobody knows", "handler-failure", () => ({ events: [], hasPage: false }), (n) => [asked(n)]],
    ["with no quote", "handler-failure", (n) => ({ events: [made(n), paid] }), () => []],
    [
      "with an event of an unknown kind",
      "handler-failure",
      (n) => ({ events: [quoted(n), made(n), fact("parity-noted", {})] }),
      () => [],
    ],
  ] as const satisfies readonly (readonly [string, Outcome, (n: number) => Kept, (n: number) => readonly Reply[]])[]) {
    n += 1;
    await begins(bench, n, kept(n));
    await hears(bench, `a balance in dispute, ${what}`, n, opened(n), outcome, replies(n));
  }

  // The same report many times, and several of one dispute at once.
  const { gaps } = writesIn("payments");
  for (const kinds of [1, 3]) {
    n += 1;
    await begins(bench, n);
    const name = `a balance in dispute, ${kinds} at once`;
    const reports = Array.from({ length: kinds }, () => opened(n));
    stripe.answers([]);
    const many = Array.from({ length: crowded }, (_, at) => delivery(reports[Math.floor(at / 2) % kinds]));
    await atOnce(bench, name, [200, 400], many);
    for (const report of reports) await bench.compare.alone(`${name}, again`, "native", delivery(report), "front", 200);
    const { rows } = await on(bench, "native").query<{ events: number }>(
      "SELECT count(*)::int AS events FROM event_store_events WHERE stream_id = $1 AND event_type = $2",
      [`payments.wallet-funding-${fundingOf(n)}`, "payments.wallet-funding-dispute-recorded"],
    );
    bench.compare.note(name, rows[0]!.events === 1 ? null : `${rows[0]!.events} disputes`);
  }
  await gaps(bench);
}

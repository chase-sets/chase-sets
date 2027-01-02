import type { JsonObject } from "@chase-sets/primitives/json";
import { allowing, knownSince } from "./added-money";
import { agreedTo, current, inForce, notAgreed } from "./agreements";
import type { Bench, Subject } from "./bench";
import { accounts, id, refusal as refusedBy, type CallerName } from "./callers";
import type { Answer, Ask } from "./compare";
import { sides, type Side } from "./databases";
import { under } from "./environment";
import * as held from "./identity-attempts";
import { walletFundings } from "./payments-reads";
import { paymentsSaves, saved } from "./payments-saved";
import { everywhere, on } from "./payments-webhook";
import { tell } from "./settlement-preview";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day } from "./times";
import { writesIn } from "./writes";

type Row = Readonly<Record<string, unknown>>;
export type Fact = readonly [kind: string, payload: JsonObject];

/** An account adds money to its balance, asks how that stands, and has some of it paid back. */
export const paymentsAdds: Subject = {
  ...paymentsSaves,
  grants: {
    ...paymentsSaves.grants,
    payments: [
      ...(paymentsSaves.grants.payments ?? []),
      "INSERT, UPDATE ON payments_wallet_funding_creation_reservations",
    ],
    settlement: [
      ...(paymentsSaves.grants.settlement ?? []),
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
  },
};

export const { stored, dies, gaps } = writesIn("payments");
export const align = async (bench: Bench) => {
  for (const context of ["payments", "settlement"] as const) await held.align(bench, context);
};

export const fundingOf = (n: number) => id("wfp", n);
export const refundOf = (n: number) => id("wfr", n);
export const streamOf = (n: number) => `payments.wallet-funding-${fundingOf(n)}`;
export const fact = (kind: string, payload: JsonObject): Fact => [`payments.wallet-funding-${kind}`, payload];

/** What is asked for here unless it is said. What is charged has the fee in it. */
export const amount = "20.00";
export type Quote = Readonly<{
  marketplace_checkout_fee_amount: string;
  processor_amount: string;
  quote_fingerprint: string;
}>;
const quotes = new Map<string, Quote>();
/** What the fee comes to, as both sides say. */
export async function quoteOf(bench: Bench, of = amount, method = "card"): Promise<Quote> {
  const name = `${of} by ${method}`;
  const known = quotes.get(name);
  if (known) return known;
  stripeOf(bench).answers([]);
  const ask = asking(bench, { requestedAmount: of, paymentMethodCategory: method });
  const { native } = await bench.compare.same(`a quote of ${name}`, 200, ask);
  const { quote } = native.json<Readonly<{ quote: Quote }>>();
  quotes.set(name, quote);
  return quote;
}

export const asking = ({ at }: Bench, body: Row, caller: CallerName = "owner") =>
  at(walletFundings, caller, {
    method: "POST",
    body: { requestedAmount: amount, currencyCode: "usd", paymentMethodCategory: "card", ...body },
  });
/** The payment `n` is started from its quote. */
export const starting = (bench: Bench, n: number, quote: Quote, body: Row = {}, caller: CallerName = "owner") =>
  asking(bench, { fundingId: fundingOf(n), quoteFingerprint: quote.quote_fingerprint, ...body }, caller);
export const checking = ({ at }: Bench, n: number, caller: CallerName = "owner") =>
  at(`${walletFundings}/${fundingOf(n)}/check`, caller, { method: "POST" });
type Back = Readonly<{ refund?: number; amount?: string; caller?: CallerName }>;
export const returning = ({ at }: Bench, n: number, { refund = n, amount: of = "5.00", caller = "owner" }: Back = {}) =>
  at(`${walletFundings}/${fundingOf(n)}/refunds`, caller, {
    method: "POST",
    body: { refundId: refundOf(refund), amount: of },
  });

export const intentOf = (n: number) => `pi_fund_${n}`;
/** The payment `n` as Stripe has it. */
export const atStripe = (n: number, quote: Quote, status = "requires_payment_method", change: Row = {}) => {
  const charged = Math.round(Number(quote.processor_amount) * 100);
  return {
    id: intentOf(n),
    object: "payment_intent",
    status,
    amount: charged,
    amount_received: status === "succeeded" ? charged : 0,
    currency: "usd",
    client_secret: `${intentOf(n)}_secret_parity`,
    latest_charge: status === "succeeded" ? `ch_fund_${n}` : null,
    last_payment_error: null,
    metadata: { payment_id: fundingOf(n), purpose: "wallet-funding" },
    ...change,
  };
};
export const found = (...data: readonly unknown[]): Reply => ({
  body: { object: "search_result", has_more: false, data },
});

/** What is on record of a payment that was started before, as either side has written it. */
export const quoted = (n: number, quote: Quote, change: JsonObject = {}): Fact =>
  fact("quoted", {
    fundingId: fundingOf(n),
    accountId: accounts.owner,
    requestedAmount: amount,
    feeAmount: quote.marketplace_checkout_fee_amount,
    grossAmount: quote.processor_amount,
    currencyCode: "usd",
    quoteFingerprint: quote.quote_fingerprint,
    quotedAt: new Date(Date.now() - day).toISOString(),
    savedInstrumentId: null,
    ...change,
  });
export const claimed = () => fact("submission-claimed", { at: new Date(Date.now() - day).toISOString() });
export const made = (n: number, reference = intentOf(n)) =>
  fact("created", { processorPaymentReference: reference, processorRedirectUrl: null });
export const paid = () => fact("captured", { occurredAt: new Date(Date.now() - day / 2).toISOString() });
export const cancelled = () => fact("cancelled", { occurredAt: new Date(Date.now() - day / 2).toISOString() });
export const begun = (n: number, quote: Quote, change: JsonObject = {}) => [
  quoted(n, quote, change),
  claimed(),
  made(n),
];
export const records = (bench: Bench, n: number, facts: readonly Fact[]) => tell(bench, streamOf(n), facts, "payments");
/** Everything of these payments is the same on both sides, and so is every wallet. */
export async function same(bench: Bench, name: string) {
  const rows = (what: string, of: (side: Side) => ReturnType<typeof on>, sql: string) =>
    bench.compare.rows(`${name}: ${what}`, of, sql);
  const payments = (side: Side) => on(bench, side);
  const settlement = (side: Side) => bench.databases.on(side, "settlement");
  const events = (like: string) =>
    `SELECT (to_jsonb(row) - 'global_position')::text AS row FROM event_store_events row
      WHERE stream_id LIKE '${like}' ORDER BY stream_id, stream_version`;
  const streams = (like: string) =>
    `SELECT to_jsonb(row)::text AS row FROM event_store_streams row WHERE stream_id LIKE '${like}' ORDER BY stream_id`;
  await rows("events", payments, events("payments.wallet-funding-%"));
  await rows("streams", payments, streams("payments.wallet-funding-%"));
  await rows(
    "what counts against the limit",
    payments,
    "SELECT to_jsonb(row)::text AS row FROM payments_wallet_funding_creation_reservations row ORDER BY funding_id",
  );
  await rows("wallets", settlement, events("settlement.wallet-%"));
  await rows("wallets' streams", settlement, streams("settlement.wallet-%"));
}

type How = Readonly<{
  door?: "front" | "back";
  relayed?: boolean;
  /** What Stripe says to each request by its path, instead of one reply after the other. */
  says?: (path: string) => Reply;
}>;
/** Both sides answer the same, have asked Stripe for the same, and store the same. */
export async function does(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  replies: readonly Reply[] = [],
  { door, relayed, says }: How = {},
) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers(replies, says);
  const answers = await compare.same(name, status, ask, { ...(door && { door }), ...(relayed && { relayed }) });
  compare.note(name, stripe.difference(says ? undefined : replies.length, { twins: compare.twins }));
  await same(bench, name);
  return answers;
}
/** The same request again, at either host. */
export async function both(bench: Bench, name: string, status: number, ask: Ask, replies: readonly Reply[] = []) {
  for (const door of ["front", "back"] as const) await does(bench, `${name}, ${door}`, status, ask, replies, { door });
}

export const codeOf = ({ text }: Answer) => {
  const { error } = JSON.parse(text) as Readonly<{ error?: Readonly<{ code?: string }> }>;
  return error?.code;
};
/** Refused by this rule on both sides, with nothing stored and Stripe not asked. */
export async function refused(bench: Bench, name: string, code: string, ask: Ask) {
  const before = await stored(bench);
  const { native } = await does(bench, name, 400, ask);
  const is = codeOf(native);
  bench.compare.note(name, is === code ? null : `is refused for ${is}, not ${code}`);
  bench.compare.note(name, (await stored(bench)) === before ? null : "was stored");
}
/** What the answer says of itself. */
export function tells(bench: Bench, name: string, { text }: Answer, right: Row) {
  const is = JSON.parse(text) as Row;
  for (const [field, value] of Object.entries(right))
    bench.compare.note(name, is[field] === value ? null : `${field} is ${JSON.stringify(is[field])}, not ${value}`);
}

/** What was asked for before no longer counts against anybody's limit. */
export const forget = (bench: Bench) => everywhere(bench, "DELETE FROM payments_wallet_funding_creation_reservations");
const standing = async (bench: Bench, status: string) => {
  for (const side of sides)
    await bench.databases.on(side, "identity").query(
      `INSERT INTO identity_accounts (account_id, name, display_name, account_type, status)
        VALUES ($1, 'owner', 'owner', 'personal', $2) ON CONFLICT (account_id) DO UPDATE SET status = $2`,
      [accounts.owner, status],
    );
};
/** The account may add money. It is no new one, and may hold more than anything here adds up to. */
export async function ready(bench: Bench) {
  await standing(bench, "active");
  await forget(bench);
  await knownSince(bench, accounts.owner, ago(60 * day));
  await allowing(bench, { maximumBalanceAmount: "99999999.99" });
}

/** Who may do any of it, and what is refused before anything is stored or Stripe is asked. */
export async function refusals(bench: Bench) {
  const { compare, at, fixture } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  const before = await stored(bench);
  stripe.answers([]);
  const nobodys = `${walletFundings}/${fundingOf(4_999)}`;
  for (const [name, caller] of Object.entries(fixture.callers))
    for (const [path, status] of [
      [walletFundings, 400],
      [`${nobodys}/check`, 404],
      [`${nobodys}/refunds`, 400],
    ] as const) {
      const right = refusedBy(caller, "orders.manage") ?? (name.startsWith("agent") ? 403 : status);
      await compare.same(`${path} by ${name}`, right, at(path, name as CallerName, { method: "POST", body: {} }));
    }

  const good = { requestedAmount: amount, currencyCode: "usd", paymentMethodCategory: "card" };
  for (const [name, body] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["null", "null"],
    ["a list", "[]"],
    ["a text", '"wfp"'],
    ["no amount", { ...good, requestedAmount: undefined }],
    ["a number for an amount", { ...good, requestedAmount: 20 }],
    ["no currency", { ...good, currencyCode: null }],
    ["a list of methods", { ...good, paymentMethodCategory: ["card"] }],
    ["an id that is none", { ...good, fundingId: "wfp_1" }],
    ["an empty id", { ...good, fundingId: "" }],
    ["another kind of id", { ...good, fundingId: id("pay", 1) }],
    ["a quote and no id", { ...good, quoteFingerprint: "ab".repeat(32) }],
    ["a number for a quote and no id", { ...good, quoteFingerprint: 1 }],
    ["an object for a quote and no id", { ...good, quoteFingerprint: {} }],
    ["a quote and a number for an id", { ...good, fundingId: 1, quoteFingerprint: "ab" }],
  ] as const)
    await compare.same(`a payment with ${name}`, 400, at(walletFundings, "owner", { method: "POST", body }));
  const refund = { refundId: refundOf(4_999), amount: "5.00" };
  for (const [name, body, path = `${nobodys}/refunds`] of [
    ["no body", ""],
    ["no JSON", "{"],
    ["a list", [refund]],
    ["no id", { ...refund, refundId: undefined }],
    ["an id that is none", { ...refund, refundId: "wfr_1" }],
    ["another kind of id", { ...refund, refundId: id("rfd", 1) }],
    ["a number for an amount", { ...refund, amount: 5 }],
    ["no payment", refund, `${walletFundings}/wfp_1/refunds`],
    ["a payment nobody made", refund],
  ] as readonly (readonly [string, unknown, string?])[])
    await compare.same(`a refund with ${name}`, 400, at(path, "owner", { method: "POST", body }));
  for (const [name, one] of [
    ["no payment", "wfp_1"],
    ["an odd name", "%F0%9F%90%89"],
    ["a payment nobody made", fundingOf(4_999)],
  ] as const)
    await compare.same(`a check of ${name}`, 404, at(`${walletFundings}/${one}/check`, "owner", { method: "POST" }));
  compare.note("what was refused", stripe.difference(0));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
  await same(bench, "what was refused");

  // Terms that are in force have to be agreed to for the account, before a quote and before a payment.
  const quote = await quoteOf(bench);
  const terms = "payments-terms";
  await inForce(bench, terms, current);
  for (const [name, all] of notAgreed[terms]) {
    await agreedTo(bench, terms, all);
    const code = "funding_payments_terms_required";
    await refused(bench, `a quote under terms that ${name}`, code, asking(bench, {}));
    await refused(bench, `a payment under terms that ${name}`, code, starting(bench, 5_002, quote));
  }
  await agreedTo(bench, terms, [{}]);
  const { native } = await does(bench, "a quote under terms somebody agreed to", 200, asking(bench, {}));
  tells(bench, "a quote under terms somebody agreed to", native, { outcome: "quoted" });
  await inForce(bench, terms, []);
  await agreedTo(bench, terms, []);
}

/** What an amount costs, and which are not taken. */
export async function offers(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  const quote = await quoteOf(bench);
  for (const [name, body] of [
    ["the least", { requestedAmount: "5" }],
    ["the most", { requestedAmount: " 500.00 " }],
    ["one decimal", { requestedAmount: "20.5" }],
    ["an id of its own", { fundingId: fundingOf(5_001) }],
    ["a number for an id", { fundingId: 1 }],
    ["an empty quote", { fundingId: fundingOf(5_001), quoteFingerprint: "" }],
    ["a number for a quote", { fundingId: fundingOf(5_001), quoteFingerprint: 5 }],
    ["a number for a saved card", { savedInstrumentId: 5 }],
    ["a saved card nobody has", { savedInstrumentId: saved(999) }],
  ] as const) {
    const { native } = await does(bench, `a quote of ${name}`, 200, asking(bench, body));
    tells(bench, `a quote of ${name}`, native, { outcome: "quoted" });
  }
  for (const [code, body] of [
    ["validation_failed", { requestedAmount: "0" }],
    ["validation_failed", { requestedAmount: "-5.00" }],
    ["validation_failed", { requestedAmount: "5.001" }],
    ["validation_failed", { requestedAmount: "five" }],
    ["validation_failed", { requestedAmount: "" }],
    ["funding_currency_not_allowed", { currencyCode: "USD" }],
    ["funding_currency_not_allowed", { currencyCode: "eur", paymentMethodCategory: "cash", requestedAmount: "1" }],
    ["funding_method_not_allowed", { paymentMethodCategory: "bank-account", requestedAmount: "1" }],
    ["funding_below_minimum", { requestedAmount: "4.99" }],
    ["funding_above_maximum", { requestedAmount: "500.01" }],
  ] as const)
    await refused(bench, `a quote for ${JSON.stringify(body)}`, code, asking(bench, body));
  const stale = starting(bench, 5_002, { ...quote, quote_fingerprint: "ab".repeat(32) });
  const { native } = await does(bench, "a quote that has changed", 409, stale);
  tells(bench, "a quote that has changed", native, { outcome: "fee_quote_stale" });

  const [out, off] = ["funding_account_not_in_good_standing", "funding_prepaid_balance_off"];
  await refused(bench, "an account that is not known", out, asking(bench, {}, "stranger"));
  const asks = [
    ["a quote", asking(bench, {})],
    ["a payment", starting(bench, 5_003, quote)],
  ] as const;
  await standing(bench, "suspended");
  for (const [name, ask] of asks) await refused(bench, `${name} for one that is suspended`, out, ask);
  await standing(bench, "active");
  await under(bench, { SETTLEMENT_PREPAID_BALANCE_ENABLED: "" }, async () => {
    for (const [name, ask] of asks) await refused(bench, `${name} while the setting is off`, off, ask);
  });

  // What was asked for in thirty days counts, for a quote as for a payment.
  await everywhere(
    bench,
    `INSERT INTO payments_wallet_funding_creation_reservations (funding_id, account_id, requested_amount, created_at)
      VALUES ($1, $2, 1990.00, $3)`,
    [fundingOf(5_004), accounts.owner, ago(day)],
  );
  await does(bench, "a quote of all that is left", 200, asking(bench, { requestedAmount: "10.00" }));
  const more = "funding_rolling_limit_exceeded";
  await refused(bench, "a quote of more than is left", more, asking(bench, { requestedAmount: "10.01" }));
  const tooMuch = starting(bench, 5_005, quote);
  const { native: over } = await does(bench, "a payment of more than is left", 400, tooMuch);
  compare.note("a payment of more than is left", codeOf(over) === more ? null : `is refused for ${codeOf(over)}`);
  const ten = await quoteOf(bench, "10.00");
  const last = starting(bench, 5_006, ten, { requestedAmount: "10.00" });
  await does(bench, "a payment of all that is left", 201, last, [{ body: atStripe(5_006, ten) }]);
  await forget(bench);
  // Its quote is on record, and counts for nothing until the payment is started.
  await does(bench, "a payment that was too much before", 201, tooMuch, [{ body: atStripe(5_005, quote) }]);
}

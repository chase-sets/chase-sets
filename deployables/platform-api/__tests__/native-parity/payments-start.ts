import type { Bench, Subject } from "./bench";
import { accounts, insert, refusal, type CallerName } from "./callers";
import type { Answer, Ask, AskOf } from "./compare";
import { status as cost } from "./payments-checkout";
import { input, inputs, orderId, session } from "./payments-fixtures";
import { codeOf, tells } from "./payments-funding";
import {
  align,
  paymentsSaves,
  same as alike,
  saved,
  stored,
  unanswered,
  unconfirmed,
  withStatus,
} from "./payments-saved";
import { customerOf, hasCustomer, withoutCustomers } from "./payments-saved-setups";
import { add, everywhere, on } from "./payments-webhook";
import { sides, type Side } from "./databases";
import { guest } from "./ordering-fixtures";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day, hour } from "./times";

export type Row = Readonly<Record<string, unknown>>;
/** What Stripe says to a request of this side for a path with this body. */
export type Says = (path: string, body: string, side: Side) => Reply;

/** An account or a guest pays for orders, and tries again after a payment that did not succeed. */
export const paymentsStarts: Subject = {
  ...paymentsSaves,
  grants: {
    ...paymentsSaves.grants,
    payments: [
      ...(paymentsSaves.grants.payments ?? []),
      "INSERT ON payments_payment_creation_reservations",
      "SELECT ON payments_account_risk_sources",
    ],
  },
};
/** How many payments an account may start here, as the test sets it. Only one phase starts as many. */
export const most = 1_500;

export const starts = "/account/payments";
export const recovers = "/account/checkout/recover";
export const [inProgress, ambiguous, rejected, conflict] = [
  "payment_creation_in_progress",
  "payment_start_ambiguous",
  "payment_creation_rejected",
  "active_payment_exists_for_order_set",
] as const;

/** A payment at Stripe is named after ours, so that each side can be told of its own. */
const nameOf = (paymentId: string) => paymentId.slice("pay_".length);
export const intentOf = (name: string, amount: number, change: Row = {}): Row => ({
  id: `pi_${name}`,
  object: "payment_intent",
  status: "succeeded",
  amount,
  amount_received: change.status === undefined || change.status === "succeeded" ? amount : 0,
  currency: "usd",
  client_secret: `pi_${name}.parity-secret`,
  latest_charge: null,
  last_payment_error: null,
  metadata: { payment_id: `pay_${name}` },
  ...change,
});
export const pageOf = (name: string, amount: number, change: Row = {}): Row => ({
  id: `cs_test_${name}`,
  object: "checkout.session",
  status: "open",
  payment_status: "unpaid",
  amount_total: amount,
  currency: "usd",
  client_secret: `cs_test_${name}.parity-secret`,
  url: null,
  payment_intent: null,
  client_reference_id: `pay_${name}`,
  metadata: { payment_id: `pay_${name}` },
  ...change,
});
/** How much each payment here was to collect, by its name. */
export const amounts = new Map<string, number>();
/** What is asked of Stripe for a new payment: its name, and how much it is to collect. */
function askedOf(body: string) {
  const form = new URLSearchParams(body);
  const name = nameOf(form.get("metadata[payment_id]") ?? "");
  const amount = Number(form.get("amount") ?? form.get("line_items[0][price_data][unit_amount]"));
  if (name && amount > 0) amounts.set(name, amount);
  return { form, name, amount };
}
/** The payment is made as it was asked for, but for what is said, and so is the customer it is for. */
export const makes =
  (change: Row = {}): Says =>
  (path, body) => {
    const { form, name, amount } = askedOf(body);
    if (path === "/v1/customers")
      return { body: { id: `cus_made_${form.get("name")?.slice(-2)}`, object: "customer" } };
    if (path === "/v1/checkout/sessions") return { body: pageOf(name, amount, change) };
    return path === "/v1/payment_intents" ? { body: intentOf(name, amount, change) } : { ends: "unsaid" };
  };
/** The same is said to everything. */
export const always =
  (reply: Reply): Says =>
  () =>
    reply;
const nothing = always({ ends: "unsaid" });
/** A card that Stripe declined, with the payment it kept of it. */
export const declines =
  (change: Row = {}): Says =>
  (path, body) => {
    const { name, amount } = askedOf(body);
    const payment_intent = intentOf(name, amount, { status: "requires_payment_method" });
    const error = { type: "card_error", code: "card_declined", message: "2 Market St", payment_intent, ...change };
    return { status: 402, body: { error } };
  };
/** Stripe calls the request itself wrong. */
export const invalid: Reply = {
  status: 400,
  body: { error: { type: "invalid_request_error", code: "parameter_invalid", message: "2 Market St" } },
};
/** An answer that does not say whether there is a payment. */
export const unclear: readonly (readonly [string, Says])[] = [
  ...unanswered.map(([name, reply]) => [name, always(reply)] as const),
  ["too many requests", always({ status: 429, body: { error: { type: "rate_limit_error" } } })],
  [
    "another request with the key",
    always({ status: 400, body: { error: { type: "idempotency_error", message: "2 Market St" } } }),
  ],
  ["another's payment", makes({ metadata: {} })],
  ["something else", makes({ object: "parity" })],
];

/** Everything that is stored is the same on both sides. */
export async function same(bench: Bench, name: string) {
  await alike(bench, name);
  for (const [what, table, order] of [
    ["reservations", "payments_payment_creation_reservations", "created_at, payment_id"],
    ["cards", "payments_card_decline_counters", "fingerprint_digest"],
  ] as const)
    await bench.compare.rows(
      `${name}: ${what}`,
      (side) => on(bench, side),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${order}`,
    );
}

type How = Readonly<{
  /** What Stripe says, and how often it is asked. */
  says?: Says;
  times?: number;
  door?: "front" | "back";
  relayed?: boolean;
  /** The code of the refusal. */
  code?: string;
  /** What is compared of an answer. */
  told?: (answer: Answer) => string;
}>;
/** Both sides answer the same, have asked Stripe for the same, and store the same. */
export async function does(
  bench: Bench,
  name: string,
  status: number,
  ask: AskOf,
  { says = nothing, times = 0, door, relayed, code, told }: How = {},
) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers([], says);
  const answers = await compare.same(name, status, ask, {
    ...(door && { door }),
    ...(relayed && { relayed }),
    ...(told && { told }),
  });
  compare.note(name, stripe.difference(times, { twins: compare.twins }));
  if (code !== undefined) {
    const is = codeOf(answers.native);
    compare.note(name, is === code ? null : `is refused for ${is}, not ${code}`);
  }
  await same(bench, name);
  return answers;
}
const notStarted = "The payment provider couldn't start this payment. Try again in a moment.";
/** Stripe fails before it is asked for a payment. */
async function fails(bench: Bench, name: string, ask: Ask, isKnown: boolean, { says = nothing, times = 0 }: How = {}) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers([], says);
  await unconfirmed(bench, name, ask, isKnown, notStarted);
  compare.note(name, stripe.difference(times, { twins: compare.twins }));
  await same(bench, name);
}
/** The same request again at either host, which asks Stripe nothing. */
export async function both(bench: Bench, name: string, status: number, ask: AskOf, code?: string) {
  for (const door of ["front", "back"] as const)
    await does(bench, `${name}, ${door}`, status, ask, { door, ...(code !== undefined && { code }) });
}
/** Refused by this rule on both sides, with nothing stored and Stripe not asked. */
export async function refused(bench: Bench, name: string, code: string, ask: AskOf, status = 400, how: How = {}) {
  const before = await stored(bench);
  await does(bench, name, status, ask, { ...how, code });
  bench.compare.note(name, (await stored(bench)) === before ? null : "was stored");
}

let last = 7_000;
export const next = () => (last += 1);
const buyers: Readonly<Partial<Record<CallerName, string>>> = { stranger: accounts.stranger, "checkout guest": guest };
/** Orders nobody has paid yet, one for each of these, and what they are called. */
export async function ordered(bench: Bench, changes: readonly Row[] = [{}], caller: CallerName = "owner") {
  const ids: string[] = [];
  for (const change of changes) {
    const n = next();
    await add(
      bench,
      "payments_order_inputs",
      input(n, { buyer_account_id: buyers[caller] ?? accounts.owner, ...change }),
    );
    ids.push(orderId(n));
  }
  return ids;
}
type Quote = Readonly<{ payment_method_category: string; quote_fingerprint: string }>;
/** The fee its buyer agrees to. */
export async function feeOf(
  bench: Bench,
  ids: readonly string[],
  method = "card",
  caller: CallerName = "owner",
  credit = "0",
) {
  const { compare, at } = bench;
  const { native } = await compare.same(
    `the cost of ${ids.join()}`,
    200,
    at(
      `${cost}?${new URLSearchParams([...ids.map((one) => ["orderId", one]), ["requestedBalanceCreditAmount", credit]])}`,
      caller,
    ),
  );
  const { payment_method_quotes: quotes } = native.json<Readonly<{ payment_method_quotes: readonly Quote[] }>>();
  return quotes.find((quote) => quote.payment_method_category === method)!.quote_fingerprint;
}

export type What = Readonly<{
  method?: string;
  caller?: CallerName;
  orders?: readonly Row[];
  /** Orders there are already. */
  of?: readonly string[];
  path?: string;
  headers?: Readonly<Record<string, string>>;
}>;
/** A request to pay for orders with the fee it costs. The same again with a change is `again`. */
export async function paying(
  bench: Bench,
  body: Row = {},
  { method = "card", caller = "owner", orders, of, path = starts, headers = {} }: What = {},
) {
  const ids = of ?? (await ordered(bench, orders, caller));
  const n = next();
  const usual: Row = {
    orderIds: ids,
    currencyCode: "usd",
    paymentMethodCategory: method,
    marketplaceCheckoutFeeQuoteFingerprint: await feeOf(bench, ids, method, caller),
    ...(path === starts && { sourceContext: "order", sourceReferenceId: `parity-${n}` }),
    ...body,
  };
  const again = (change: Row = {}, by = caller) =>
    bench.at(path, by, { method: "POST", headers, body: { ...usual, ...change } });
  return { n, ids, again, ask: again() };
}
/** What names a payment in the checkout `n`. */
export const inCheckout = (n: number) => ({ sourceContext: "checkout", sourceReferenceId: session(n) });

/** The account has a name at Stripe. */
export async function ready(bench: Bench) {
  await withoutCustomers(bench);
  await hasCustomer(bench);
}

/** What the native side last asked Stripe for has all of these fields, or not. */
export function sent(bench: Bench, name: string, right: Readonly<Record<string, string | null>>) {
  const body = stripeOf(bench).asked().native.at(-1)?.body ?? "";
  const form = new URLSearchParams(body);
  for (const [field, value] of Object.entries(right))
    bench.compare.note(name, form.get(field) === value ? null : `sends ${field} as ${form.get(field)}, not ${value}`);
}

/** Who may start a payment, and what is refused before anything is stored or Stripe is asked. */
export async function refusals(bench: Bench) {
  const { compare, at, fixture } = bench;
  const stripe = stripeOf(bench);
  await ready(bench);
  const before = await stored(bench);
  stripe.answers([], nothing);
  for (const path of [starts, recovers]) {
    for (const [name, caller] of Object.entries(fixture.callers)) {
      const right = refusal(caller, ["orders.manage", "guest-checkout.manage"]) ?? 400;
      await compare.same(`${path} by ${name}`, right, at(path, name as CallerName, { method: "POST", body: {} }));
    }
    for (const [name, status, body] of [
      ["no body", 500, ""],
      ["no JSON", 500, "{"],
      ["null", 500, "null"],
      ["a list", 400, "[]"],
      ["a text", 400, '"pay"'],
      ["no orders", 400, { orderIds: [] }],
      ["a text for orders", 400, { orderIds: orderId(inputs.plain) }],
      ["an order without a name", 400, { orderIds: [orderId(inputs.plain), " "] }],
      ["null for an order", 400, { orderIds: [null] }],
      ["an order that is a list", 409, { orderIds: [[orderId(inputs.plain)]] }],
      ["an odd credit", 400, { orderIds: [orderId(inputs.plain)], requestedBalanceCreditAmount: "x" }],
      ["less than no credit", 400, { orderIds: [orderId(inputs.plain)], requestedBalanceCreditAmount: "-1" }],
    ] as const)
      await compare.same(`${path} with ${name}`, status, at(path, "owner", { method: "POST", body }));
  }
  compare.note("what was refused", stripe.difference(0));
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
  await same(bench, "what was refused");

  for (const path of [starts, recovers]) {
    const { ids, again } = await paying(bench, {}, { path });
    const refuses = (name: string, code: string, change: Row, status?: number) =>
      refused(bench, `${path} ${name}`, code, again(change), status);
    await refuses("in euros", "validation_failed", { currencyCode: "eur" });
    await refuses("in no currency", "validation_failed", { currencyCode: "" });
    await refuses("without an agreed fee", "fee_quote_stale", { marketplaceCheckoutFeeQuoteFingerprint: null }, 409);
    await refuses("with another fee", "fee_quote_stale", { marketplaceCheckoutFeeQuoteFingerprint: "x" }, 409);
    await refuses("by bank at a card's fee", "fee_quote_stale", { paymentMethodCategory: "bank-account" }, 409);
    await refuses("from the balance", "validation_failed", { paymentMethodCategory: "platform-credit" });
    await refuses("with a method nobody has", "validation_failed", { savedCheckoutInstrumentId: saved(999) });
    for (const [name, code, order] of [
      ["for an order nobody made", "order_input_not_ready", 9_999],
      ["for another's order", "order_input_not_ready", inputs.ofStranger],
      ["for an order that waits", "order_not_payment_ready", inputs.waiting],
      ["for an order that is paid", "validation_failed", inputs.paid],
      ["for an order of nothing", "validation_failed", inputs.free],
      ["for an order of less", "validation_failed", inputs.negative],
    ] as const)
      await refuses(name, code, { orderIds: [...ids, orderId(order)] });
    const late = await paying(bench, {}, { path, orders: [{ payment_deadline_at: ago(hour) }] });
    await refused(bench, `${path} after the time to pay`, "validation_failed", late.ask);
  }
}

/** A payment on a page of Stripe's, for each kind of buyer and of order. */
export async function pages(bench: Bench) {
  await ready(bench);
  const made = { says: makes(), times: 1 };
  const first = await paying(bench);
  const { native } = await does(bench, "a payment by card", 201, first.ask, made);
  tells(bench, "a payment by card", native, { status: "pending-confirmation", payment_method_category: "card" });
  sent(bench, "a payment by card", { customer: `cus_known_${accounts.owner}`, mode: "payment" });
  await both(bench, "a payment by card, again", 201, first.ask);
  await both(bench, "the same with its credit", 201, first.again({ requestedBalanceCreditAmount: "1.00" }));

  const risen = { total_amount: "300.00", seller_payout_amount: "280.10", seller_net_amount: "281.00" };
  const detailed = {
    authenticity_fee_amount: "0.50",
    marketplace_sales_fee_lines: [{ lineId: "one", amount: "1.25" }],
    seller_item_net_amount: "10.10",
    shipping_allowance_amount: "1.10",
    seller_shipping_payout_amount: "1.20",
    protection_amount: "0.30",
    protection_allowance_amount: "0.20",
    protection_overage_amount: "0.10",
    seller_payout_amount: "11.40",
  };
  const forwarded = { "x-forwarded-for": "203.0.113.5", "user-agent": "parity" };
  const site = { "x-forwarded-host": "shop.example", "x-forwarded-proto": "https" };
  for (const [name, body, what] of [
    ["by bank account", {}, { method: "bank-account" }],
    ["of two orders", {}, { orders: [detailed, { total_amount: "0.01", seller_account_id: accounts.platform }] }],
    ["of an order without a seller", {}, { orders: [{ seller_account_id: "" }] }],
    ["of much", {}, { orders: [risen] }],
    ["in a checkout", inCheckout(next()), {}],
    ["for nothing named", { sourceContext: null, sourceReferenceId: null }, {}],
    ["with half a name", { sourceReferenceId: "" }, {}],
    ["with names of space", { sourceContext: " ", sourceReferenceId: " " }, {}],
    ["with numbers for names", { sourceContext: 1, sourceReferenceId: 2 }, {}],
    ["in capitals", { currencyCode: " USD " }, {}],
    ["with more credit than there is", { requestedBalanceCreditAmount: "1.00" }, {}],
    ["that is saved", { savePaymentMethodForFuture: true }, {}],
    ["that is saved for a word", { savePaymentMethodForFuture: "no" }, {}],
    ["by bank account that is saved", { savePaymentMethodForFuture: true }, { method: "bank-account" }],
    ["that ends on a guest's page", { returnUrlPath: "/checkout/payments/:paymentId" }, {}],
    ["that ends on another page", { returnUrlPath: "/elsewhere" }, {}],
    ["from an address", {}, { headers: forwarded }],
    ["from another site", {}, { headers: site }],
    ["for a time to pay", {}, { orders: [{ payment_deadline_at: new Date(Date.now() + day).toISOString() }] }],
    ["by a guest", {}, { caller: "checkout guest" }],
    ["by a guest who may not save it", { savePaymentMethodForFuture: true }, { caller: "checkout guest" }],
    ["by bearer", {}, { caller: "owner by bearer" }],
    ["with an odd grant", { agenticPayment: { kind: "other", sharedPaymentGrantedToken: "spt_parity" } }, {}],
  ] as const satisfies readonly (readonly [string, Row, What])[]) {
    const { ask } = await paying(bench, body, what);
    await does(bench, `a payment ${name}`, 201, ask, made);
    await both(bench, `a payment ${name}, again`, 201, ask);
  }
  const theirs = await paying(bench, {}, { caller: "stranger" });
  await does(bench, "an account's first payment", 201, theirs.ask, { says: makes(), times: 2 });
  const more = await paying(bench, {}, { caller: "stranger" });
  await does(bench, "an account's second payment", 201, more.ask, made);

  // Without anything that speaks against its buyer, a card's issuer is not asked for more.
  await risks(bench, made);

  for (const [name, change, code] of [
    ["another fee", { marketplaceCheckoutFeeQuoteFingerprint: "x" }, conflict],
    ["another method", { paymentMethodCategory: "bank-account" }, conflict],
    ["a saved method", { savedCheckoutInstrumentId: saved(1) }, conflict],
    ["another currency", { currencyCode: "eur" }, conflict],
    ["another name", { sourceReferenceId: "parity-other" }, conflict],
    ["other orders", { orderIds: [orderId(inputs.plain)] }, conflict],
  ] as const satisfies readonly (readonly [string, Row, string])[])
    for (const door of ["front", "back"] as const)
      await does(bench, `the same payment with ${name}, ${door}`, 400, first.again(change), { door, code });
  await both(bench, "the same payment without a name", 201, first.again({ sourceContext: null }));
  await balances(bench, made);
  await does(bench, "the same payment for another account", 400, first.again({}, "stranger"), { code: conflict });
}

/** No part of a payment is taken from the balance of a buyer who has one. */
async function balances(bench: Bench, made: How) {
  const at = ago(day);
  for (const side of sides)
    await insert(bench.databases.on(side, "settlement"), "settlement_wallet_pages", {
      account_id: accounts.owner,
      currency_code: "usd",
      pending_balance_amount: "0.00",
      available_balance_amount: "500.00",
      total_credited_amount: "500.00",
      total_debited_amount: "0.00",
      opened_at: at,
      updated_at: at,
    });
  for (const [name, credit] of [
    ["a part from the balance", "3.00"],
    ["all of it from the balance", "500.00"],
  ] as const) {
    const { ask } = await paying(bench, { requestedBalanceCreditAmount: credit });
    const { native } = await does(bench, name, 201, ask, made);
    tells(bench, name, native, { balance_credit_amount: "0.00", processor_amount: "18.82" });
  }
  const { again } = await paying(bench);
  const covered = { paymentMethodCategory: "platform-credit", requestedBalanceCreditAmount: "500.00" };
  await refused(bench, "a balance as the method", "validation_failed", again(covered));
  for (const side of sides)
    await bench.databases
      .on(side, "settlement")
      .query("DELETE FROM settlement_wallet_pages WHERE account_id = $1", [accounts.owner]);
}

const riskOf = "payments_account_risk_sources";
async function risks(bench: Bench, made: How) {
  const generation = ["payments", "payments-account-risk-source-projection"];
  const table = "event_projection_group_generations";
  const { rows } = await on(bench, "native").query(
    `SELECT FROM ${table} WHERE target_context_name = $1 AND projection_name = $2`,
    generation,
  );
  if (rows.length === 0)
    await everywhere(
      bench,
      `INSERT INTO ${table} (target_context_name, projection_name, state, updated_at) VALUES ($1, $2, 'active', '${ago(day)}')`,
      generation,
    );
  const asks = "metadata[three_d_secure_requested]";
  const why = "metadata[three_d_secure_reason_codes]";
  for (const [name, risk, orders, right, reasons] of [
    ["who is not known", null, [{}], "automatic", null],
    ["with nothing against them", {}, [{}], "automatic", null],
    ["who is held", { payout_review_hold: true }, [{}], "any", "manual-payout-review"],
    ["who was reported", { stripe_fraud_flag: true }, [{}], "any", "stripe-fraud-flag"],
    ["who is looked at", { stripe_review_open_count: 2 }, [{}], "any", "stripe-fraud-review-open"],
    ["who pays much", null, [{ total_amount: "250.00" }], "any", "high-payment-amount"],
    ["who pays a seller much", null, [{ seller_payout_amount: "250.00" }], "any", "high-dollar-seller-exposure"],
  ] as const satisfies readonly (readonly [string, Row | null, readonly Row[], string, string | null])[]) {
    await everywhere(bench, `DELETE FROM ${riskOf}`);
    if (risk) await add(bench, riskOf, { account_id: accounts.owner, updated_at: ago(day), ...risk });
    const { ask } = await paying(bench, {}, { orders });
    await does(bench, `a buyer ${name}`, 201, ask, made);
    sent(bench, `a buyer ${name}`, { [asks]: right, [why]: reasons });
  }
  await everywhere(bench, `DELETE FROM ${riskOf}`);
  if (rows.length === 0)
    await everywhere(bench, `DELETE FROM ${table} WHERE target_context_name = $1 AND projection_name = $2`, generation);
}

/** What Stripe says when it is asked for a page, and what is told of it afterwards. */
export async function replies(bench: Bench) {
  await ready(bench);
  const isPaid = { status: "complete", payment_status: "paid" } as const;
  for (const [name, change, status] of [
    ["that was paid at once", isPaid, "captured"],
    ["that was sent", { status: "complete" }, "pending-confirmation"],
    ["without a secret", { client_secret: null }, "pending-confirmation"],
    ["with an address", { url: "https://pay.example.test/go" }, "pending-confirmation"],
    ["of another amount", { amount_total: 1 }, "pending-confirmation"],
    ["in another currency", { currency: "eur" }, "pending-confirmation"],
  ] as const) {
    const { ask } = await paying(bench);
    const { native } = await does(bench, `a page ${name}`, 201, ask, { says: makes(change), times: 1 });
    tells(bench, `a page ${name}`, native, { status });
    await both(bench, `a page ${name}, again`, 201, ask);
  }
  for (const [name, says] of [
    ...unclear,
    ["a page that was paid with another amount", makes({ ...isPaid, amount_total: 1 })],
    ["a page that was paid in another currency", makes({ ...isPaid, currency: "eur" })],
    ["a page that is over", makes({ status: "expired" })],
    ["a name that is none", makes({ id: "parity" })],
    ["an answer that is too late", (path, body, side) => ({ ...makes()(path, body, side), after: 11_000 })],
  ] as readonly (readonly [string, Says])[]) {
    const { ids, ask } = await paying(bench);
    await does(bench, `${name} to a payment`, 409, ask, { says, times: 1, code: inProgress });
    await both(bench, `${name} to a payment, again`, 409, ask, inProgress);
    // Its orders stay reserved until it is known what became of it.
    const other = await paying(bench, {}, { of: ids });
    await both(bench, `${name} to a payment, then another`, 400, other.ask, conflict);
  }
  // Stripe made none, so the orders can be paid another way.
  for (const [name, says] of [
    ["that was declined", declines()],
    ["that Stripe calls wrong", always(invalid)],
  ] as const) {
    const { ids, ask } = await paying(bench);
    await does(bench, `a page ${name}`, 409, ask, { says, times: 1, code: rejected });
    await both(bench, `a page ${name}, again`, 409, ask, rejected);
    const other = await paying(bench, {}, { of: ids });
    await does(bench, `a page ${name}, then another`, 201, other.ask, { says: makes(), times: 1 });
  }

  // Nobody has a name at Stripe until it says so.
  await withoutCustomers(bench);
  const limited = "too many requests";
  for (const [name, says] of unclear.slice(0, 7)) {
    const { ask: first } = await paying(bench);
    await fails(bench, `${name} to a customer`, first, name === limited || withStatus.has(name), { says, times: 1 });
    // Its orders were given back.
    if (name === "no answer") await does(bench, "a customer after no answer", 201, first, { says: makes(), times: 2 });
    await withoutCustomers(bench);
  }
  const { ask } = await paying(bench);
  const late: Says = () => ({ ...customerOf(1), after: 11_000 });
  await fails(bench, "an answer about a customer that is too late", ask, true, { says: late, times: 1 });
  await ready(bench);
}
/** What an answer says of the payment it is about. */
export const paymentIn = (answer: Answer) => answer.json<Readonly<{ payment_id: string; status: string }>>();

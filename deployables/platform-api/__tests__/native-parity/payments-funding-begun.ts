import type { Bench } from "./bench";
import { accounts } from "./callers";
import { under } from "./environment";
import {
  align,
  amount,
  asking,
  atStripe,
  begun,
  both,
  cancelled,
  checking,
  claimed,
  does,
  fact,
  forget,
  found,
  fundingOf,
  intentOf,
  made,
  paid,
  quoted,
  quoteOf,
  ready,
  records,
  refused,
  starting,
  tells,
  type Fact,
  type Quote,
} from "./payments-funding";
import { own, saved, unanswered } from "./payments-saved";
import { everywhere } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;
const off = { SETTLEMENT_PREPAID_BALANCE_ENABLED: "" };
const conflict = "funding_identity_conflict";

/** Stripe is asked to create a payment once, and never when it may have been asked before. */
export async function beginnings(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  let n = 5_100;
  const next = () => (n += 1);

  const first = next();
  const begin = starting(bench, first, quote);
  const right = { outcome: "created", processorClientSecret: `${intentOf(first)}_secret_parity` };
  const without = { outcome: "created", processorClientSecret: null };
  const { native: begins } = await does(bench, "a payment", 201, begin, [{ body: atStripe(first, quote) }]);
  tells(bench, "a payment", begins, right);
  await both(bench, "it is started again", 201, begin, [{ body: atStripe(first, quote) }]);
  for (const [what, reply] of [
    ...unanswered,
    ["another's payment", { body: atStripe(first, quote, undefined, { metadata: {} }) }],
    ["another payment", { body: atStripe(999, quote) }],
    ["no secret", { body: atStripe(first, quote, undefined, { client_secret: null }) }],
  ] as const) {
    const name = `${what} when it is started again`;
    const { native } = await does(bench, name, 201, begin, [reply]);
    tells(bench, name, native, without);
  }
  for (const [name, body] of [
    ["another amount", { requestedAmount: "21.00" }],
    ["another currency", { currencyCode: "eur" }],
    ["another method", { paymentMethodCategory: "bank-account" }],
    ["another quote", { quoteFingerprint: "ab".repeat(32) }],
    ["a saved card", { savedInstrumentId: saved(1) }],
    ["a saved card without a name", { savedInstrumentId: "" }],
  ] as const)
    await refused(bench, `the same id for ${name}`, conflict, starting(bench, first, quote, body));
  await refused(bench, "the same id for another account", conflict, starting(bench, first, quote, {}, "stranger"));
  const unquoted = asking(bench, { fundingId: fundingOf(first) });
  await both(bench, "the same id without its quote", 201, unquoted, [{ body: atStripe(first, quote) }]);
  // The setting may have changed since. It is still told that it was started.
  await under(bench, off, async () => {
    const name = "started again while the setting is off";
    const { native } = await does(bench, name, 201, begin);
    tells(bench, name, native, without);
  });

  for (const [name, change] of [
    ["no secret", { client_secret: null }],
    ["an empty secret", { client_secret: " " }],
    ["no status", { status: null }],
    ["a name with space", { id: " pi_fund_spaced " }],
  ] as const) {
    const one = next();
    const body = atStripe(one, quote, undefined, change);
    await does(bench, `a payment with ${name}`, 201, starting(bench, one, quote), [{ body }]);
  }
  const card = { type: "card_error", code: "card_declined", message: "2 Market St" };
  for (const [what, reply] of [
    ...unanswered,
    ["a refusal", { status: 402, body: { error: card } }],
    ["a payment without a name", { body: atStripe(1, quote, undefined, { id: " " }) }],
    ["an answer that is too late", { body: atStripe(1, quote), after: 11_000 }],
  ] as const) {
    const [one, name] = [next(), `${what} to a payment`];
    const ask = starting(bench, one, quote);
    const { native } = await does(bench, name, 201, ask, [reply]);
    tells(bench, name, native, { outcome: "reconciliation-required", processorClientSecret: null });
    await both(bench, `${name}, again`, 201, ask);
  }

  // A saved card has to be one of the account's own that can be used.
  for (const [at, change] of [
    [951, {}],
    [952, { provider_customer_reference: null }],
    [953, { readiness: "setup-required" }],
    [954, { payment_method_category: "bank-account" }],
    [955, { account_id: accounts.stranger }],
    [956, { removed_at: ago(day) }],
  ] as const)
    await own(bench, at, change);
  for (const at of [951, 952]) {
    const one = next();
    const ask = starting(bench, one, quote, { savedInstrumentId: saved(at) });
    await does(bench, `with the saved card ${at}`, 201, ask, [{ body: atStripe(one, quote, "requires_confirmation") }]);
    await refused(bench, `with the saved card ${at}, then without`, conflict, starting(bench, one, quote));
  }
  for (const at of [953, 954, 955, 956, 999]) {
    const ask = starting(bench, next(), quote, { savedInstrumentId: saved(at) });
    await refused(bench, `with the saved card ${at}`, "funding_instrument_unavailable", ask);
  }
  const unnamed = next();
  const nameless = starting(bench, unnamed, quote, { savedInstrumentId: "" });
  await does(bench, "with a saved card without a name", 201, nameless, [{ body: atStripe(unnamed, quote) }]);

  await histories(bench, next, quote);
  await proofs(bench, next, quote);
}

/** What either host has left on record of a payment before it is asked for again. */
async function histories(bench: Bench, next: () => number, quote: Quote) {
  type Kept = readonly [string, number, (one: number) => readonly Fact[], ((one: number) => readonly Reply[])?];
  const kept: readonly Kept[] = [
    ["only a quote", 201, (one) => [quoted(one, quote)], (one) => [{ body: atStripe(one, quote) }]],
    ["a claim that nobody answered for", 201, (one) => [quoted(one, quote), claimed()]],
    ["money that arrived", 201, (one) => [...begun(one, quote), paid()]],
    ["a payment that was cancelled", 201, (one) => [...begun(one, quote), cancelled()]],
    ["another account's quote", 400, (one) => [quoted(one, quote, { accountId: accounts.stranger })]],
    ["another quote", 400, (one) => [quoted(one, quote, { quoteFingerprint: "ab".repeat(32) })]],
  ];
  for (const [name, status, facts, replies] of kept) {
    const one = next();
    await records(bench, one, facts(one));
    await does(bench, `a payment with ${name}`, status, starting(bench, one, quote), replies?.(one));
  }
  // Its amount was counted before: for it, for somebody else, for another amount, or not any more.
  for (const [name, account, of, isReleased, status] of [
    ["counts already", accounts.owner, amount, false, 201],
    ["counts for another account", accounts.stranger, amount, false, 400],
    ["counts as another amount", accounts.owner, "19.00", false, 400],
    ["does not count any more", accounts.owner, amount, true, 400],
  ] as const) {
    const one = next();
    await everywhere(
      bench,
      `INSERT INTO payments_wallet_funding_creation_reservations
          (funding_id, account_id, requested_amount, released, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [fundingOf(one), account, of, isReleased, ago(day)],
    );
    const replies = status === 201 ? [{ body: atStripe(one, quote) }] : [];
    await does(bench, `an amount that ${name}`, status, starting(bench, one, quote), replies);
  }
  await forget(bench);
}

/** Nothing is made at Stripe while a proof of its test mode is under way, or when nobody can tell. */
async function proofs(bench: Bench, next: () => number, quote: Quote) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  const control = bench.databases.control();
  const open = { outcome: "reconciliation-required" };
  await control.query(
    `INSERT INTO evidence_window (window_id, state, opened_at, expires_at, retention_seconds, observed_mode, version)
      VALUES (repeat('a', 32), 'open', now(), now() + interval '1 hour', 3600, 'test', 1)`,
  );
  const during = starting(bench, next(), quote);
  const { native } = await does(bench, "a payment during a proof", 201, during);
  tells(bench, "a payment during a proof", native, open);
  await control.query("DELETE FROM evidence_window");
  await both(bench, "a payment during a proof, afterwards", 201, during);

  // The TypeScript API can still tell, so only what the native host does is looked at.
  const name = "a payment when nobody can tell of a proof";
  const unknown = starting(bench, next(), quote);
  await control.query("REVOKE SELECT ON evidence_window FROM platform_api_native");
  stripe.answers([]);
  tells(bench, name, await compare.alone(name, "native", unknown, "front", 201), open);
  const asked = stripe.asked().native.length;
  compare.note(name, asked === 0 ? null : `asked Stripe ${asked} times`);
  await control.query("GRANT SELECT ON evidence_window TO platform_api_native");
  await compare.alone(`${name}, on the other side`, "typescript", unknown, "front", 201);
  await align(bench);
}

/** How a payment stands is asked by its name at Stripe, or by ours where Stripe's is not known. */
export async function standings(bench: Bench) {
  await ready(bench);
  const quote = await quoteOf(bench);
  let n = 5_300;
  const next = () => (n += 1);
  /** Stripe has the payment like this, whatever it is asked for. */
  const has =
    (one: number, intent: Row) =>
    (path: string): Reply => {
      if (path.includes("/search")) return found(intent);
      if (path.startsWith("/v1/charges/")) return { body: { id: `ch_fund_${one}`, object: "charge" } };
      return { body: intent };
    };
  const stands = async (name: string, state: string, one: number, intent: Row, confirms = false) => {
    for (const time of ["", ", again"]) {
      const { native } = await does(bench, `${name}${time}`, 200, checking(bench, one), [], { says: has(one, intent) });
      const told = native.json<Readonly<{ paymentState: string; confirmation: unknown }>>();
      bench.compare.note(name, told.paymentState === state ? null : `stands as ${told.paymentState}, not ${state}`);
      const is = told.confirmation !== null;
      bench.compare.note(name, is === confirms ? null : `can${is ? "" : "not"} be confirmed`);
    }
  };
  const declined = { last_payment_error: { code: "card_declined", message: "2 Market St" } };
  const ways: readonly (readonly [string, string, string, Row?, boolean?])[] = [
    ["one that nobody paid", "ready", "requires_payment_method", {}, true],
    ["one to confirm", "ready", "requires_confirmation", {}, true],
    ["one with a step to do", "ready", "requires_action", {}, true],
    ["one without a secret", "unknown", "requires_action", { client_secret: null }],
    ["one that is under way", "processing", "processing"],
    ["one that is only reserved", "processing", "requires_capture"],
    ["one that was declined", "declined", "requires_payment_method", declined, true],
    ["one that is paid", "captured", "succeeded"],
    ["one that is canceled", "closed", "canceled"],
    ["one in a state nobody knows", "unknown", "parity_new"],
    ["one that is paid in part", "unknown", "succeeded", { amount_received: 1 }],
    ["one that is paid in euros", "unknown", "succeeded", { currency: "eur" }],
  ];
  for (const [name, state, status, change = {}, confirms = false] of ways) {
    const [one, lost] = [next(), next()];
    await records(bench, one, begun(one, quote));
    await stands(name, state, one, atStripe(one, quote, status, change), confirms);
    await records(bench, lost, [quoted(lost, quote), claimed()]);
    await stands(`${name}, by our name`, state, lost, atStripe(lost, quote, status, change), confirms);
  }

  for (const [name, reply] of unanswered) {
    const [one, lost] = [next(), next()];
    await records(bench, one, begun(one, quote));
    await does(bench, `${name} to a check`, 200, checking(bench, one), [reply]);
    await records(bench, lost, [quoted(lost, quote), claimed()]);
    await does(bench, `${name} to a check by our name`, 200, checking(bench, lost), [reply]);
  }
  type Kept = readonly [string, number, (one: number) => readonly Fact[], ((one: number) => Reply)?];
  const kept: readonly Kept[] = [
    ["one that was only quoted", 200, (one) => [quoted(one, quote)]],
    ["one whose money arrived", 200, (one) => [...begun(one, quote), paid()]],
    ["one that was cancelled", 200, (one) => [...begun(one, quote), cancelled()]],
    ["one that Stripe never had", 200, (one) => [quoted(one, quote), claimed()], () => found()],
    [
      "one that Stripe has twice",
      200,
      (one) => [quoted(one, quote), claimed()],
      (one) => found(atStripe(one, quote), atStripe(1, quote, undefined, { metadata: { payment_id: fundingOf(one) } })),
    ],
    ["another account's", 404, (one) => [quoted(one, quote, { accountId: accounts.stranger }), claimed(), made(one)]],
  ];
  for (const [name, status, facts, reply] of kept) {
    const one = next();
    await records(bench, one, facts(one));
    await does(bench, name, status, checking(bench, one), [], reply && { says: () => reply(one) });
  }

  const paused = next();
  await records(bench, paused, begun(paused, quote));
  await under(bench, off, async () => {
    await stands("one while the setting is off", "unavailable", paused, atStripe(paused, quote));
    await stands("money that arrives while it is off", "captured", paused, atStripe(paused, quote, "succeeded"));
  });
  const unread = next();
  await records(bench, unread, [quoted(unread, quote), fact("parity-noted", {})]);
  await does(bench, "a check with an event of an unknown kind", 500, checking(bench, unread));
  await does(bench, "a start with an event of an unknown kind", 500, starting(bench, unread, quote));
  const unquoted = next();
  await records(bench, unquoted, [claimed()]);
  await does(bench, "a check of what was claimed without a quote", 404, checking(bench, unquoted));
}

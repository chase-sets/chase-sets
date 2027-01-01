import { taking } from "./added-money";
import type { Bench } from "./bench";
import { accounts } from "./callers";
import {
  amount,
  asking,
  atStripe,
  begun,
  both,
  cancelled,
  checking,
  claimed,
  codeOf,
  does,
  fact,
  forget,
  found,
  fundingOf,
  intentOf,
  quoted,
  quoteOf,
  ready,
  records,
  refused,
  returning,
  starting,
  tells,
  type Fact,
  type Quote,
} from "./payments-funding";
import { arrives, refundAt } from "./payments-funding-refunds";
import { canFund, oneFunding, walletFundings } from "./payments-reads";
import { own, saved, unanswered } from "./payments-saved";
import { add, everywhere, on } from "./payments-webhook";
import { stripeOf } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day } from "./times";

type Row = Readonly<Record<string, unknown>>;
export const byBank = { paymentMethodCategory: "bank-account" } as const;
/** What the same amount costs from a bank account. */
export const debitOf = (bench: Bench, of = amount) => quoteOf(bench, of, byBank.paymentMethodCategory);
/** The debit `n`, which was started before. */
export const debited = (n: number, quote: Quote) => begun(n, quote, byBank);
export const refusedBy = (reason: string) => fact("failed", { occurredAt: ago(day / 2), reason });
export const underWay = () => fact("authorized", { occurredAt: ago(day / 2) });

/** It counts against its account's limit, or did. */
export const counts = (bench: Bench, n: number, change: Row = {}) =>
  add(bench, "payments_wallet_funding_creation_reservations", {
    funding_id: fundingOf(n),
    account_id: accounts.owner,
    requested_amount: amount,
    created_at: ago(day),
    payment_method_category: "bank-account",
    ...change,
  });
/** Whether it counts on the native side now. */
export async function isCounted(bench: Bench, name: string, n: number, right: boolean) {
  const { rows } = await on(bench, "native").query<{ released: boolean }>(
    "SELECT released FROM payments_wallet_funding_creation_reservations WHERE funding_id = $1",
    [fundingOf(n)],
  );
  const is = rows[0] && !rows[0].released;
  bench.compare.note(name, is === right ? null : `${is ? "counts" : "does not count"} against the limit`);
}

/** Money is taken from a bank account where the limits allow it, and each payment is asked of Stripe once. */
export async function debits(bench: Bench) {
  const { compare, at } = bench;
  await ready(bench);
  const card = await quoteOf(bench);
  const [not, conflict] = ["funding_method_not_allowed", "funding_identity_conflict"];
  for (const [methods, allowed, other] of [
    [["bank-account"], byBank, { paymentMethodCategory: "card" }],
    [["card"], { paymentMethodCategory: "card" }, byBank],
  ] as const) {
    await taking(bench, methods);
    await compare.same(`what can be added by ${methods[0]}`, 200, at(canFund, "owner"));
    await does(bench, `a quote with ${methods[0]}`, 200, asking(bench, allowed));
    await refused(bench, `a quote with no ${other.paymentMethodCategory}`, not, asking(bench, other));
  }
  await taking(bench, ["bank-account", "card"]);
  await compare.same("what can be added by both", 200, at(canFund, "owner"));
  for (const method of ["link", "", "bank_account"])
    await refused(bench, `a quote by ${method || "nothing"}`, not, asking(bench, { paymentMethodCategory: method }));
  for (const [of, charged] of [
    ["5.00", "5.03"],
    ["10.00", "10.06"],
    ["50.00", "50.26"],
  ] as const) {
    const { processor_amount: is } = await debitOf(bench, of);
    compare.note(`a debit for ${of}`, is === charged ? null : `comes to ${is}, not ${charged}`);
  }
  const quote = await debitOf(bench);

  let n = 6_900;
  const next = () => (n += 1);
  // Both are quoted under one id. What is started first is what it stays.
  const first = next();
  for (const body of [byBank, { paymentMethodCategory: "card" }])
    await does(bench, "two quotes for one id", 200, asking(bench, { fundingId: fundingOf(first), ...body }));
  const begin = starting(bench, first, quote, byBank);
  const { native } = await does(bench, "a debit", 201, begin, [{ body: atStripe(first, quote) }]);
  tells(bench, "a debit", native, { outcome: "created", processorClientSecret: `${intentOf(first)}_secret_parity` });
  await isCounted(bench, "a debit", first, true);
  await both(bench, "a debit, again", 201, begin, [{ body: atStripe(first, quote) }]);
  await refused(bench, "the same id by card", conflict, starting(bench, first, card));
  await refused(bench, "the same id by card for the debit's quote", conflict, starting(bench, first, quote));
  await both(bench, "a quote of the other method", 409, starting(bench, next(), card, byBank));

  for (const [what, reply] of [
    ...unanswered,
    [
      "a refusal",
      { status: 402, body: { error: { type: "card_error", code: "card_declined", message: "2 Market St" } } },
    ],
  ] as const) {
    const [one, name] = [next(), `${what} to a debit`];
    const ask = starting(bench, one, quote, byBank);
    const { native } = await does(bench, name, 201, ask, [reply]);
    tells(bench, name, native, { outcome: "reconciliation-required", processorClientSecret: null });
    await both(bench, `${name}, again`, 201, ask);
    await isCounted(bench, name, one, true);
  }

  // A saved method is only used for what it is.
  for (const [at, change] of [
    [961, { payment_method_category: "bank-account" }],
    [962, { payment_method_category: "bank-account", provider_customer_reference: null }],
    [963, { payment_method_category: "bank-account", removed_at: ago(day) }],
    [964, {}],
  ] as const)
    await own(bench, at, change);
  for (const at of [961, 962]) {
    const [one, body] = [next(), { ...byBank, savedInstrumentId: saved(at) }];
    const ask = starting(bench, one, quote, body);
    await does(bench, `from the saved account ${at}`, 201, ask, [{ body: atStripe(one, quote, "processing") }]);
  }
  for (const at of [963, 964, 999]) {
    const ask = starting(bench, next(), quote, { ...byBank, savedInstrumentId: saved(at) });
    await refused(bench, `from the saved method ${at}`, "funding_instrument_unavailable", ask);
  }

  // What Stripe's form goes on with is told only while somebody has to go on.
  for (const [name, facts, goesOn] of [
    ["one that waits", [], true],
    ["one that is under way", [underWay()], false],
    ["one that was refused", [refusedBy("insufficient-funds")], false],
    ["one that is tried again", [refusedBy("debit-refused"), underWay()], false],
    ["one that was cancelled", [refusedBy("account-unavailable"), cancelled()], false],
  ] as const satisfies readonly (readonly [string, readonly Fact[], boolean])[]) {
    const one = next();
    await records(bench, one, [...debited(one, quote), ...facts]);
    const replies = goesOn ? [{ body: atStripe(one, quote) }] : [];
    await does(bench, `${name}, started again`, 201, starting(bench, one, quote, byBank), replies);
    await compare.same(`${name}, read`, 200, at(oneFunding(one), "owner"));
  }

  await room(bench, next);
  await listed(bench, next(), quote);
  await forget(bench);
  await taking(bench, null);
}

/** A debit counts for as long as it is on its way, and a card only for thirty days. */
async function room(bench: Bench, next: () => number) {
  const ten = { ...byBank, requestedAmount: "10.00" };
  const full = "funding_rolling_limit_exceeded";
  const quote = await debitOf(bench, "10.00");
  const long = { requested_amount: "1990.00", created_at: ago(31 * day) };
  for (const [name, change, isFull] of [
    ["a debit of long ago", {}, true],
    ["a debit of long ago that ended", { released: true }, false],
    ["a card of long ago", { payment_method_category: "card" }, false],
  ] as const) {
    await forget(bench);
    await counts(bench, next(), { ...long, ...change });
    await does(bench, `the last ten beside ${name}`, 200, asking(bench, ten));
    const more = asking(bench, { ...byBank, requestedAmount: "10.01" });
    if (isFull) await refused(bench, `a cent more beside ${name}`, full, more);
    else await does(bench, `a cent more beside ${name}`, 200, more);
  }
  await forget(bench);
  const old = next();
  await counts(bench, old, long);
  const one = next();
  await does(bench, "a debit of the last ten", 201, starting(bench, one, quote, ten), [{ body: atStripe(one, quote) }]);
  const other = starting(bench, next(), quote, ten);
  const { native } = await does(bench, "another debit beside it", 400, other);
  const is = codeOf(native);
  bench.compare.note("another debit beside it", is === full ? null : `is refused for ${is}, not ${full}`);
  await refused(bench, "a quote beside it", full, asking(bench, { ...byBank, requestedAmount: "5.00" }));
  // Once it has arrived it is one of long ago.
  for (const [state, isFull] of [
    [{ capturedAt: null }, true],
    [{ capturedAt: ago(day) }, false],
  ] as const) {
    await everywhere(bench, "DELETE FROM payments_wallet_funding_pages WHERE funding_id = $1", [fundingOf(old)]);
    await add(bench, "payments_wallet_funding_pages", {
      funding_id: fundingOf(old),
      account_id: accounts.owner,
      state: JSON.stringify(state),
      status: "authorized",
      processor_payment_reference: intentOf(old),
      last_stream_version: 4,
      updated_at: ago(day),
    });
    const name = `a quote beside one that ${isFull ? "did not arrive" : "arrived"}`;
    const ask = asking(bench, { ...byBank, requestedAmount: "5.00" });
    if (isFull) await refused(bench, name, full, ask);
    else await does(bench, name, 200, ask);
  }
  await everywhere(bench, "DELETE FROM payments_wallet_funding_pages WHERE funding_id = $1", [fundingOf(old)]);
}

/** The list says why a debit failed until its money arrives, and until when it can be paid back. */
async function listed(bench: Bench, n: number, quote: Quote) {
  const [, kept] = quoted(n, quote, byBank);
  const state = {
    quote: kept,
    status: "failed",
    processorPaymentReference: intentOf(n),
    processorRedirectUrl: null,
    submissionClaimed: true,
    capturedAt: null,
    refundedAmount: "0.00",
    refunds: {},
    disputes: {},
  };
  for (const [name, change] of [
    ["that waits", { status: "pending-confirmation" }],
    ["that was refused", { bankFailure: "insufficient-funds", bankFailedAt: ago(day) }],
    ["that arrived after all", { bankFailure: "debit-refused", bankFailedAt: ago(day), capturedAt: ago(day / 2) }],
  ] as const) {
    await everywhere(bench, "DELETE FROM payments_wallet_funding_pages WHERE funding_id = $1", [fundingOf(n)]);
    await add(bench, "payments_wallet_funding_pages", {
      funding_id: fundingOf(n),
      account_id: accounts.owner,
      state: JSON.stringify({ ...state, ...change }),
      status: "failed",
      processor_payment_reference: intentOf(n),
      last_stream_version: 4,
      updated_at: ago(day),
    });
    await bench.compare.same(`a list with a debit ${name}`, 200, bench.at(walletFundings, "owner"));
  }
  await everywhere(bench, "DELETE FROM payments_wallet_funding_pages WHERE funding_id = $1", [fundingOf(n)]);
}

const because = (code: string) => ({ last_payment_error: { code, message: "2 Market St" } });
const canceled = (n: number, quote: Quote): Reply => ({ body: atStripe(n, quote, "canceled") });

/** How a debit stands. One that failed is closed at Stripe, where it could be tried again. */
export async function standings(bench: Bench) {
  await ready(bench);
  await taking(bench, ["card", "bank-account"]);
  const quote = await debitOf(bench);
  const { compare } = bench;
  let n = 6_400;
  const refusedOnes = [
    ["for want of money", because("insufficient_funds")],
    ["for a closed account", because("account_closed")],
    ["for an account that cannot be used", because("bank_account_unusable")],
    ["for no account", because("no_account")],
    ["for anything else", because("debit_not_authorized")],
  ] as const;
  type Way = readonly [
    name: string,
    state: string,
    status: string,
    change: Row,
    closes?: (n: number) => Reply,
    counted?: boolean,
  ];
  const again =
    (status: string, change: Row = {}) =>
    (n: number) => ({ body: atStripe(n, quote, status, change) });
  const broke = because("insufficient_funds");
  const unpaid = "requires_payment_method";
  const ways: readonly Way[] = [
    ["one that nobody confirmed", "ready", unpaid, {}],
    ["one to confirm", "ready", "requires_confirmation", {}],
    ["one that is under way", "processing", "processing", {}],
    ["one that is under way once more", "processing", "processing", broke],
    ["one that is paid", "captured", "succeeded", {}],
    ["one that is canceled", "closed", "canceled", {}, undefined, false],
    ["one that is paid in part", "unknown", "succeeded", { amount_received: 1 }],
    ...refusedOnes.map(
      ([why, change]): Way => [`one that failed ${why}`, "closed", unpaid, change, (n) => canceled(n, quote), false],
    ),
    ...unanswered.map(
      ([what, reply]): Way => [`one that failed, and ${what} to its end`, "unknown", unpaid, broke, () => reply],
    ),
    ["one that failed and is tried again", "processing", unpaid, broke, again("processing")],
    ["one that failed and is paid", "captured", unpaid, broke, again("succeeded")],
    ["one that failed and stays open", "unknown", unpaid, broke, again(unpaid, broke)],
    ["one that failed and waits again", "ready", unpaid, broke, again("requires_confirmation")],
    ["one that failed and ends with other money", "unknown", unpaid, broke, again("canceled", { amount: 1 })],
  ];
  /** What was on record before, and whether its amount counted. */
  const before: readonly (readonly [string, readonly Fact[], boolean])[] = [
    ["", [], true],
    [" after it was under way", [underWay()], true],
    [" after it was refused", [refusedBy("debit-refused")], true],
    [" after it was given up", [refusedBy("never_created")], false],
  ];
  for (const [what, facts, wasCounted] of before)
    for (const [way, state, status, change, closes, counted = true] of ways) {
      n += 1;
      const [one, name] = [n, way + what];
      await records(bench, one, [...debited(one, quote), ...facts]);
      await counts(bench, one, { released: !wasCounted });
      const intent = atStripe(one, quote, status, change);
      const says = (path: string): Reply => {
        if (path.endsWith("/cancel")) return closes?.(one) ?? { status: 500 };
        if (path.startsWith("/v1/charges/")) return { body: { id: `ch_fund_${one}`, object: "charge" } };
        return { body: intent };
      };
      const { native } = await does(bench, name, 200, checking(bench, one), [], { says });
      const { paymentState } = native.json<Readonly<{ paymentState: string }>>();
      // Nobody is asked to confirm one that was refused before.
      const right = state === "ready" && facts.some(([kind]) => kind.endsWith("-failed")) ? "unknown" : state;
      compare.note(name, paymentState === right ? null : `stands as ${paymentState}, not ${right}`);
      if (wasCounted) await isCounted(bench, name, one, counted);
    }
  // Its name at Stripe was lost, and it is found by ours.
  for (const [status, change, right] of [
    ["processing", {}, "processing"],
    [unpaid, broke, "closed"],
  ] as const) {
    n += 1;
    const one = n;
    const name = `one that is found ${right}`;
    await records(bench, one, [quoted(one, quote, byBank), claimed()]);
    await counts(bench, one);
    const says = (path: string) =>
      path.endsWith("/cancel") ? canceled(one, quote) : found(atStripe(one, quote, status, change));
    const { native } = await does(bench, name, 200, checking(bench, one), [], { says });
    const { paymentState } = native.json<Readonly<{ paymentState: string }>>();
    compare.note(name, paymentState === right ? null : `stands as ${paymentState}, not ${right}`);
  }
  await forget(bench);
  await taking(bench, null);
}

/** A bank takes money back for 180 days from the quote. A refund that was asked for by then goes on. */
export async function refunds(bench: Bench) {
  await ready(bench);
  const quote = await debitOf(bench);
  const late = "funding_bank_refund_expired";
  const since = (days: number, more = 0) => ({
    ...byBank,
    quotedAt: new Date(Date.now() - days * day + more).toISOString(),
  });
  const minute = 60_000;
  for (const [n, name, change, isLate] of [
    [6_801, "a debit of 179 days", since(179), false],
    [6_802, "a debit of almost 180 days", since(180, 2 * minute), false],
    [6_803, "a debit of 180 days", since(180), true],
    [6_804, "a card of 181 days", { quotedAt: since(181).quotedAt }, false],
  ] as const) {
    await arrives(bench, n, quote, change);
    const ask = returning(bench, n);
    await bench.compare.same(`${name}, read`, 200, bench.at(oneFunding(n), "owner"));
    if (isLate) await refused(bench, name, late, ask);
    else await does(bench, name, 202, ask, [{ body: refundAt(n) }]);
  }
  // It was asked for in time, and nobody knows what became of it.
  const n = 6_805;
  await arrives(bench, n, quote, since(180, 20_000));
  await does(bench, "a refund in time", 202, returning(bench, n), [{ ends: "unsaid" }]);
  await new Promise((resolve) => setTimeout(resolve, 21_000));
  await both(bench, "the same refund later", 202, returning(bench, n));
  await refused(bench, "another refund later", late, returning(bench, n, { refund: 6_806 }));
}

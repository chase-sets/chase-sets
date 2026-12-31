import { everyCaller, type Bench, type Subject } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import { besidePolicies } from "./settlement-changes";
import { decided, payout } from "./settlement-fixtures";
import { settlement } from "./settlement-subject";
import { keys, type Reply, type StripeStandIns } from "./stripe";
import { ago, day, hour } from "./times";

type Row = Readonly<Record<string, unknown>>;

/** The routes that ask Stripe, on two hosts that were each given an account at a stand-in for it. */
export const settlementAtStripe: Subject = {
  ...settlement,
  grants: {
    ...settlement.grants,
    settlement: [
      ...(settlement.grants.settlement ?? []),
      // A seller is told when their payouts go somewhere else, whoever sees it first.
      "SELECT, INSERT, UPDATE ON notification_outbox",
      "USAGE ON SEQUENCE notification_outbox_outbox_id_seq",
    ],
    identity: ["SELECT ON identity_accounts"],
  },
  asksStripe: true,
};

const [forecast, money, provider] = ["/payouts/platform-balance-forecast", "/money-health", "/provider-health"];
export const preview = "/payouts/preview";
const operator: CallerName = "platform admin";

export const stripeOf = ({ stripe }: Bench): StripeStandIns => {
  if (!stripe) throw new Error("no stand-in for Stripe was started");
  return stripe;
};

/** Waits until each side has asked Stripe so many times since it was last said what it answers. */
export async function asking(bench: Bench, times: number) {
  const until = Date.now() + 20_000;
  while (Object.values(stripeOf(bench).asked()).some(({ length }) => length < times)) {
    if (Date.now() > until) throw new Error(`Stripe was not asked ${times} times`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Both sides answer the same after asking Stripe for the same, once for every reply. */
export async function asks(bench: Bench, name: string, status: number, ask: Ask, replies: readonly Reply[]) {
  const stripe = stripeOf(bench);
  stripe.answers(replies);
  const answers = await bench.compare.same(name, status, ask);
  bench.compare.note(name, stripe.difference(replies.length));
  return answers;
}

export const balance = (...available: readonly unknown[]): Reply => ({
  body: { object: "balance", available, livemode: false, pending: [{ amount: 7, currency: "usd" }] },
});
export const usd = (amount: unknown) => ({ amount, currency: "usd", source_types: { card: amount } });
export const plenty = balance(usd(1_234_567));

export async function callers(bench: Bench) {
  const stripe = stripeOf(bench);
  stripe.answers([], plenty);
  await everyCaller(
    bench,
    ["payouts.reconcile", "payouts.platform.view"],
    [
      ["GET", forecast, 200],
      ["GET", money, 200],
      ["GET", provider, 200],
      ["POST", preview, 200, { needs: ["payouts.request"], body: { amount: "10.00" } }],
    ],
  );
  bench.compare.note("every caller", stripe.difference());
  bench.compare.note("Stripe at all", stripe.asked().native.length > 0 ? null : "was not asked");
}

/** What a balance may look like, and what is on its way beside it. */
export async function balances(bench: Bench) {
  const { compare, at, databases } = bench;
  const told = async (name: string, reply: Reply, amount: string) => {
    const { native } = await asks(bench, name, 200, at(forecast, operator), [reply]);
    const said = native.json<Readonly<{ available_amount: string }>>().available_amount;
    compare.note(name, said === amount ? null : `says ${said}`);
  };
  await told("a balance", plenty, "12345.67");
  await told("nothing", balance(usd(0)), "0.00");
  await told("money owed to Stripe", balance(usd(-1_005)), "-10.05");
  await told("several", balance(usd(500), { amount: 9, currency: "eur" }, usd(-20)), "4.80");
  await told("another currency", balance({ amount: 9, currency: "USD" }), "0.00");
  await told("no entries", balance(), "0.00");
  await told("no list", { body: { object: "balance" } }, "0.00");
  await told("a list of null", { body: { available: null } }, "0.00");
  await told("an entry without an amount", balance({ currency: "usd" }, usd(null), usd(3)), "0.03");
  await told("entries that are none", balance("usd", 7, usd(3)), "0.03");
  await told("no object", { body: [] }, "0.00");
  await told("another status that is good", { ...plenty, status: 201 }, "12345.67");
  await told("a balance that is slow", { ...plenty, after: 1_500 }, "12345.67");

  const rows = [
    payout(900, { status: "in-transit", completed_at: null, net_amount: "1000.01" }),
    payout(901, { status: "in-transit", completed_at: null, net_amount: "9.99", currency_code: "eur" }),
    payout(902, { status: "in-transit", completed_at: null, net_amount: "0.00", account_id: accounts.stranger }),
  ];
  for (const side of sides)
    for (const row of rows) await insert(databases.on(side, "settlement"), "settlement_payout_pages", row);
  await told("more on its way", plenty, "12345.67");
  for (const side of sides)
    await databases
      .on(side, "settlement")
      .query("UPDATE settlement_payout_pages SET net_amount = '-0.01' WHERE payout_id = $1", [id("pay", 902)]);
  await asks(bench, "a payout nobody can send", 400, at(forecast, operator), [plenty]);
  for (const side of sides)
    await databases
      .on(side, "settlement")
      .query("DELETE FROM settlement_payout_pages WHERE payout_id = ANY($1)", [rows.map((row) => row.payout_id)]);
}

/** Whatever goes wrong at Stripe is asked for once, and is one and the same answer. */
export async function failures(bench: Bench) {
  const { at, compare } = bench;
  const words = "parity-stripe-words";
  const error = { error: { code: "parity", message: words, type: "invalid_request_error" } };
  const secret = Buffer.from(`${keys.secret}:`).toString("base64");
  for (const [name, reply] of [
    ["a key nobody knows", { status: 401, body: error }],
    ["a key that may not", { status: 403, body: error }],
    ["too many requests", { status: 429, body: error }],
    ["a failure of Stripe's", { status: 500, body: error }],
    ["a failure without words", { status: 503, body: "" }],
    ["a page", { body: "<html></html>" }],
    ["no body", { body: "" }],
    ["null", { body: "null" }],
    ["a list that is none", { body: { available: {} } }],
    ["a word for a list", { body: { available: "usd" } }],
    ["an entry that is null", balance(usd(5), null)],
    ["half an answer", { ...plenty, ends: "early" }],
    ["no answer", { ends: "unsaid" }],
    ["an answer that is too late", { ...plenty, after: 11_000 }],
  ] as const satisfies readonly (readonly [string, Reply])[])
    for (const path of name === "a page" || name === "no answer" ? [forecast, money] : [forecast]) {
      const { native } = await asks(bench, `${name}: ${path}`, 500, at(path, operator), [reply]);
      compare.note(name, native.text.includes(words) ? "tells what Stripe said" : null);
    }
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, keys.secret, secret])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden.slice(0, 7)}` : null);
}

type Health = Readonly<{
  negative_balance_accounts: readonly Row[];
  negative_balance_total: number;
  balance_credit_shortfalls: readonly Row[];
  closed_account_balances_status: string;
  closed_account_balances: readonly Row[] | null;
  closed_account_balances_total: number | null;
}>;

const wallet = (n: number, change: Row = {}): Row => ({
  account_id: id("acc", n),
  currency_code: "usd",
  pending_balance_amount: "0.00",
  available_balance_amount: "5.00",
  total_credited_amount: "5.00",
  total_debited_amount: "0.00",
  opened_at: ago(90 * day),
  updated_at: ago(n * hour),
  ...change,
});

/** The wallets that owe money or were closed with some left, and the payments that took what was not there. */
export async function health(bench: Bench) {
  const { compare, at, databases } = bench;
  const on = (side: Side) => databases.on(side, "settlement");
  const add = async (table: string, rows: readonly Row[]) => {
    for (const side of sides) for (const row of rows) await insert(on(side), table, row);
  };
  const close = async (from: number, to: number) => {
    for (const side of sides)
      await databases.on(side, "identity").query(
        `INSERT INTO identity_accounts (account_id, name, display_name, account_type, status)
          SELECT 'acc_01H0000000' || lpad(n::text, 16, '0'), 'n', 'n', 'personal', 'closed'
          FROM generate_series($1::int, $2::int) AS n`,
        [from, to],
      );
  };
  const told = async (name: string, status = "ok") => {
    const { native } = await asks(bench, name, 200, at(money, operator), [plenty]);
    const said = native.json<Health>();
    const { closed_account_balances_status: is } = said;
    compare.note(name, is === status ? null : `says ${is}`);
    return said;
  };
  const right = (name: string, said: unknown, expected: unknown) =>
    compare.note(name, JSON.stringify(said) === JSON.stringify(expected) ? null : `is ${JSON.stringify(said)}`);

  await told("as it was seeded");

  // Two owe since the same moment, one since nobody knows when, and there are more than are shown.
  const owes = (n: number, change: Row = {}) =>
    wallet(n, {
      available_balance_amount: "-3.50",
      negative_balance_status: "negative",
      negative_balance_started_at: ago(Math.floor(n / 2) * hour),
      ...change,
    });
  await add("settlement_wallet_pages", [
    ...Array.from({ length: 30 }, (_, n) => owes(2_000 + n)),
    owes(2_040, { negative_balance_started_at: null }),
    owes(2_041, { negative_balance_status: "collections", collections_escalated_at: ago(day) }),
    // It does not owe any more.
    owes(2_042, { available_balance_amount: "0.00", negative_balance_status: "in-good-standing" }),
  ]);
  const paid = (n: number, account: number, posted: number, change: Row = {}): Row => ({
    ledger_entry_id: `led_balance_credit_${id("pmt", n)}`,
    account_id: id("acc", account),
    kind: "platform-purchase",
    direction: "debit",
    amount: "3.50",
    currency_code: "usd",
    funds_status: "available",
    payment_id: id("pmt", n),
    posted_at: ago(posted),
    updated_at: ago(posted),
    ...change,
  });
  const lapsed = (n: number, reason: string): Row => ({
    hold_id: `hold_balance_credit_${id("pmt", n)}`,
    account_id: id("acc", 2_000),
    payment_id: id("pmt", n),
    amount: "3.50",
    currency_code: "usd",
    status: "released",
    placed_at: ago(5_000 * hour),
    released_at: ago(4_000 * hour),
    release_reason: reason,
    updated_at: ago(4_000 * hour),
  });
  const begun = 1_000 * hour;
  await add("settlement_ledger_entry_pages", [
    paid(1, 2_000, begun),
    paid(2, 2_000, begun - hour),
    paid(3, 2_001, begun - hour),
    // Before it owed anything: listed only where the hold had lapsed.
    paid(4, 2_000, begun + hour),
    paid(5, 2_000, begun + hour),
    paid(6, 2_000, begun + hour),
    paid(7, 2_040, hour),
    paid(8, 2_042, hour),
    paid(9, 2_000, hour, { ledger_entry_id: "led_another" }),
    paid(10, 2_000, hour, { direction: "credit" }),
    paid(11, 2_000, hour, { kind: "sale" }),
  ]);
  await add("settlement_wallet_spend_holds", [lapsed(5, "expired"), lapsed(6, "captured"), lapsed(1, "captured")]);
  const owing = await told("accounts that owe");
  compare.note("those that owe", owing.negative_balance_accounts.length === 25 ? null : "are not 25");
  compare.note("all that owe", owing.negative_balance_total > 31 ? null : `are ${owing.negative_balance_total}`);
  const short = owing.balance_credit_shortfalls.map(({ payment_id }) => payment_id);
  right(
    "payments that took what was not there",
    short,
    [3, 2, 1, 5].map((n) => id("pmt", n)),
  );
  await add(
    "settlement_ledger_entry_pages",
    Array.from({ length: 30 }, (_, n) => paid(100 + n, 2_000, Math.floor(n / 2) * hour)),
  );
  const { balance_credit_shortfalls: many } = await told("more of them than are shown");
  compare.note("those shown", many.length === 25 ? null : `are ${many.length}`);

  await close(3_000, 3_010);
  const left = (n: number, change: Row = {}) => wallet(n, change);
  const nothing = { available_balance_amount: "0.00" };
  await add("settlement_wallet_pages", [
    left(3_000, nothing),
    left(3_001),
    left(3_002, { ...nothing, pending_balance_amount: "1.00" }),
    left(3_003, { ...nothing, prepaid_balance_amount: "2.00" }),
    // What it owes is what it has yet to get.
    left(3_004, { available_balance_amount: "-1.00", pending_balance_amount: "1.00" }),
    left(3_005, { updated_at: null }),
    left(3_006, { available_balance_amount: "-1.00", prepaid_balance_amount: "1.00", updated_at: null }),
    left(3_007, { updated_at: ago(3_001 * hour) }),
    // It was not closed.
    left(3_050),
  ]);
  const closed = await told("closed accounts with money left");
  right(
    "their order",
    closed.closed_account_balances!.map(({ account_id }) => account_id),
    [3_005, 3_003, 3_002, 3_001, 3_007, 3_006, 3_004].map((n) => id("acc", n)),
  );
  right("their number", closed.closed_account_balances_total, 7);

  // More closed accounts than are read at a time, and as many as fill the last page to its end.
  await close(4_000, 5_988);
  const across = [4_000, 4_988, 4_989, 4_990, 5_500, 5_988];
  await add("settlement_wallet_pages", [
    ...across.map((n) => left(n)),
    ...Array.from({ length: 30 }, (_, n) => left(5_000 + n, { updated_at: ago(Math.floor(n / 3) * hour) })),
  ]);
  const pages = await told("closed accounts of several pages");
  right("all of them", pages.closed_account_balances_total, 7 + across.length + 30);
  right("the first", pages.closed_account_balances![1]!.account_id, id("acc", 5_988));
  await close(5_989, 5_989);
  await told("one more closed account");

  for (const [name, context, table, status] of [
    ["Identity's accounts cannot be read", "identity", "identity_accounts", 200],
    ["holds cannot be read", "settlement", "settlement_wallet_spend_holds", 500],
  ] as const) {
    const rename = async (from: string, to: string) => {
      for (const side of sides) await databases.on(side, context).query(`ALTER TABLE ${from} RENAME TO ${to}`);
    };
    await rename(table, "gone");
    if (status === 200) {
      const said = await told(name, "unavailable");
      right(name, [said.closed_account_balances, said.closed_account_balances_total], [null, null]);
    } else {
      // The TypeScript API asks Stripe at the same time, and does not wait for it to refuse.
      stripeOf(bench).answers([], plenty);
      await compare.same(name, status, at(money, operator));
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await rename("gone", table);
  }
  await told("all is back");
}

/** The forecast waits for the payouts alone, and the other two for everything. */
export async function readAfterWrite(bench: Bench) {
  const { compare } = bench;
  stripeOf(bench).answers([], plenty);
  const [ofPayouts] = besidePolicies;
  const all = [["platform-policy-document-projection", 1], ...besidePolicies] as const;
  const after = (path: string) => fresh.after(bench, path, { settlement: decided }, operator);
  for (const path of [forecast, money, provider]) await compare.same(`${path} waits`, 503, after(path));
  await fresh.applied(bench, "settlement", "settlement", decided, [ofPayouts!]);
  await compare.same("the payouts are there", 200, after(forecast));
  for (const path of [money, provider]) await compare.same(`${path} still waits`, 503, after(path));
  await fresh.applied(bench, "settlement", "settlement", decided, all);
  for (const path of [forecast, money, provider]) await compare.same(`${path} when all is there`, 200, after(path));
  compare.note("reads after a write", stripeOf(bench).difference());
}

/** Without an account of its own the native host leaves them to the TypeScript API, and with a wrong one it does not start. */
export async function handedBack(bench: Bench) {
  const { compare, at, hosts } = bench;
  const relay = { relayed: true };
  await bench.restart({ NATIVE_STRIPE_SECRET_KEY: "" });
  const stripe = stripeOf(bench);
  for (const [path, times] of [
    [forecast, 1],
    [money, 1],
    [provider, 0],
  ] as const) {
    stripe.answers([], plenty);
    await compare.same(`${path} without an account`, 200, at(path, operator), relay);
    compare.note(path, stripe.difference(times));
    await compare.same(`${path} for a seller`, 403, at(path, "owner"), relay);
  }
  stripe.answers([], plenty);
  const asked = { body: { amount: "10.00" } };
  await compare.same(`${preview} without an account`, 200, at(preview, "owner", asked), relay);
  compare.note(preview, stripe.difference(1));
  await compare.same("a payout is still native", 404, at("/payouts/pay_none", "owner"));
  for (const [name, settings] of [
    ["a live key", { NATIVE_STRIPE_SECRET_KEY: "sk_live_parity", STRIPE_PUBLISHABLE_KEY: "pk_live_parity" }],
    ["no key of Stripe's", { NATIVE_STRIPE_SECRET_KEY: "parity" }],
    ["keys that do not go together", { STRIPE_PUBLISHABLE_KEY: "pk_live_parity" }],
    ["an interface Stripe does not have", { STRIPE_CONNECT_ACCOUNTS_API: "v3" }],
    ["another address", { NATIVE_STRIPE_API_BASE_URL: "http://stripe.example.test" }],
  ] as const) {
    const begun = await hosts.start({ ...stripe.settings, ...settings }).catch((error: unknown) => String(error));
    if (typeof begun !== "string") {
      await begun.stop("SIGKILL");
      compare.note(name, "started");
    } else
      compare.note(name, /NATIVE_STRIPE|PUBLISHABLE|ACCOUNTS_API/u.test(begun) ? null : `says ${begun.slice(-300)}`);
  }
  await bench.restart();
}

import type { JsonObject } from "@chase-sets/primitives/json";
import { everyCaller, type Bench, type Subject } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask, Commits } from "./compare";
import type { Side } from "./databases";
import { ready } from "./settlement-changes";
import { failed, payout } from "./settlement-fixtures";
import { bank, letters, recorded, refusal, whole, words } from "./settlement-preview";
import { balance, plenty, settlementAtStripe, stripeOf, usd } from "./settlement-stripe";
import { tellWallet, walletOf, type WalletEvent } from "./settlement-wallets";
import { add, everywhere, type Row } from "./settlement-webhook";
import { keys, page, type Reply } from "./stripe";
import { ago, day, hour, minute } from "./times";
import { writesIn } from "./writes";

/** A seller asks for a payout, which Stripe is then asked to send. */
export const settlementPaysOut: Subject = {
  ...settlementAtStripe,
  grants: {
    ...settlementAtStripe.grants,
    settlement: [
      ...(settlementAtStripe.grants.settlement ?? []),
      "SELECT, INSERT, UPDATE, DELETE ON settlement_payout_request_idempotency",
      `SELECT, INSERT, UPDATE ON settlement_provider_operations, settlement_provider_idempotency_keys,
        settlement_work_claims`,
    ],
  },
};

export const { align, stored, dies, leaves, crowd, gaps } = writesIn("settlement");
export const on = ({ databases }: Bench, side: Side) => databases.on(side, "settlement");

export const request = "/payouts";
/** Has everything it needs to be paid out, and no payout yet. */
export const seller: CallerName = "recovery";
export const account = accounts.recovery;
const connected = whole.v1.id;
const setup = `settlement.payout-readiness-${account}`;
export const ten: Row = { amount: "10.00" };

export const pays = ({ at }: Bench, body: unknown = ten, key?: string): Ask =>
  at(request, seller, { method: "POST", body, ...(key === undefined ? {} : { headers: { "idempotency-key": key } }) });

/** What Stripe says of the money it moved to the seller's account, and of the payout from there. */
export const transferred: Reply = { body: { id: "tr_parity_1", object: "transfer" } };
export const kept: Reply = { body: { object: "balance_settings" } };
export const paying: Reply = { body: { id: "po_parity_1", object: "payout", status: "pending" } };
/** How the seller's account is, which is asked first: where payouts go may have changed a moment ago. */
export const look: Reply = { body: whole.v2 };
export const allWell = [look, plenty, transferred, kept, paying] as const;

const wallet = walletOf(account);
export const earned = (amount: string) => [wallet.opened, wallet.posted("led_sale_1", "credit", amount)];

/** The streams of the seller's payouts. */
const ofPayouts = `(SELECT stream_id FROM event_store_events
  WHERE event_type = 'settlement.payout.requested' AND payload->>'accountId' = '${account}')`;

type Known = Readonly<{
  wallet?: Row;
  readiness?: Row;
  /** What the wallet's own stream says. It has 500 dollars unless it is said. */
  events?: readonly WalletEvent[];
  /** The bank account in the setup's own stream, which is empty unless it is said. */
  before?: string;
}>;

/** The seller has this wallet and this setup, and never asked for a payout. */
export async function has(bench: Bench, known: Known = {}) {
  const all = (table: string) => everywhere(bench, `DELETE FROM ${table} WHERE account_id = $1`, [account]);
  await everywhere(
    bench,
    `DELETE FROM settlement_work_claims WHERE entity_id IN
      (SELECT payload->>'payoutId' FROM event_store_events
        WHERE event_type = 'settlement.payout.requested' AND payload->>'accountId' = $1)`,
    [account],
  );
  const own = `stream_id = ANY($1) OR stream_id LIKE $2 OR stream_id IN ${ofPayouts}`;
  const streams = [[wallet.stream, setup], `settlement.payout-month-${account}-%`];
  // The heads first: whose payouts they are is in the events.
  await everywhere(bench, `DELETE FROM event_store_streams WHERE ${own}`, streams);
  await everywhere(bench, `DELETE FROM event_store_events WHERE ${own}`, streams);
  for (const table of [
    "settlement_payout_request_idempotency",
    "settlement_provider_operations",
    "settlement_provider_idempotency_keys",
    "settlement_payout_pages",
    "settlement_wallet_spend_holds",
    "settlement_wallet_pages",
    "settlement_payout_readiness_pages",
  ])
    await all(table);
  await add(bench, "settlement_wallet_pages", {
    account_id: account,
    currency_code: "usd",
    pending_balance_amount: "0.00",
    available_balance_amount: "500.00",
    total_credited_amount: "500.00",
    total_debited_amount: "0.00",
    opened_at: ago(day),
    updated_at: ago(day),
    ...known.wallet,
  });
  await add(bench, "settlement_payout_readiness_pages", {
    ...ready,
    payout_destination_changed_at: ago(2 * day),
    ...known.readiness,
  });
  const events = known.events ?? earned("500.00");
  if (events.length > 0) await tellWallet(bench, account, events);
  if (known.before)
    await recorded(bench, {
      ...ready,
      account_id: account,
      payout_destination_changed_at: known.readiness?.payout_destination_changed_at ?? ago(2 * day),
      payout_destination_fingerprint: known.before,
    });
}

/** Both sides have stored the same of the seller, but for the words of a request that failed. */
export async function same(bench: Bench, name: string, events?: number) {
  const rows = (what: string, sql: string) => bench.compare.rows(`${name}: ${what}`, (side) => on(bench, side), sql);
  // A payout is named in its wallet by a reference made of its id, and its entries there by the id itself.
  const are = await rows(
    "events",
    `SELECT regexp_replace(regexp_replace((to_jsonb(row) - 'global_position')::text,
        '"(Payout|Payout fee for) [A-Z]+-[0-9A-Z-]+"', '"\\1 it"'),
        '"(led_[a-z_]+)_(pyo_[0-9A-Z]+)"', '"\\1 \\2"') AS row
      FROM event_store_events row
      WHERE stream_id IN ('${wallet.stream}', '${setup}') OR stream_id LIKE 'settlement.payout-month-${account}-%'
        OR stream_id IN ${ofPayouts}
      ORDER BY regexp_replace(stream_id, 'pyo_.*', ''), global_position`,
  );
  bench.compare.note(name, events === undefined || are === events ? null : `stored ${are} events, not ${events}`);
  // By kind first: two of them may be of the same millisecond on one side only.
  await rows(
    "requests",
    `SELECT (to_jsonb(row) - 'error_message' || jsonb_build_object('failed', error_message IS NOT NULL))::text AS row
      FROM settlement_provider_operations row WHERE account_id = '${account}' ORDER BY operation_kind, created_at`,
  );
  await rows(
    "names at Stripe",
    `SELECT to_jsonb(row)::text AS row FROM settlement_provider_idempotency_keys row
      WHERE account_id = '${account}' ORDER BY operation_kind`,
  );
  await rows(
    "keys",
    `SELECT to_jsonb(row)::text AS row FROM settlement_payout_request_idempotency row
      WHERE account_id = '${account}' ORDER BY idempotency_key`,
  );
  await rows(
    "holds",
    `SELECT jsonb_build_object('kind', work_kind, 'id', entity_id, 'attempts', attempts,
        'over', claim_expires_at <= now())::text AS row
      FROM settlement_work_claims WHERE entity_id IN
        (SELECT payload->>'payoutId' FROM event_store_events WHERE stream_id IN ${ofPayouts}) ORDER BY entity_id`,
  );
}

type Told = Readonly<{ id: string; status: string; payout: Readonly<Record<string, string | null>> }>;

/** Both sides answer the same, have asked Stripe for the same, once for every reply, and have stored the same. */
export async function does(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask,
  replies: readonly Reply[],
  expected?: string,
  commits?: Commits,
) {
  const { compare } = bench;
  const stripe = stripeOf(bench);
  await align(bench);
  stripe.answers(replies);
  const answers = await compare.same(name, status, ask, { commits });
  compare.note(name, stripe.difference(replies.length, { twins: compare.twins }));
  compare.note(name, answers.native.text.includes(words) ? "tells what Stripe said" : null);
  await same(bench, name);
  if (expected !== undefined && answers.native.status === 201) {
    const is = answers.native.json<Told>().status;
    compare.note(name, is === expected ? null : `is ${is}, not ${expected}`);
  }
  return answers;
}

/** No payout of the seller is stored. */
export async function unstored(bench: Bench, name: string) {
  const { rows } = await on(bench, "native").query(`SELECT FROM event_store_events WHERE stream_id IN ${ofPayouts}`);
  bench.compare.note(name, rows.length === 0 ? null : "a payout is stored");
}

/** Who may ask for a payout. */
export async function callers(bench: Bench) {
  const stripe = stripeOf(bench);
  stripe.answers([]);
  await everyCaller(bench, "payouts.request", [["POST", request, 400]]);
  bench.compare.note("every caller", stripe.difference(0));
}

/** An amount that cannot be asked for, and a body that is none. */
export async function amounts(bench: Bench) {
  await has(bench);
  const no = (name: string, body: unknown, status = 400, key?: string, replies: readonly Reply[] = []) =>
    does(bench, name, status, pays(bench, body, key), replies);
  for (const amount of ["", "0", "0.00", "-1", "1e3", "abc", "10.001", "1,000", "4.99", "0.01", "10000.01"])
    await no(`an amount of "${amount}"`, { amount });
  for (const amount of [true, {}, ["5", "6"], null, 0, 1e21, "99999999999999999999.00"])
    await no(`an amount of ${JSON.stringify(amount)}`, { amount });
  for (const body of ["5", "[]", '"10.00"', "{}", "true"]) await no(`a body of ${body}`, body);
  await no("a body of null", "null", 503);
  for (const body of ["", "{", "amount=5"]) await no(`a body that is no JSON: ${body}`, body, 500);
  await no("too long a key", ten, 400, "k".repeat(256));
  await no("null and too long a key", "null", 503, "k".repeat(256));
  await no("more than there is", { amount: "500.01" }, 400, undefined, [look]);
  // None of these leaves its key behind. Stripe is asked only about an amount that may be paid out.
  for (const amount of ["", "0", "4.99", "500.01", "9999999999.99", "10000000000", "99999999999999999999.00"])
    await no(`a key and an amount of "${amount}"`, { amount }, 400, `key ${amount}`, amount === "500.01" ? [look] : []);
  for (const [amount, expected] of [
    ["10", "in-transit"],
    [" 25.00 ", "in-transit"],
    [25.5, "in-transit"],
    [["10"], "in-transit"],
    ["5.00", "in-transit"],
    ["500.00", "in-transit"],
    ["0010.00", "in-transit"],
  ] as const) {
    await has(bench);
    await does(bench, `${JSON.stringify(amount)}`, 201, pays(bench, { amount }), allWell, expected);
  }
}

/** Everything that may be in the way of a payout, for which nothing is stored. */
export async function refused(bench: Bench) {
  const no = async (name: string, known: Known, replies: readonly Reply[] = [], body: unknown = ten, status = 400) => {
    await has(bench, known);
    await does(bench, name, status, pays(bench, body, `key ${name}`.slice(0, 200)), replies);
    await unstored(bench, name);
  };
  const long = ago(31 * day);
  for (const [name, readiness] of [
    ["a setup that is not finished", { status: "pending" }],
    ["not finished, long ago", { status: "restricted", updated_at: long }],
    ["no account at Stripe", { provider_reference: null }],
    ["an account without a name", { provider_reference: "" }],
    ["something Stripe asks for", { missing_requirements: '["external_account"]' }],
    ["something Stripe asks for, long ago", { missing_requirements: '["external_account"]', updated_at: long }],
    ["another bank account since an hour", { payout_destination_changed_at: ago(hour) }],
    ["all of it", { status: "pending", missing_requirements: '["tos"]', payout_destination_changed_at: ago(hour) }],
  ] as const satisfies readonly (readonly [string, Row])[])
    await no(name, { readiness });
  const another = { readiness: { payout_destination_changed_at: ago(hour) } };
  await no("another bank account, whatever else is said", another, [], { ...ten, sensitiveActionToken: "yes" });

  await no("less than is asked for", { wallet: { available_balance_amount: "9.99" } }, [look]);
  const below = {
    available_balance_amount: "-3.00",
    negative_balance_status: "negative",
    negative_balance_started_at: ago(day),
  };
  await no("a balance below zero", { wallet: below }, [look]);
  await no("collections", { wallet: { negative_balance_status: "collections" } }, [look]);

  const own = { requested_at: ago(40 * day), sent_at: null, account_id: account };
  const beside = async (name: string, table: string, row: Row, replies: readonly Reply[] | null) => {
    await has(bench);
    await add(bench, table, row);
    const isRefused = replies === null;
    await does(bench, name, isRefused ? 400 : 201, pays(bench), replies ?? [look], "in-transit");
  };
  await beside(
    "a payout that failed a week ago",
    "settlement_payout_pages",
    payout(960, failed(8 * day, own)),
    allWell,
  );
  await beside("a payout that failed this week", "settlement_payout_pages", payout(961, failed(6 * day, own)), null);
  const waits = { ...own, status: "requested", completed_at: null };
  for (const [name, since, replies] of [
    ["a payout that is on its way", 14 * minute, allWell],
    ["a payout nobody heard of since", 16 * minute, null],
  ] as const)
    await beside(name, "settlement_payout_pages", payout(962, { ...waits, updated_at: ago(since) }), replies);
  const reserved = (amount: string): Row => ({
    hold_id: "hold_parity_1",
    account_id: account,
    payment_id: id("pmt", 960),
    amount,
    currency_code: "usd",
    status: "active",
    placed_at: ago(minute),
    updated_at: ago(minute),
  });
  await beside("a purchase that leaves enough", "settlement_wallet_spend_holds", reserved("490.00"), allWell);
  await beside("a purchase that leaves too little", "settlement_wallet_spend_holds", reserved("490.01"), null);
  // This one has a sale that somebody asked support about.
  const reference = "acct_parity_held";
  const holder = { account_id: accounts.owner, provider_reference: reference };
  await add(bench, "settlement_payout_readiness_pages", {
    ...ready,
    ...holder,
    payout_destination_changed_at: ago(2 * day),
  });
  // Its payouts that failed would be in the way before that.
  const aside = "acc_parity_aside";
  const moves = "UPDATE settlement_payout_pages SET account_id = $2 WHERE account_id = $1";
  await everywhere(bench, moves, [accounts.owner, aside]);
  const held = { ...whole.v2, id: reference, metadata: { chase_sets_account_id: accounts.owner } };
  stripeOf(bench).answers([{ body: held }]);
  const { native } = await bench.compare.same(
    "a sale on hold",
    400,
    bench.at(request, "owner", { method: "POST", body: ten }),
  );
  const isHeld = native.text.includes("Open support requests must be resolved");
  bench.compare.note("a sale on hold", isHeld ? null : `says ${native.text}`);
  await everywhere(bench, moves, [aside, accounts.owner]);
  await everywhere(bench, "DELETE FROM settlement_payout_readiness_pages WHERE account_id = $1", [accounts.owner]);

  // Ten, less the fee of 0.28.
  await no("a cent too little at Stripe", {}, [look, balance(usd(971))]);
  await no("money owed to Stripe", {}, [look, balance(usd(-5))]);
  await has(bench);
  const enough = [look, balance(usd(972)), ...allWell.slice(2)];
  await does(bench, "just enough at Stripe", 201, pays(bench), enough, "in-transit");
  for (const [name, reply] of [
    ["a balance is refused", refusal(401)],
    ["a balance fails", refusal(500)],
    ["a balance is a page", { body: "<html></html>" }],
    ["a balance is not told", { ends: "unsaid" }],
  ] as const satisfies readonly (readonly [string, Reply])[])
    await no(name, {}, [look, reply]);

  // A setup that was not looked at for long is looked at again first.
  const old = { readiness: { updated_at: long } };
  const theirs: Row = whole.v1;
  const foreign = { body: { ...theirs, metadata: { chase_sets_account_id: "acc_else" } } };
  await no("a look that fails", old, [refusal(500)], ten, 503);
  await no("a look at somebody else's", old, [foreign], ten, 503);
  await no("a look that finds it unfinished", old, [{ body: { ...theirs, payouts_enabled: false } }]);
  // Where payouts went before is what the seller's own stream says.
  await no("a look that finds another bank account", { ...old, before: "ba_0" }, [{ body: theirs }]);
  const bankAccount = "ba_1:bank_account:US:usd:6789:new";
  await has(bench, { readiness: { ...old.readiness, payout_destination_fingerprint: bankAccount } });
  await does(bench, "a look that finds all well", 201, pays(bench), allWell, "in-transit");

  // Fees by a policy that costs more for the first payout of a month.
  await add(bench, "platform_policy_documents", {
    document_id: "costly",
    policy_key: "settlement.payout-fee",
    context_name: "settlement",
    schema_summary: "",
    status: "active",
    value: JSON.stringify({
      label: "Fee",
      percentageBps: 25,
      fixedAmount: "0.25",
      firstPayoutOfMonthFixedAmount: "5.00",
    }),
    effective_from: ago(hour),
    created_at: ago(hour),
    updated_at: ago(0),
  });
  // Long enough for both servers to go by what was just written.
  const known = () => new Promise((resolve) => setTimeout(resolve, 1_100));
  await known();
  await no("less than the fee", {}, [look], { amount: "5.27" });
  await has(bench);
  await does(bench, "the first of a month", 201, pays(bench, { amount: "5.50" }), allWell, "in-transit");
  await does(bench, "the second of a month", 201, pays(bench, { amount: "5.27" }), allWell, "in-transit");
  await everywhere(bench, "DELETE FROM platform_policy_documents WHERE document_id = 'costly'");
  await known();
}

/** Where payouts go is looked up for each of them, and one that goes to another bank account than before has to wait. */
export async function goes(bench: Bench) {
  const known = "ba_1:bank_account:US:usd:6789:new";
  const own: Row = whole.v2;
  const to = (change: Row): Reply => ({ body: { ...own, external_accounts: { data: [{ ...bank, ...change }] } } });
  const asked = async (name: string, status: number, reply: Reply, told: number, change: Known = {}) => {
    await has(bench, { before: known, ...change });
    await everywhere(bench, "DELETE FROM notification_outbox");
    const replies = status === 201 ? [reply, ...allWell.slice(1)] : [reply];
    const { native } = await does(bench, name, status, pays(bench, ten, "a key"), replies, "in-transit");
    await letters(bench, name, account, told);
    return native.text;
  };
  const isWaiting = "step_up_required";
  const isUnknown = "payout_destination_unavailable";
  await asked("the same bank account", 201, look, 0);
  await asked("the same one, verified since", 201, to({ status: "verified" }), 0);
  await asked("the first bank account", 201, look, 0, { before: undefined });
  for (const [name, reply, code, times] of [
    ["another bank account", to({ last4: "1" }), isWaiting, 2],
    ["another account at Stripe", { body: { ...own, id: "acct_parity_2" } }, "validation_failed", 0],
    [
      "another one, and somebody else's",
      { body: { ...own, id: "acct_parity_2", metadata: { chase_sets_account_id: "acc_else" } } },
      "validation_failed",
      0,
    ],
    ["somebody else's", { body: { ...own, metadata: { chase_sets_account_id: "acc_else" } } }, isUnknown, 0],
    ["an account Stripe does not know", refusal(404), isUnknown, 0],
    ["a failure of Stripe's", refusal(500), isUnknown, 0],
    ["no answer", { ends: "unsaid" }, isUnknown, 0],
    ["a page", { body: "<html></html>" }, isUnknown, 0],
    ["no word of its bank accounts", { ...look, banks: [refusal(500)] }, isUnknown, 0],
    ["a list that breaks off", { ...look, banks: [page([], true)] }, isUnknown, 0],
    ["no bank account any more", { ...look, banks: [page([])] }, "validation_failed", 0],
    ["a closed account", { body: { ...own, closed: true } }, "validation_failed", 0],
  ] as const satisfies readonly (readonly [string, Reply, string, number])[]) {
    const text = await asked(name, code === isUnknown ? 503 : 400, reply, times);
    bench.compare.note(name, text.includes(`"${code}"`) ? null : `says ${text}`);
    const lists = stripeOf(bench).askedOfBanks().native.length;
    if (name === "a closed account") bench.compare.note(name, lists === 0 ? null : "asked for its bank accounts");
    // Nothing was begun under the key.
    const then = code === isWaiting ? 400 : 201;
    // The page has not heard of the change yet, so it is looked up again.
    const again = code === isWaiting ? [reply] : allWell;
    await does(bench, `${name}, again`, then, pays(bench, ten, "a key"), again, "in-transit");
    await letters(bench, `${name}, again`, account, times);
  }
  // While they wait already, only a setup nobody looked at for long is looked up.
  const waits = { payout_destination_changed_at: ago(hour) };
  await has(bench, { readiness: { ...waits, updated_at: ago(31 * day) }, before: known });
  await does(bench, "waiting, and long ago", 400, pays(bench), [look]);
}

/** What a seller says beside the amount, and what Stripe may call what it made. */
export async function sent(bench: Bench) {
  const { compare } = bench;
  for (const [name, more] of [
    ["nothing else", {}],
    ["all of it", { destinationReference: " main ", note: " For rent ", notificationEmail: " me@example.test " }],
    ["empty words", { destinationReference: " ", note: "", notificationEmail: "" }],
    ["other than words", { destinationReference: 5, note: ["x"], notificationEmail: null }],
    ["other letters", { note: '"\u00e9 \u{1F409}"\u2028 <b>', notificationEmail: "\u00e9@example.test" }],
    ["a long note", { note: "n".repeat(20_000) }],
  ] as const) {
    await has(bench);
    await does(bench, `with ${name}`, 201, pays(bench, { ...ten, ...more }), allWell, "in-transit");
  }
  for (const [name, note] of [
    ["too long a note", "n".repeat(66_000)],
    ["a note no database takes", "a\u0000b"],
  ] as const) {
    await has(bench);
    for (const which of [name, `${name}, again`]) {
      const ask = pays(bench, { ...ten, note }, "a key");
      const { native } = await does(bench, which, 400, ask, [look, plenty]);
      bench.compare.note(which, native.text.includes("wasn't requested") ? null : `says ${native.text}`);
      await unstored(bench, which);
    }
  }
  for (const [name, made] of [
    ["another state", { id: "po_parity_1", status: "in_transit" }],
    ["no state", { id: "po_parity_1" }],
    ["an empty state", { id: "po_parity_1", status: "" }],
    ["paid at once", { id: "po_parity_1", status: "paid" }],
  ] as const) {
    await has(bench);
    await does(bench, `a payout with ${name}`, 201, pays(bench), [...allWell.slice(0, 4), { body: made }]);
  }
  const odd = "acct parity/1?";
  await has(bench, { readiness: { provider_reference: odd } });
  const oddly = { body: { ...whole.v2, id: odd } };
  await does(bench, "an odd account", 201, pays(bench), [oddly, ...allWell.slice(1)], "in-transit");
  // More payouts of one month, each of which leaves less.
  await has(bench);
  for (const amount of ["10.00", "20.01", "33.33"])
    await does(bench, `${amount} after the others`, 201, pays(bench, { amount }), allWell, "in-transit");

  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, keys.secret, connected, "me@example.test", "For rent"])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}

/** A key that was used before is answered with what was made for it then. */
export async function repeated(bench: Bench) {
  await has(bench);
  const key = "k".repeat(255);
  const first = await does(bench, "a key", 201, pays(bench, ten, key), allWell, "in-transit");
  for (const [name, amount, own, status] of [
    ["the same", "10.00", key, 201],
    ["the same in other words", " 10 ", key, 201],
    ["the same as a number", 10, key, 201],
    ["with space", "10.00", ` ${key} `, 201],
    ["another amount", "10.01", key, 400],
    ["no amount", "", key, 400],
    ["a word", "abc", key, 400],
  ] as const) {
    const { native } = await does(bench, `${name}, again`, status, pays(bench, { amount }, own), []);
    if (status === 201) {
      const is = native.json<Told>().id;
      bench.compare.note(name, is === first.native.json<Told>().id ? null : `is ${is}`);
    }
  }
  await does(bench, "a key of spaces", 201, pays(bench, ten, "  "), allWell, "in-transit");
  await does(bench, "another key", 201, pays(bench, ten, "other"), allWell, "in-transit");
  // Whoever had it before has not stored its payout.
  await add(bench, "settlement_payout_request_idempotency", {
    account_id: account,
    idempotency_key: "lost",
    payout_id: id("pyo", 1),
    requested_amount: "10.00",
    currency_code: "usd",
    created_at: ago(minute),
  });
  for (const amount of ["10.01", "abc", "", "10000000000"])
    await does(bench, `a key whose payout is not there, with ${amount}`, 503, pays(bench, { amount }, "lost"), []);
  const late = await does(
    bench,
    "a key whose payout is not there",
    201,
    pays(bench, ten, "lost"),
    allWell,
    "in-transit",
  );
  const is = late.native.json<Told>().id;
  bench.compare.note("a key whose payout is not there", is === id("pyo", 1) ? null : `is ${is}`);
  await has(bench);
  const no = refusal(400, "payouts_not_allowed");
  await does(bench, "a key of a payout that fails", 201, pays(bench, ten, "fails"), [look, plenty, no], "failed");
  await does(bench, "a key of a payout that failed", 201, pays(bench, ten, "fails"), [], "failed");
}

/** Of this, 12.21 is sent and 0.29 is the fee. */
export const twelve: Row = { amount: "12.50" };
export const reserves = (amount: string) => wallet.held("hold_parity_2", amount);

/** The wallet's page is ahead of the wallet, or nobody can read that. Nothing is stored, and the key is free again. */
export async function uncharged(bench: Bench) {
  const { compare } = bench;
  const more = wallet.posted("led_sale_2", "credit", "500.00");
  const ended = (amount: string) =>
    wallet.event("spend-hold-released", { holdId: "hold_parity_2", amount, reason: "expired", releasedAt: ago(hour) });
  const low = "Available balance is too low for this payout.";
  const reserved = "Wallet balance is reserved for an in-flight checkout and is not yet payable.";
  for (const [name, body, events, why, later] of [
    ["too little for what is sent", ten, earned("9.71"), low, [more]],
    ["too little for the fee", ten, earned("9.99"), low, [more]],
    ["nobody opened it", ten, [], "Wallet must be opened first.", [wallet.opened, more]],
    ["somebody reserves what is sent", twelve, [...earned("20.00"), reserves("15.00")], reserved, [ended("15.00")]],
    ["somebody reserves a cent of the fee", twelve, [...earned("20.00"), reserves("7.51")], reserved, [ended("7.51")]],
    ["too little, whatever is reserved", twelve, [...earned("12.20"), reserves("7.51")], low, [more]],
  ] as const) {
    await has(bench, { events });
    const ask = pays(bench, body, "a key");
    for (const which of [name, `${name}, again`]) {
      const { native } = await does(bench, which, 400, ask, [look, plenty]);
      compare.note(which, native.text.includes(why) ? null : `says ${native.text}`);
      await unstored(bench, which);
    }
    await tellWallet(bench, account, later, events.length);
    await does(bench, `${name}, until it has enough`, 201, ask, allWell, "in-transit");
  }

  const unknown: WalletEvent = wallet.event("nobody-knows", { at: ago(day) } as JsonObject);
  await has(bench, { events: [...earned("500.00"), unknown] });
  // The native host does not call that a refusal, and keeps the key. Neither side stores anything.
  for (const name of ["nobody can read it", "nobody can read it, again"]) {
    await align(bench);
    stripeOf(bench).answers([look, plenty]);
    const ask = pays(bench, ten, "a key");
    await compare.alone(name, "typescript", ask, "front", 400);
    const { text } = await compare.alone(name, "native", ask, "front", 503);
    compare.note(name, text.includes("payout_request_unconfirmed") ? null : `says ${text}`);
    compare.note(name, stripeOf(bench).difference(2, { twins: compare.twins }));
    await unstored(bench, name);
  }
  const freed = "DELETE FROM settlement_payout_request_idempotency WHERE account_id = $1";
  const { rowCount } = await on(bench, "native").query(freed, [account]);
  compare.note("nobody can read it", rowCount === 1 ? null : `the native host has ${rowCount} keys`);
  await same(bench, "nobody can read it");

  await has(bench, { events: earned("10.00") });
  await does(bench, "just enough", 201, pays(bench), allWell, "in-transit");
  await has(bench, { events: [...earned("20.00"), reserves("7.50")] });
  await does(bench, "just enough beside what is reserved", 201, pays(bench, twelve), allWell, "in-transit");
}

/** What Stripe may say instead, and how the payout is then. */
const instead: readonly (readonly [name: string, reply: Reply, status: string])[] = [
  ["a key nobody knows", refusal(401), "requested"],
  ["a request it refuses", refusal(400), "requested"],
  ["a word for no money", refusal(400, "balance_insufficient"), "requested"],
  ["what it does not know", refusal(404), "requested"],
  ["a conflict", refusal(409), "requested"],
  ["too many requests", refusal(429), "requested"],
  ["a failure", refusal(500), "requested"],
  ["its last word as a failure", refusal(500, "payouts_not_allowed"), "requested"],
  ["no answer", { ends: "unsaid" }, "requested"],
  ["no account to pay to", refusal(400, "payouts_not_allowed"), "failed"],
  ["an account that may not", refusal(400, "insufficient_capabilities_for_transfer"), "failed"],
  ["a bank account it cannot use", refusal(400, "bank_account_unusable"), "failed"],
];
/** The same where Stripe did it and nobody can tell. */
const unheard: readonly (readonly [name: string, reply: Reply])[] = [
  ["a page", { body: "<html></html>" }],
  ["half an answer", { ...transferred, ends: "early" }],
  ["a name that is none", { body: { id: " " } }],
  ["no name", { body: {} }],
];

/** Whatever goes wrong at Stripe is not asked for again, and only its last word gives the money back. */
export async function unsent(bench: Bench) {
  const { compare } = bench;
  const back: Reply = { body: { id: "tr_parity_1", object: "transfer", amount: 972, amount_reversed: 0 } };
  const returned: Reply = { body: { id: "trr_parity_1", object: "transfer_reversal" } };
  const steps = [
    ["the transfer", 2],
    ["how it pays out", 3],
    ["the payout", 4],
  ] as const;
  for (const [what, at] of steps) {
    const before = allWell.slice(0, at);
    for (const [name, reply, status] of instead) {
      await has(bench);
      const after = status === "failed" && at > 2 ? [back, returned] : [];
      const ask = pays(bench, ten, "a key");
      await does(bench, `${name} to ${what}`, 201, ask, [...before, reply, ...after], status);
      await does(bench, `${name} to ${what}, again`, 201, ask, [], status);
    }
    for (const [name, reply] of unheard) {
      // What is said of how it pays out is not read.
      const after = at === 3 ? [paying] : [];
      await has(bench);
      const stands = after.length > 0 ? "in-transit" : "requested";
      await does(bench, `${name} to ${what}`, 201, pays(bench), [...before, reply, ...after], stands);
    }
  }
  await has(bench);
  await does(
    bench,
    "a transfer that is too late",
    201,
    pays(bench),
    [look, plenty, { ...transferred, after: 11_000 }],
    "requested",
  );

  // Stripe will not pay out, and the transfer has to come back before the wallet gets its money.
  const no = refusal(400, "payouts_not_allowed");
  const start = [...allWell.slice(0, 4), no];
  for (const [name, replies] of [
    ["the transfer cannot be looked at", [refusal(500)]],
    ["the transfer was of another amount", [{ body: { ...(back.body as Row), amount: 971 } }]],
    ["the transfer is back already", [{ body: { ...(back.body as Row), amount_reversed: 972 } }]],
    ["the transfer does not come back", [back, refusal(400)]],
    ["nobody hears of its return", [back, { ends: "unsaid" }]],
  ] as const satisfies readonly (readonly [string, readonly Reply[]])[]) {
    await has(bench);
    await does(bench, name, 201, pays(bench), [...start, ...replies], "failed");
  }
  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, keys.secret, connected])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}

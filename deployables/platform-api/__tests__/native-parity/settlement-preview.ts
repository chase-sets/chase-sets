import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import type { PlatformApiContextName } from "../../src/config";
import type { Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import { sides, type Side } from "./databases";
import { ready, recordedAs } from "./settlement-changes";
import { failed, payout } from "./settlement-fixtures";
import { asks, balance, plenty, preview, stripeOf, usd } from "./settlement-stripe";
import type { Reply } from "./stripe";
import { ago, day, hour, minute } from "./times";

type Row = Readonly<Record<string, unknown>>;
type Quote = Readonly<{
  can_request: boolean;
  net_amount: string;
  is_first_payout_of_month: boolean;
  unavailable_reasons: readonly string[];
}>;

/** Has everything it needs to be paid out, and no payout yet. */
const seller: CallerName = "recovery";
const account = accounts.recovery;
const reference = "acct_parity_1";
const setup = `settlement.payout-readiness-${account}`;
const asked = (amount: unknown): Row => ({ amount });
const ten = asked("10.00");
/** The words of a refusal at Stripe, which nobody is told and nobody logs. */
export const words = "parity-stripe-words";
export const refusal = (status: number, code = "parity"): Reply => ({
  status,
  body: { error: { code, message: `${words} ${reference}`, type: "invalid_request_error" } },
});

const on = ({ databases }: Bench, side: Side) => databases.on(side, "settlement");
const everywhere = async (bench: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await on(bench, side).query(sql, [...values]);
};
const written = async (bench: Bench, table: string, row: Row) => {
  for (const side of sides) await insert(on(bench, side), table, row);
};
const forgets = (bench: Bench, table: string) =>
  everywhere(bench, `DELETE FROM ${table} WHERE account_id = $1`, [account]);

/** The seller's wallet and setup as they are, but for what is said. */
async function has(bench: Bench, wallet: Row = {}, readiness: Row = {}) {
  await forgets(bench, "settlement_wallet_pages");
  await written(bench, "settlement_wallet_pages", {
    account_id: account,
    currency_code: "usd",
    pending_balance_amount: "0.00",
    available_balance_amount: "500.00",
    total_credited_amount: "500.00",
    total_debited_amount: "0.00",
    opened_at: ago(day),
    updated_at: ago(day),
    ...wallet,
  });
  await forgets(bench, "settlement_payout_readiness_pages");
  await written(bench, "settlement_payout_readiness_pages", {
    ...ready,
    payout_destination_changed_at: ago(2 * day),
    ...readiness,
  });
}

/** Stores events at the end of a stream, on both sides. */
export async function tell(
  bench: Bench,
  streamId: string,
  events: readonly (readonly [string, JsonObject])[],
  of: PlatformApiContextName = "settlement",
  to: readonly Side[] = sides,
) {
  const context = {
    tenantId: "tnt_identity",
    audit: { performedByUserId: id("usr", 9), forAccountId: account },
  } as unknown as EventStoreContext;
  for (const side of to) {
    const db = bench.databases.on(side, of);
    const { rows } = await db.query<{ version: number }>(
      "SELECT count(*)::int AS version FROM event_store_events WHERE stream_id = $1",
      [streamId],
    );
    await createPostgresEventStore({ pool: db }).appendToStream({
      streamId,
      expectedVersion: rows[0]!.version || ("no_stream" as const),
      context,
      events: events.map(([eventType, payload]) => ({ eventType, payload })),
    });
  }
}

/** What the setup of an account says of itself in its own stream. */
export const recorded = (bench: Bench, page: Row) =>
  tell(bench, `settlement.payout-readiness-${String(page.account_id)}`, [
    ["settlement.payout-readiness.recorded", recordedAs(page)],
  ]);

/** Both sides tell a seller the same, and in so many ways where that is said. */
export async function letters(bench: Bench, name: string, account: string, times?: number) {
  const are = await bench.compare.rows(
    `${name}: letters`,
    (side) => on(bench, side),
    // A write that was given up has taken a number of the sequence. The name of a letter has a time in it.
    `SELECT (to_jsonb(row) - 'outbox_id' ||
        jsonb_build_object('delivery_id', replace(delivery_id, '%3A', ':')))::text AS row
      FROM notification_outbox row WHERE idempotency_key LIKE '%${account}%' ORDER BY delivery_id`,
  );
  bench.compare.note(name, times === undefined || are === times ? null : `told ${are} times, not ${times}`);
}

/** What a payout would cost now, and why it cannot be asked for. */
async function quoted(
  bench: Bench,
  name: string,
  reasons: readonly string[],
  { body = ten, replies = [plenty] }: Readonly<{ body?: unknown; replies?: readonly Reply[] }> = {},
) {
  const { native } = await asks(bench, name, 200, bench.at(preview, seller, { body }), replies);
  const said = native.json<Quote>();
  const is = said.unavailable_reasons ?? [];
  bench.compare.note(name, is.join() === reasons.join() ? null : `is refused for ${is.join() || "nothing"}`);
  bench.compare.note(name, said.can_request === (reasons.length === 0) ? null : `can_request is ${said.can_request}`);
  return said;
}

/** How much may be asked for, and how it is said. */
export async function amounts(bench: Bench) {
  const { at, compare } = bench;
  await has(bench);
  const refused = (name: string, body: unknown, replies: readonly Reply[] = [plenty], status = 400) =>
    asks(bench, name, status, at(preview, seller, { body }), replies);

  for (const amount of ["10.00", "10", "10.5", " 25.00 ", 25, 25.5, ["10"], "5.00", "500.00", "0010.00"])
    await quoted(bench, `an amount of ${JSON.stringify(amount)}`, [], { body: asked(amount) });
  await quoted(bench, "less than the least", ["amount-below-minimum"], { body: asked("4.99") });
  await quoted(bench, "less than the fee", ["amount-below-minimum", "payout-amount-below-fee"], {
    body: asked("0.01"),
  });
  await quoted(bench, "more than there is", ["amount-exceeds-available-balance"], { body: asked("500.01") });
  await quoted(bench, "more than the most", ["amount-above-maximum", "amount-exceeds-available-balance"], {
    body: asked("10000.01"),
  });
  for (const amount of ["", "0", "0.00", "-1", "1e3", "abc", "10.001", "1,000", true, {}, ["5", "6"], null, 0, 1e21])
    await refused(`an amount of ${JSON.stringify(amount)}`, asked(amount));
  await refused("more than any amount", asked("99999999999999999999.00"));

  for (const amountSelection of ["minimum", "available", "", null])
    await quoted(bench, `selected: ${JSON.stringify(amountSelection)}`, [], { body: { ...ten, amountSelection } });
  await quoted(bench, "selected without an amount", [], { body: { amountSelection: "available" } });
  for (const amountSelection of ["all", " minimum", 5, false, [], ["minimum"]])
    await refused(`selected: ${JSON.stringify(amountSelection)}`, { ...ten, amountSelection }, []);
  for (const body of ["null", "5", "[]", `"available"`, "{}", "true"])
    await refused(`a body of ${body}`, body, body === "null" ? [] : [plenty]);
  for (const body of ["", "{", "amount=5"]) await refused(`a body that is no JSON: ${body}`, body, [], 500);

  await has(bench, { available_balance_amount: "20000.00" });
  const most = await quoted(bench, "all of more than the most", [], { body: { amountSelection: "available" } });
  compare.note("all of more than the most", most.net_amount === "9974.75" ? null : `leaves ${most.net_amount}`);
  await has(bench, { available_balance_amount: "0.00" });
  await refused("all of nothing", { amountSelection: "available" });
  await quoted(bench, "the least of nothing", ["no-available-wallet-balance", "amount-exceeds-available-balance"], {
    body: { amountSelection: "minimum" },
  });
}

/** What the platform has at Stripe, and what is said when that cannot be found out. */
export async function funds(bench: Bench) {
  const { at, compare } = bench;
  await has(bench);
  const short = ["platform-balance-insufficient"];
  // Ten, less the fee of 0.28. The first payout of a month costs nothing more by the policy at launch.
  await quoted(bench, "just enough at Stripe", [], { replies: [balance(usd(972))] });
  await quoted(bench, "a cent too little at Stripe", short, { replies: [balance(usd(971))] });
  await quoted(bench, "money owed to Stripe", short, { replies: [balance(usd(-5))] });
  await quoted(bench, "no dollars at Stripe", short, { replies: [balance({ amount: 9_999, currency: "eur" })] });
  for (const [name, reply] of [
    ["a key nobody knows", refusal(401)],
    ["a request Stripe refuses", refusal(400)],
    ["too many requests", refusal(429)],
    ["a failure of Stripe's", refusal(500)],
    ["half an answer", { ...plenty, ends: "early" }],
    ["no answer", { ends: "unsaid" }],
    ["a page", { body: "<html></html>" }],
    ["an answer that is too late", { ...plenty, after: 11_000 }],
  ] as const satisfies readonly (readonly [string, Reply])[]) {
    const { native } = await asks(bench, name, 400, at(preview, seller, { body: ten }), [reply]);
    compare.note(name, native.text.includes(words) ? "tells what Stripe said" : null);
  }
  await asks(bench, "no answer and no amount", 400, at(preview, seller, { body: asked("abc") }), [{ ends: "unsaid" }]);
}

/** What a payout costs by the policy in force, and whether it is the first of its month. */
export async function fees(bench: Bench) {
  const { at, compare } = bench;
  await has(bench);
  const month = new Date().toISOString().slice(0, 7);
  const before = new Date(Date.parse(`${month}-01T00:00:00.000Z`) - 1).toISOString();
  const first = async (name: string, expected: boolean) => {
    const said = await quoted(bench, name, []);
    compare.note(
      name,
      said.is_first_payout_of_month === expected ? null : `is first: ${said.is_first_payout_of_month}`,
    );
  };
  const requested = (n: number, requestedAt: string, change: JsonObject = {}) =>
    tell(bench, `settlement.payout-${id("pay", n)}`, [
      ["settlement.payout.requested", { payoutId: id("pay", n), accountId: account, requestedAt, ...change }],
    ]);
  await first("no payout ever", true);
  await requested(700, before);
  await requested(701, `${month}-01T00:00:00.000Z`, { accountId: accounts.stranger });
  await first("one at the end of the month before, and one of somebody else", true);
  await requested(702, `${month}-01T00:00:00.000Z`);
  await first("one at the beginning of this month", false);
  await tell(bench, `settlement.payout-${id("pay", 702)}`, [
    ["settlement.payout.failed", { payoutId: id("pay", 702), accountId: account, failedAt: ago(minute) }],
  ]);
  await first("one that failed", true);
  await requested(703, ago(0));
  await first("one just now", false);
  const stream = `settlement.payout-month-${account}-${month}`;
  const of = (n: number): JsonObject => ({ accountId: account, payoutId: id("pay", n) });
  await tell(bench, stream, [
    ["settlement.payout.monthly-baseline-recorded", { accountId: account, activePayoutIds: [], recordedAt: ago(0) }],
  ]);
  await first("a month that knows of none", true);
  await tell(bench, stream, [["settlement.payout.monthly-request-counted", of(703)]]);
  await first("a month that counted one", false);
  await tell(bench, stream, [["settlement.payout.monthly-request-released", of(702)]]);
  await first("another one that was released", false);
  await tell(bench, stream, [["settlement.payout.monthly-request-released", of(703)]]);
  await first("a month whose only one was released", true);
  await tell(bench, stream, [
    ["settlement.payout.monthly-baseline-recorded", { accountId: account, activePayoutIds: [id("pay", 9)] }],
  ]);
  await first("a month that is begun again", true);

  // Long enough for both servers to go by what was just written.
  const known = () => new Promise((resolve) => setTimeout(resolve, 1_100));
  const policy = async (name: string, value: unknown) => {
    await written(bench, "platform_policy_documents", {
      document_id: name,
      policy_key: "settlement.payout-fee",
      context_name: "settlement",
      schema_summary: "",
      status: "active",
      value: JSON.stringify(value),
      effective_from: ago(hour),
      created_at: ago(hour),
      updated_at: ago(0),
    });
    await known();
  };
  const costs = { label: "Fee", percentageBps: 25, fixedAmount: "0.25", firstPayoutOfMonthFixedAmount: "2.00" };
  for (const [name, change] of [
    ["another fee", { label: "Another \u00e9 fee", percentageBps: 133, fixedAmount: "0.10" }],
    ["no share", { percentageBps: 0 }],
    ["nothing at all", { percentageBps: 0, fixedAmount: "0.00", firstPayoutOfMonthFixedAmount: "0.00" }],
    ["the largest share", { percentageBps: 1_000 }],
  ] as const) {
    await policy(name, { ...costs, ...change });
    for (const amount of ["5.00", "10.01", "33.33", "499.99"])
      await quoted(bench, `${name} of ${amount}`, [], { body: asked(amount) });
    await everywhere(bench, "DELETE FROM platform_policy_documents WHERE document_id = $1", [name]);
  }
  await known();

  // Stored data that cannot be read. The two servers use different statuses for it.
  const unreadable = async (name: string) => {
    const ask = at(preview, seller, { body: ten });
    stripeOf(bench).answers([], plenty);
    await compare.alone(name, "typescript", ask, "front", 400);
    await compare.alone(name, "native", ask, "front", 500);
  };
  await policy("no policy", "none");
  await unreadable("a fee nobody can read");
  await everywhere(bench, "DELETE FROM platform_policy_documents WHERE document_id = 'no policy'");
  await known();
  await tell(bench, stream, [["settlement.payout.monthly-else", of(1)]]);
  await unreadable("a month nobody can read");
  await everywhere(bench, "DELETE FROM event_store_events WHERE event_type = 'settlement.payout.monthly-else'");
}

/** Everything that may be in the way of a payout, one at a time and all at once. */
export async function reasons(bench: Bench) {
  const has_ = (wallet: Row, readiness: Row = {}) => has(bench, wallet, readiness);
  await has_({});
  await quoted(bench, "nothing in its way", []);
  for (const [name, readiness, expected] of [
    ["a setup that is not finished", { status: "pending" }, ["payout-setup-incomplete"]],
    ["no account at Stripe", { provider_reference: null }, ["payout-setup-incomplete"]],
    ["an account that is only spaces", { provider_reference: "" }, ["payout-setup-incomplete"]],
    ["something Stripe asks for", { missing_requirements: '["external_account"]' }, ["provider-requirements-open"]],
    [
      "something Stripe asks for, long ago",
      { missing_requirements: '["external_account"]', updated_at: ago(31 * day) },
      ["payout-setup-refresh-required", "provider-requirements-open"],
    ],
    ["not finished, long ago", { status: "restricted", updated_at: ago(31 * day) }, ["payout-setup-incomplete"]],
    [
      "another bank account since an hour",
      { payout_destination_changed_at: ago(hour) },
      ["payout-destination-cooling-period"],
    ],
    ["another bank account since a day", { payout_destination_changed_at: ago(25 * hour) }, []],
    ["looked at 29 days ago", { updated_at: ago(29 * day) }, []],
  ] as const) {
    await has_({}, readiness);
    await quoted(bench, name, expected);
  }
  await has_({ available_balance_amount: "0.00", pending_balance_amount: "5.00" });
  await quoted(bench, "money that was just earned", [
    "no-available-wallet-balance",
    "payout-release-hold-active",
    "amount-exceeds-available-balance",
  ]);
  await has_({
    available_balance_amount: "-3.00",
    negative_balance_status: "negative",
    negative_balance_started_at: ago(day),
  });
  await quoted(bench, "a balance below zero", [
    "no-available-wallet-balance",
    "negative-balance-active",
    "amount-exceeds-available-balance",
  ]);
  await has_({ negative_balance_status: "collections" });
  await quoted(bench, "collections", ["negative-balance-active"]);

  await has_({});
  const past = { requested_at: ago(40 * day), sent_at: null, account_id: account };
  await written(bench, "settlement_payout_pages", payout(950, failed(8 * day, past)));
  await quoted(bench, "a payout that failed a week ago", []);
  await written(bench, "settlement_payout_pages", payout(951, failed(6 * day, past)));
  await quoted(bench, "a payout that failed this week", ["recent-payout-failure"]);
  const unsent = { ...past, status: "requested", completed_at: null };
  await written(bench, "settlement_payout_pages", payout(952, { ...unsent, updated_at: ago(14 * minute) }));
  await quoted(bench, "a payout that is on its way", ["recent-payout-failure"]);
  await written(bench, "settlement_payout_pages", payout(953, { ...unsent, updated_at: ago(16 * minute) }));
  await quoted(bench, "a payout nobody heard of since", ["recent-payout-failure", "payout-reconciliation-required"]);
  await has_(
    { available_balance_amount: "-1.00", pending_balance_amount: "5.00", negative_balance_status: "negative" },
    { status: "pending", missing_requirements: '["tos"]', payout_destination_changed_at: ago(hour) },
  );
  await quoted(
    bench,
    "all at once",
    [
      "payout-setup-incomplete",
      "provider-requirements-open",
      "payout-destination-cooling-period",
      "no-available-wallet-balance",
      "negative-balance-active",
      "payout-release-hold-active",
      "amount-exceeds-available-balance",
      "platform-balance-insufficient",
      "recent-payout-failure",
      "payout-reconciliation-required",
    ],
    { replies: [balance(usd(0))] },
  );
  await everywhere(bench, "DELETE FROM settlement_payout_pages WHERE account_id = $1", [account]);
  // This one has a sale that somebody asked support about.
  const owner = bench.at(preview, "owner", { body: ten });
  const { native } = await asks(bench, "a sale on hold", 200, owner, [plenty]);
  const { unavailable_reasons } = native.json<Quote>();
  bench.compare.note("a sale on hold", unavailable_reasons.includes("support-hold-active") ? null : "is not said");
}

export const bank = {
  id: "ba_1",
  object: "bank_account",
  country: "US",
  currency: "usd",
  last4: "6789",
  status: "new",
};
const active = { stripe_transfers: { status: "active" }, payouts: { status: "active" } };
const recipient = (stripe_balance: Row) => ({ recipient: { capabilities: { stripe_balance } } });

/** A seller's account that wants nothing, as each of Stripe's two interfaces tells of it. */
export const whole = {
  v1: {
    id: reference,
    object: "account",
    email: " at-stripe@example.test ",
    metadata: { chase_sets_account_id: account },
    payouts_enabled: true,
    capabilities: { transfers: "active" },
    controller: {
      fees: { payer: "application" },
      losses: { payments: "application" },
      requirement_collection: "application",
      stripe_dashboard: { type: "none" },
    },
    requirements: { currently_due: [], eventually_due: [], past_due: [], disabled_reason: null },
    external_accounts: { data: [bank] },
  },
  v2: {
    id: reference,
    object: "v2.core.account",
    metadata: { chase_sets_account_id: account },
    dashboard: "express",
    configuration: recipient(active),
    defaults: {
      responsibilities: {
        fees_collector: "application",
        losses_collector: "application",
        requirements_collector: "stripe",
      },
    },
    requirements: { entries: [] },
    // Stripe tells this apart from the account.
    external_accounts: { data: [bank] },
  },
} as const satisfies Readonly<Record<string, Row>>;

/** Something Stripe asks for through its second interface. */
const entry = (status: string, description: string, change: Row = {}) => ({
  awaiting_action_from: "user",
  description,
  minimum_deadline: { status },
  requested_reasons: [{ code: "routine_onboarding" }],
  ...change,
});

const refresh = ["payout-setup-refresh-required"];
const incomplete = ["payout-setup-incomplete", "provider-requirements-open"];

/** What each interface says of an account, and what is in the way of a payout then. */
export const told = {
  v1: [
    ["all is well", {}, []],
    ["nobody's name on it", { metadata: {} }, []],
    ["no word of payouts", { payouts_enabled: false }, ["payout-setup-incomplete"]],
    [
      "payouts on their way",
      { capabilities: { transfers: "active", payouts: "pending" } },
      ["payout-setup-incomplete"],
    ],
    [
      "things due, past due and due some day",
      {
        requirements: {
          currently_due: ["individual.id_number", "external_account", " external_account "],
          past_due: ["Tos_acceptance.date", "business_profile.url", ""],
          eventually_due: ["external_account", "company.tax_id", "b", "B", "a", "\u00e9", "f", "_x"],
          current_deadline: 1_798_761_600,
          disabled_reason: " requirements.past_due ",
        },
      },
      incomplete,
    ],
    ["a dashboard of its own", { controller: { stripe_dashboard: { type: "full" } } }, incomplete],
    ["no controller", { controller: null }, incomplete],
    ["disabled and nothing due", { requirements: { disabled_reason: "under_review" } }, ["payout-setup-incomplete"]],
    ["nowhere to pay out to", { external_accounts: { data: [] } }, incomplete],
    ["only something else to pay out to", { external_accounts: { data: [{ id: "x_1", object: "x" }] } }, incomplete],
    ["no word of where it pays out to", { external_accounts: null }, []],
    ["a closed account", { closed: true }, ["payout-setup-incomplete"]],
    ["the other name for its address", { contact_email: " at-stripe@example.test ", email: "else@example.test" }, []],
  ],
  v2: [
    ["all is well", {}, []],
    ["nobody's name on it", { metadata: null }, []],
    ["an empty name on it", { metadata: { chase_sets_account_id: " " } }, []],
    ["no configuration", { configuration: null }, ["payout-setup-incomplete"]],
    [
      "transfers on their way",
      { configuration: recipient({ ...active, stripe_transfers: { status: "pending" } }) },
      ["payout-setup-incomplete"],
    ],
    [
      "transfers that need more",
      {
        configuration: recipient({
          stripe_transfers: { status: "restricted", status_details: [{ code: "x", resolution: "provide_info" }] },
          payouts: { status: "restricted", status_details: { code: "requirements_past_due" } },
        }),
      },
      incomplete,
    ],
    [
      "transfers that were refused",
      {
        configuration: recipient({
          ...active,
          stripe_transfers: {
            status: "unsupported",
            status_details: [{ code: "rejected_other", resolution: "provide_info" }],
          },
        }),
      },
      ["payout-setup-incomplete"],
    ],
    [
      "things due and due some day",
      {
        requirements: {
          entries: [
            entry("currently_due", "bank", { reference: { type: "external_account" } }),
            entry("past_due", "tos", { reference: { resource: "TOS" } }),
            entry("eventually_due", "person", { reference: { inquiry: "person_1" } }),
            entry("eventually_due", "else"),
            entry("eventually_due", "soon", {
              impact: {
                restricts_capabilities: [
                  {
                    capability: "stripe_balance.payouts",
                    configuration: "recipient",
                    deadline: { status: "past_due" },
                  },
                ],
              },
            }),
          ],
          summary: { minimum_deadline: { status: "currently_due", time: "2027-01-31T10:00:00+02:00" } },
        },
      },
      incomplete,
    ],
    [
      "things due some day",
      { requirements: { entries: [entry("eventually_due", "person", { reference: { inquiry: "person_1" } })] } },
      [],
    ],
    ["nowhere to pay out to", { external_accounts: { data: [] } }, incomplete],
    [
      "nowhere to pay out to, and payouts on their way",
      {
        configuration: recipient({ ...active, payouts: { status: "pending" } }),
        external_accounts: { data: [] },
      },
      ["payout-setup-incomplete"],
    ],
    ["a closed account", { closed: true }, ["payout-setup-incomplete"]],
    ["closed by another word", { closed: "true" }, []],
    ["an address", { contact_email: " at-stripe@example.test " }, []],
    ["the other name for its address", { email: " at-stripe@example.test " }, []],
    ["an empty address", { contact_email: " ", email: "at-stripe@example.test" }, []],
  ],
} as const satisfies Readonly<Record<string, readonly (readonly [string, Row, readonly string[]])[]>>;

/** A setup nobody looked at for a month is looked at first, and what Stripe says of it is stored. */
export async function checked(bench: Bench) {
  const { compare, at } = bench;
  const long = { updated_at: ago(31 * day), payout_destination_fingerprint: null };
  const stored = (name: string) =>
    compare.rows(
      `${name}: stored`,
      (side) => on(bench, side),
      `SELECT to_jsonb(row)::text AS row FROM event_store_events row WHERE stream_id = '${setup}' ORDER BY stream_version`,
    );
  const forgotten = async () => {
    for (const table of ["event_store_events", "event_store_streams"])
      await everywhere(bench, `DELETE FROM ${table} WHERE stream_id = $1`, [setup]);
  };
  const looks = async (
    name: string,
    reply: Reply,
    expected: readonly string[],
    adds: boolean,
    change: Row = {},
    told = 0,
  ) => {
    const isKnown = change.payout_destination_fingerprint !== undefined;
    await forgotten();
    await has(bench, {}, { ...long, ...change });
    // Where payouts went before is what the setup's own stream says.
    if (isKnown) await recorded(bench, { ...ready, payout_destination_changed_at: ago(2 * day), ...change });
    await everywhere(bench, "DELETE FROM notification_outbox");
    await quoted(bench, name, expected, { replies: [plenty, reply] });
    const events = Number(isKnown) + Number(adds);
    const are = await stored(name);
    compare.note(name, are === events ? null : `stored ${are} events, not ${events}`);
    await letters(bench, name, account, told);
  };

  for (const api of ["v2", "v1"] as const) {
    await bench.keepAccountsWith(api);
    const own: Row = whole[api];
    for (const [name, change, expected] of told[api])
      await looks(`${api}: ${name}`, { body: { ...own, ...change } }, expected, true);
    for (const [name, reply] of [
      ["the account of somebody else", { body: { ...own, metadata: { chase_sets_account_id: accounts.owner } } }],
      ["another account", { body: { ...own, id: "acct_parity_2" } }],
      ["another account of nobody", { body: { ...own, id: "acct_parity_2", metadata: null } }],
      ["an account without an id", { body: { ...own, id: undefined } }],
      ["an account nobody knows", refusal(404)],
      ["a key that may not", refusal(403)],
      ["a request Stripe refuses", refusal(400)],
      ["a conflict", refusal(409)],
      ["too many requests", refusal(429)],
      ["a failure of Stripe's", refusal(503)],
      ["no answer", { ends: "unsaid" }],
      ["half an answer", { body: own, ends: "early" }],
      ["a page", { body: "<html></html>" }],
    ] as const satisfies readonly (readonly [string, Reply])[])
      await looks(`${api}: ${name}`, reply, refresh, false);
  }
  const own = whole.v1;
  await looks("an answer that is too late", { body: own, after: 11_000 }, refresh, false);
  const same = "ba_1:bank_account:US:usd:6789:new";
  await looks("the same bank account", { body: own }, [], true, { payout_destination_fingerprint: same });
  const another = {
    ...own,
    external_accounts: {
      data: [
        { ...bank, id: "ba_0" },
        { ...bank, default_for_currency: true, last4: "1" },
      ],
    },
  };
  const moved = ["payout-destination-cooling-period"];
  await looks("another bank account", { body: another }, moved, true, { payout_destination_fingerprint: same }, 2);
  await looks("no bank account", { body: { ...own, external_accounts: null, email: null } }, [], true, {
    payout_destination_fingerprint: same,
  });
  // An account of Stripe's with what has to be written another way in a path.
  const odd = "acct parity/1?";
  await looks("an odd reference", { body: { ...own, id: odd } }, [], true, { provider_reference: ` ${odd} ` });
  // Nothing is asked where something else is in the way, or where it was looked at lately.
  await has(bench, {}, { ...long, status: "pending" });
  await quoted(bench, "not finished either", ["payout-setup-incomplete"]);
  await has(bench);
  await quoted(bench, "looked at lately", []);

  // Many at once: each asks for the balance, and for the account until nobody else stored it in between. Of five the
  // last has been overtaken four times at most.
  await forgotten();
  await has(bench, {}, long);
  const stripe = stripeOf(bench);
  stripe.answers([], (path) => (path === "/v1/balance" ? plenty : { body: own }));
  for (const side of sides) {
    const ask = at(preview, seller, { body: ten });
    const many = await Promise.all(
      Array.from({ length: 5 }, () => compare.alone("many at once", side, ask, "front", 200)),
    );
    const reasons = many.map((answer) => answer.json<Quote>().unavailable_reasons.join());
    if (reasons.some((reason) => reason !== "")) compare.note(side, `says ${reasons.join(" ")}`);
    const { rows } = await on(bench, side).query<{ events: number }>(
      "SELECT count(*)::int AS events FROM event_store_events WHERE stream_id = $1",
      [setup],
    );
    const { events } = rows[0]!;
    compare.note(`many at once on ${side}`, events === many.length ? null : `stored ${events} events`);
    const times = stripe.asked()[side].length;
    compare.note(`many at once on ${side}`, times >= 10 && times <= 30 ? null : `asked Stripe ${times} times`);
  }

  for (const text of [bench.hosts.logs(), bench.hosts.exported()])
    for (const hidden of [words, reference, odd, "at-stripe@example.test"])
      compare.note("what is logged", text.includes(hidden) ? `holds ${hidden}` : null);
}

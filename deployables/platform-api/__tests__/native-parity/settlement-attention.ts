import type { PlatformApiContextName } from "../../src/config";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Answer } from "./compare";
import { sides } from "./databases";
import { under } from "./environment";
import { ago, day, hour, minute } from "./times";

type Line = Readonly<Record<string, unknown>>;
type Lines = readonly Line[];
type Page = Readonly<{
  prepaid_balance_enabled: boolean;
  items: Lines;
  held_funding_facts: Lines;
  failing_funding_facts: Lines;
  kept_funding_fact_actions: Lines;
  wallet_funding_refund_attention_status: string;
  wallet_funding_refund_attention: Readonly<{
    total: number;
    recorded_count: number;
    acknowledged_count: number;
    items: Lines;
  }> | null;
}>;

const operator: CallerName = "platform admin";
const attention = "/wallet/prepaid/attention";

const everywhere = async ({ databases }: Bench, context: PlatformApiContextName, sql: string) => {
  for (const side of sides) await databases.on(side, context).query(sql);
};
const written = async ({ databases }: Bench, context: PlatformApiContextName, table: string, row: Line) => {
  for (const side of sides) await insert(databases.on(side, context), table, row);
};
/** What the native side says of it, whatever the status. */
function is({ compare }: Bench, name: string, answer: Answer, told: (page: Page) => unknown, right: unknown) {
  if (answer.status !== 200) return;
  const [has, not] = [JSON.stringify(told(answer.json<Page>())), JSON.stringify(right)];
  compare.note(name, has === not ? null : `has ${has}, not ${not}`);
}

/** Who may read it. */
export const callers = (bench: Bench) => everyCaller(bench, "payouts.reconcile", [["GET", attention, 200]]);

/** What Settlement has of its own: work on lots, facts that wait, and what operators did to those. */
export async function own(bench: Bench) {
  const settlement = (table: string, row: Line) => written(bench, "settlement", table, row);
  const item = (n: number, change: Line) =>
    settlement("settlement_wallet_prepaid_items", {
      account_id: accounts.owner,
      item_kind: "refund-reservation",
      item_id: `item_${n}`,
      funding_id: id("wfp", n),
      refund_id: id("wfr", n),
      amount: "7.00",
      status: "active",
      opened_at: ago(day - n * minute),
      updated_at: ago(hour),
      ...change,
    });
  await item(1, {});
  await item(2, { item_kind: "refund-exception", status: "open", reason: 'Tr\u00e8s \u{1f409} \\ "quietly"' });
  await item(3, { item_kind: "dispute", status: "pending", refund_id: null, fee_amount: "15.00" });
  // Of one moment: by account, kind and id.
  await item(4, { opened_at: ago(day), account_id: accounts.stranger });
  await item(5, { opened_at: ago(day), item_kind: "dispute", item_id: "item_4", status: "pending" });
  await item(6, { opened_at: ago(day), closed_at: ago(hour), amount: "0.10" });
  for (const [n, status] of (["committed", "released", "applied"] as const).entries()) await item(7 + n, { status });

  const fact = (event: string, change: Line) =>
    settlement("settlement_wallet_funding_kept_facts", {
      event_id: `evt_waiting_${event}`,
      account_id: accounts.owner,
      funding_id: `wfp_waiting_${event}`,
      event_type: "payments.wallet-funding-captured",
      event_data: "{}",
      event_context: "{}",
      kept_at: ago(day),
      ...change,
    });
  const aside = { held_reason: "set-aside-by-operator" };
  await fact("new", {});
  await fact("held", { held_reason: "refund-without-reservation", attempt_count: 4 });
  await fact("aside", { ...aside, operator_user_id: id("usr", 9), operator_action_at: ago(hour) });
  await fact("beside", { ...aside, funding_id: "wfp_waiting_aside" });
  await fact("unnamed", aside);
  await fact("failing", { attempt_count: 1, next_attempt_at: ago(-hour), last_failure_reason: "It failed." });
  await fact("failing_more", { attempt_count: 12, applying_until: ago(-minute) });
  await fact("failing_as_much", { attempt_count: 12 });
  const action = (event: string, change: Line) =>
    settlement("settlement_wallet_funding_kept_fact_actions", {
      event_id: `evt_waiting_${event}`,
      event_type: "payments.wallet-funding-captured",
      account_id: accounts.owner,
      funding_id: `wfp_waiting_${event}`,
      action: "set-aside",
      fact_count: 1,
      operator_user_id: id("usr", 9),
      reason: "First.",
      acted_at: ago(2 * hour),
      ...change,
    });
  await action("aside", {});
  await action("aside", { reason: "Last. \u{1f409}", acted_at: ago(3 * hour), fact_count: 2 });
  await action("aside", { action: "returned", reason: "Later." });
  await action("aside", { account_id: accounts.stranger, reason: "Somebody else's." });
  await action("unnamed", { operator_user_id: null, action: "set-aside", reason: "By nobody." });
  await action("held", { action: "applied", operator_user_id: null, reason: "It was there." });
}

const doubt = { exception: "create-rejected-unknown-live-refund", status: "intent" };
/** What Payments has of refunds that wait. */
async function refunds(bench: Bench) {
  const funding = (n: number, state: unknown) =>
    written(bench, "payments", "payments_wallet_funding_pages", {
      funding_id: id("wfp", n),
      account_id: accounts.owner,
      status: "captured",
      state: JSON.stringify(state),
      last_stream_version: 1,
    });
  const by = { by: id("usr", 9), reason: "Seen. \u{1f409}", at: "2026-12-04T00:00:00.000Z" };
  await funding(1, {});
  await funding(2, {
    refunds: { wfr_1: { status: "succeeded", updatedAt: "2026-12-02T00:00:00.000Z" } },
    refundAttention: [
      {
        reason: "refund_terminal_outcome_conflict",
        observation: {
          refundId: "wfr_1",
          processorRefundReference: "re_1",
          status: "failed",
          at: "2026-12-03T00:00:00.000Z",
        },
        at: "2026-12-05T00:00:00.000Z",
      },
      { reason: "reservation-after-refusal", reservation: { refundId: "wfr_2" }, at: "2026-12-03T00:00:00.000Z" },
      { reason: "taken-on", at: "2026-12-03T00:00:00.000Z", acknowledgement: by },
      { reason: "taken-on-by-nobody", at: "2026-12-02T00:00:00.000Z", acknowledgement: { ...by, by: 5 } },
      { reason: "not-taken-on", acknowledgement: "yes" },
      { reason: 5, observation: "odd" },
    ],
  });
  const others = {
    at: "2026-12-04T00:00:00.000Z",
    foreignRefunds: [
      { processorRefundReference: "re_9", amount: "3.00", currencyCode: "usd", status: "succeeded" },
      { processorRefundReference: 9, amount: 3, currencyCode: null },
      7,
      [],
    ],
    liveRefundTotal: "3.00",
  };
  await funding(3, {
    refunds: {
      wfr_b: { ...doubt, processorRefundReference: "re_b", updatedAt: "2026-12-03T00:00:00.000Z" },
      wfr_a: { ...doubt, updatedAt: "2026-12-03T00:00:00.000Z", otherRefunds: others },
      wfr_seen: { ...doubt, updatedAt: "2026-12-03T00:00:00.000Z", otherRefunds: others, recheck: by },
      wfr_seen_before: { ...doubt, updatedAt: "2026-12-05T00:00:00.000Z", recheck: by },
      wfr_late: {
        status: "failed",
        exception: "provider-outcome-unknown",
        unverifiedSuccess: { at: "2026-12-04T00:00:00.000Z" },
        updatedAt: "2026-12-04T00:00:00.000Z",
        recheck: by,
        otherRefunds: { foreignRefunds: "none", liveRefundTotal: 3 },
      },
      wfr_fine: { status: "failed", exception: "provider-outcome-unknown", updatedAt: "2026-12-04T00:00:00.000Z" },
    },
  });
  for (const [n, since] of [null, ago(5 * hour), ago(7 * hour)].entries())
    await written(bench, "payments", "payments_wallet_funding_creation_reservations", {
      funding_id: id("wfp", 11 + n),
      account_id: accounts.stranger,
      requested_amount: "10.00",
      created_at: ago(day),
      returned_money_unanswered_since: since,
    });
}

/** Everything that waits for a person, page by page, with and without Payments. */
export async function told(bench: Bench) {
  const { compare, at } = bench;
  const page = (query = "") => at(`${attention}${query}`, operator);
  const read = async (name: string, query = "") => (await compare.same(name, 200, page(query))).native;

  const none = await read("nothing waits");
  is(bench, "nothing waits", none, ({ items, prepaid_balance_enabled }) => [items, prepaid_balance_enabled], [
    [],
    false,
  ]);
  await own(bench);
  await refunds(bench);
  const all = await read("everything that waits");
  const named = (lines: Lines, name: string) => lines.map((line) => line[name]);
  is(bench, "the lots", all, ({ items }) => named(items, "item_id"), [
    "item_4",
    "item_6",
    "item_4",
    "item_1",
    "item_2",
    "item_3",
  ]);
  is(bench, "the facts that are held", all, (told) => named(told.held_funding_facts, "event_id"), [
    ...["held", "aside", "beside", "unnamed"].map((name) => `evt_waiting_${name}`),
  ]);
  is(
    bench,
    "who set them aside",
    all,
    (told) => told.held_funding_facts.map((held) => (held.set_aside as Line)?.reason),
    [null, "Last. \u{1f409}", "Last. \u{1f409}", null],
  );
  is(bench, "the facts that fail", all, (told) => named(told.failing_funding_facts, "attempt_count"), [12, 12, 1]);
  is(bench, "what was done", all, (told) => told.kept_funding_fact_actions.length, 6);
  is(
    bench,
    "the refunds",
    all,
    ({ wallet_funding_refund_attention: matters }) =>
      matters && [matters.total, matters.recorded_count, matters.acknowledged_count, matters.items.length],
    [9, 4, 3, 9],
  );
  const taken = await read("with those an operator took on", "?include_acknowledged=true");
  is(bench, "with those an operator took on", taken, (told) => told.wallet_funding_refund_attention?.items.length, 12);

  for (const query of [
    ...[1, 2, 3, 4, 5].map((offset) => `?limit=1&offset=${offset}`),
    ...[0, 1, 2, 3].map((n) => `?limit=2&held_offset=${n}&failing_offset=${n}&actions_offset=${n}`),
    "?limit=0",
    "?limit=-1",
    "?limit=",
    "?limit=ten",
    "?limit=2.9",
    "?limit=0x2",
    "?limit=%202%20",
    "?limit=1e1",
    "?limit=1000",
    "?limit=Infinity",
    "?limit=-Infinity",
    "?limit=1&limit=3",
    "?offset=1.9",
    "?offset=-3",
    "?offset=many",
    "?offset=900",
    "?offset=9007199254740992",
    "?include_acknowledged=TRUE&limit=3",
    "?include_acknowledged=true&limit=4&offset=2",
    "?more=1",
  ])
    await read(`what waits${query}`, query);
  for (const name of ["offset", "held_offset", "failing_offset", "actions_offset"])
    for (const past of ["Infinity", "9223372036854775808", "1e30"])
      await compare.same(`what waits past every row, ${name}=${past}`, 500, page(`?${name}=${past}`));

  for (const value of ["true", "TRUE", "false"])
    await under(bench, { SETTLEMENT_PREPAID_BALANCE_ENABLED: value }, async () => {
      const name = `the setting is ${value}`;
      is(bench, name, await read(name), (told) => told.prepaid_balance_enabled, value === "true");
    });

  // What Payments cannot tell takes nothing from what Settlement has.
  const alone = async (name: string) =>
    is(
      bench,
      name,
      await read(name),
      (told) => [told.items.length, told.wallet_funding_refund_attention_status, told.wallet_funding_refund_attention],
      [6, "unavailable", null],
    );
  const state = (n: number, value: unknown) =>
    everywhere(
      bench,
      "payments",
      `UPDATE payments_wallet_funding_pages SET state = '${JSON.stringify(value)}' WHERE funding_id = '${id("wfp", n)}'`,
    );
  for (const [name, value] of [
    ["a list that is none", { refundAttention: {} }],
    ["refunds that are none", { refunds: [] }],
    ["a refund of nobody", { refunds: { wfr_1: { ...doubt, otherRefunds: { foreignRefunds: [null] } } } }],
  ] as const) {
    await state(1, value);
    await alone(name);
  }
  await state(1, {});
  const moved = (table: string) =>
    [`ALTER TABLE ${table} RENAME TO parity_away`, `ALTER TABLE parity_away RENAME TO ${table}`] as const;
  const [away, back] = moved("payments_wallet_funding_pages");
  await everywhere(bench, "payments", away);
  await alone("Payments cannot be read");
  await everywhere(bench, "payments", back);
  const [ownAway, ownBack] = moved("settlement_wallet_prepaid_items");
  await everywhere(bench, "settlement", ownAway);
  await compare.same("Settlement cannot be read", 500, page());
  await everywhere(bench, "settlement", ownBack);
  await read("everything can be read again");
}

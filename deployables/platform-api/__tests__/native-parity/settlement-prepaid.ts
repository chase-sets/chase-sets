import type { PgPoolClient } from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Caught } from "./collections-failures";
import type { Answer } from "./compare";
import { sides } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { tellWallet, walletOf, type WalletEvent } from "./settlement-wallets";
import { ago, day, hour, minute } from "./times";
import { times, writesIn } from "./writes";

type Line = Readonly<Record<string, unknown>>;
type Lots = Readonly<{
  revision: number;
  next_cursor: string | null;
  items: readonly Readonly<{ funding_id: string }>[];
}>;

const operator: CallerName = "platform admin";
const own: CallerName = "recovery";
const lots = "/wallet/prepaid-funding-candidates";
const facts = "/wallet/prepaid/kept-facts";
const { dies } = writesIn("settlement");

const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, "settlement").query(sql, [...values]);
};
const written = async ({ databases }: Bench, table: string, row: Line) => {
  for (const side of sides) await insert(databases.on(side, "settlement"), table, row);
};
const code = (answer: Answer) => answer.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code;
/** What the native side says of it, whatever the status. */
function is({ compare }: Bench, name: string, told: () => unknown, right: unknown) {
  let said: unknown;
  try {
    said = told();
  } catch (error) {
    said = String(error);
  }
  const [has, not] = [JSON.stringify(said), JSON.stringify(right)];
  compare.note(name, has === not ? null : `has ${has}, not ${not}`);
}

/** Who may read lots, and who may do what an operator does. */
export const callers = (bench: Bench) =>
  everyCaller(bench, "payouts.reconcile", [
    ["GET", lots, 200, { needs: "payouts.view" }],
    ["GET", `${lots}/wfp_nobody`, 404, { needs: "payouts.view" }],
    ["GET", `/wallet/prepaid/accounts/${id("acc", 499)}`, 200],
    ["GET", "/wallet/prepaid/accounts/nobody", 400],
    ["POST", `${facts}/evt_nobody/set-aside`, 404, { body: { reason: "No." } }],
    ["POST", `${facts}/evt_nobody/set-aside`, 400],
    ["POST", `${facts}/evt_nobody/return`, 404, { body: { reason: "No." } }],
    ["POST", `${facts}/evt_nobody/return`, 400],
    ["POST", "/wallet/negative-balances/evaluate-collections", 200],
  ]);

const at = (minutes: number) => ago(day - minutes * minute);
const portions = (...parts: readonly (readonly [string, string])[]) =>
  parts.map(([fundingId, amount]) => ({ fundingId, amount }));

/** A wallet whose lots have been through everything. Their ids do not begin in the order they came. */
function eventful(account: string): readonly WalletEvent[] {
  const { event, opened, funded, posted, held: hold, refund, lost } = walletOf(account);
  const reference = { processorRefundReference: "re_parity_1" };
  return [
    opened,
    posted("led_earned", "credit", "50.00"),
    funded("wfp_\u{1f409}", "10.00"),
    funded("wfp_\uffee", "11.00"),
    funded("wfp_spent", "12.00"),
    funded("wfp_Held", "13.00"),
    funded("wfp_active", "14.00"),
    funded("wfp_paid", "15.00"),
    funded("wfp_unnamed", "15.50"),
    funded("wfp_returned", "16.00"),
    funded("wfp_released", "17.00"),
    funded("wfp_lost", "18.00"),
    funded("wfp_clawed", "19.00"),
    posted("led_spend", "debit", "12.75", { prepaidPortions: portions(["wfp_spent", "12.00"], ["wfp_Held", "0.75"]) }),
    hold("wsh_1", "5.00", { prepaidPortions: portions(["wfp_Held", "4.25"], ["wfp_active", "0.75"]) }),
    hold("wsh_2", "3.33"),
    refund("reserved", "wfp_active", "6.00", { reservedAt: at(1) }),
    ...["wfp_paid", "wfp_unnamed", "wfp_returned", "wfp_released"].map((funding) =>
      refund("reserved", funding, "7.00", { reservedAt: at(2) }),
    ),
    refund("committed", "wfp_paid", "7.00", { committedAt: at(3), ...reference }),
    refund("committed", "wfp_unnamed", "7.00", { committedAt: at(3) }),
    refund("committed", "wfp_returned", "7.00", { committedAt: at(3), ...reference }),
    refund("failure-credited", "wfp_returned", "7.00", { creditedAt: at(4), ...reference }),
    refund("released", "wfp_released", "7.00", { releasedAt: at(4) }),
    refund("exception-recorded", "wfp_spent", "1.00", {
      factId: "fact_1",
      reason: "reservation-missing",
      recordedAt: at(5),
    }),
    refund("exception-recorded", "wfp_active", "6.00", {
      factId: "fact_2",
      reason: "failure-reservation-not-committed",
      recordedAt: at(5),
    }),
    lost("wfp_lost", "18.89"),
    lost("wfp_clawed", "9.00", { disputeId: "dp_2", disputeFeeAmount: "0.00" }),
    event("prepaid-clawed-back.v1", {
      disputeId: "dp_2",
      fundingId: "wfp_clawed",
      disputeAmount: "9.00",
      disputeFeeAmount: "0.00",
      prepaidPortions: portions(["wfp_clawed", "9.00"]),
      availableAmount: "0.00",
      currencyCode: "usd",
      appliedAt: at(6),
    }),
  ];
}
const fundings = [
  "wfp_Held",
  "wfp_active",
  "wfp_clawed",
  "wfp_lost",
  "wfp_paid",
  "wfp_released",
  "wfp_returned",
  "wfp_spent",
  "wfp_unnamed",
  "wfp_\u{1f409}",
  "wfp_\uffee",
];

/** Every lot of an account, page by page, and what operators read of the same wallet. */
export async function told(bench: Bench) {
  const { compare, at: path } = bench;
  const { stream, posted, funded, event, opened } = walletOf(accounts.recovery);
  const page = (query: string) => path(`${lots}${query}`, own);
  const operators = `/wallet/prepaid/accounts/${accounts.recovery}`;
  const everything = async (name: string, status = 200) => {
    await compare.same(`the lots: ${name}`, status, page(""));
    await compare.same(`the wallet: ${name}`, status, path(operators, operator));
  };
  const refused = async (query: string, status: number, right: string) => {
    const { native } = await compare.same(`lots${query}`, status, page(query));
    is(bench, `lots${query}`, () => code(native), right);
  };
  const [invalid, changed] = ["prepaid_funding_candidates_invalid", "prepaid_funding_candidates_changed"];

  await everything("nobody opened it");
  await compare.same("a cursor into nothing", 400, page("?after=wfp_1&revision=0"));
  const events = eventful(accounts.recovery);
  await tellWallet(bench, accounts.recovery, events);
  await everything("much happened");
  const { native } = await compare.same("the lots in order", 200, page("?limit=100"));
  const ids = (answer: Answer) => answer.json<Lots>().items.map(({ funding_id }) => funding_id);
  expected(bench, "the lots in order", native, () => ids(native), fundings);

  const { revision } = native.json<Lots>();
  for (const limit of [1, 4, 10, 11]) {
    const seen: string[] = [];
    let after = "";
    for (let pages = 0; pages < 20; pages += 1) {
      const next = await compare.same(`${limit} at a time, page ${pages}`, 200, page(`?limit=${limit}${after}`));
      seen.push(...ids(next.native));
      const cursor = next.native.json<Lots>().next_cursor;
      if (cursor === null) break;
      after = `&after=${encodeURIComponent(cursor)}&revision=${revision}`;
    }
    is(bench, `${limit} at a time`, () => seen, fundings);
  }
  await compare.same(
    "after the last",
    200,
    page(`?after=${encodeURIComponent(fundings.at(-1)!)}&revision=${revision}`),
  );
  const first = `after=wfp_active&revision=${revision}`;
  for (const query of [
    "?limit=0",
    "?limit=101",
    "?limit=-1",
    "?limit=",
    "?limit=ten",
    "?limit=1.0",
    "?limit=%201",
    "?limit=+1",
    "?limit=1000000000000000",
    "?after=wfp_active",
    `?revision=${revision}`,
    `?after=&revision=${revision}`,
    "?after=wfp_active&revision=",
    "?after=wfp_active&revision=-1",
    "?after=wfp_active&revision=1e1",
    `?after=wfp_nobody&revision=${revision}`,
    `?after=WFP_ACTIVE&revision=${revision}`,
    `?limit=0&after=wfp_nobody&revision=${revision + 1}`,
  ])
    await refused(query, 400, invalid);
  for (const query of [
    `?limit=007&${first}`,
    `?${first}&revision=999`,
    `?limit=2&limit=0`,
    `?${first.replace(`${revision}`, `0${revision}`)}`,
    "?more=1",
  ])
    await compare.same(`lots${query}`, 200, page(query));
  await refused(`?after=wfp_active&revision=${revision + 1}`, 409, changed);
  await refused(`?after=wfp_nobody&revision=${revision - 1}`, 409, changed);

  // A lot is told once the page of the wallet has it too, and only to its owner.
  const one = (funding: string) => path(`${lots}/${encodeURIComponent(funding)}`, own);
  for (const funding of fundings) await compare.same(`${funding} without its entry`, 404, one(funding));
  const entered = (funding: string, account: string) =>
    written(bench, "settlement_ledger_entry_pages", {
      ledger_entry_id: `led_wallet_funding_${funding}`,
      account_id: account,
      kind: "wallet-funding",
      direction: "credit",
      amount: "10.00",
      currency_code: "usd",
      funds_status: "prepaid",
      posted_at: ago(day),
      updated_at: ago(day),
    });
  await everywhere(
    bench,
    `INSERT INTO settlement_wallet_pages (account_id, currency_code, pending_balance_amount, available_balance_amount,
      total_credited_amount, total_debited_amount) VALUES ($1, 'usd', 0, 50, 50, 0) ON CONFLICT DO NOTHING`,
    [accounts.recovery],
  );
  for (const funding of fundings.slice(1)) await entered(funding, accounts.recovery);
  await entered("wfp_nobody", accounts.recovery);
  await entered(fundings[0]!, accounts.owner);
  for (const [n, funding] of fundings.entries()) await compare.same(`the lot ${funding}`, n ? 200 : 404, one(funding));
  await compare.same("an entry without a lot", 404, one("wfp_nobody"));
  await compare.same("somebody else's lot", 404, path(`${lots}/wfp_active`, "owner"));

  await compare.same(
    "the wallet of one with a space",
    200,
    path(`/wallet/prepaid/accounts/%20${accounts.recovery}`, operator),
  );
  for (const wrong of ["acc", "wfp_1", id("usr", 1), accounts.recovery.toUpperCase()])
    await compare.same(`the wallet of ${wrong}`, 400, path(`/wallet/prepaid/accounts/${wrong}`, operator));

  // Who follows a cursor is told that the wallet moved on.
  let version = events.length;
  const more = async (next: readonly WalletEvent[]) => {
    await tellWallet(bench, accounts.recovery, next, version);
    version += next.length;
  };
  await more([posted("led_out", "debit", "60.00")]);
  await refused(`?${first}`, 409, changed);
  await everything("it owes something");
  await more([posted("led_more", "debit", "900.00")]);
  await everything("it owes more than was added");
  await more(Array.from({ length: 600 }, (_, n) => funded(`wfp_many_${n}`, "1.00")));
  await everything("more than one page and one read");
  await compare.same("as many as a page holds", 200, page("?limit=100"));
  await more([event("nobody-knows", {})]);
  await everything("a history nobody can read", 500);
  await compare.same("a lot of a history nobody can read", 500, one("wfp_active"));
  await compare.same("a wrong page of it", 400, page("?limit=0"));

  await everywhere(bench, "DELETE FROM event_store_streams WHERE stream_id = $1", [stream]);
  await tellWallet(bench, accounts.recovery, [opened]);
  await everything("nothing was added");
}

/** Somebody whose added funds got stuck. Nobody else has the wallet. */
const stuck = id("acc", 401);
const kept = "settlement_wallet_funding_kept_facts";
const reason = { reason: ' Tr\u00e8s \u{1f409} \\ "quietly" ' };
const fact = (kind: string, data: JsonObject = {}): Line => ({
  event_type: `payments.wallet-funding-${kind}`,
  event_data: JSON.stringify(data),
});
const captured = (requestedAmount: unknown) => fact("captured", { requestedAmount } as JsonObject);
const refunded = (kind: string, funding: string, change: JsonObject = {}) =>
  fact(kind, {
    reservationId: `prr_${funding}_wfr_1`,
    fundingId: funding,
    refundId: "wfr_1",
    refundAmount: "7.00",
    currencyCode: "usd",
    factId: "fact_9",
    processorRefundReference: "re_parity_1",
    ...change,
  });
const disputed = (change: JsonObject = {}) =>
  fact("dispute-recorded", {
    disputeId: "dp_1",
    fundingId: "wfp_lost",
    disputeAmount: "18.89",
    disputeFeeAmount: "15",
    ...change,
  });
/** When a pass that applies one of them may still be busy with it. PostgreSQL keeps more than is told. */
const later = ago(-hour).replace("456Z", "999Z");

const keep = (bench: Bench, event: string, change: Line = {}) =>
  written(bench, kept, {
    event_id: event,
    account_id: stuck,
    funding_id: "wfp_none",
    ...captured("10.00"),
    event_context: "{}",
    attempt_count: 3,
    next_attempt_at: ago(-minute),
    last_failure_reason: "It failed.",
    kept_at: ago(day),
    ...change,
  });
const act = ({ at: path }: Bench, event: string, action: "set-aside" | "return", body: unknown = reason) =>
  path(`${facts}/${event}/${action}`, operator, { method: "POST", body });

/** What an operator is answered, by how the fact and its wallet stand. */
export async function keptFacts(bench: Bench) {
  const { compare } = bench;
  await tellWallet(bench, stuck, eventful(stuck));
  let n = 0;
  const event = () => `evt_kept_${String((n += 1)).padStart(3, "0")}`;
  const set = async (name: string, change: Line, right: string | null) => {
    const one = event();
    await keep(bench, one, change);
    const { native } = await compare.same(`${name} set aside`, right ? 409 : 200, act(bench, one, "set-aside"));
    is(bench, `${name} set aside`, () => native.json<Line>().reason ?? null, right);
    return one;
  };

  const aside = await set("one that keeps failing", {}, null);
  for (const door of ["front", "back"] as const)
    await compare.same(`set aside again, ${door}`, 409, act(bench, aside, "set-aside"), { door });
  await set("one that failed twice", { attempt_count: 2 }, "not-failing");
  await set("one held for another reason", { held_reason: "refund-without-reservation" }, "already-held");
  await set("one that is held and did not fail", { held_reason: "", attempt_count: 0 }, "already-held");
  await set("one that is being applied", { applying_until: later }, "being-applied");
  await set("one that was being applied", { applying_until: ago(minute) }, null);

  // The wallet has it already, whatever the row says.
  const applied = "already-applied";
  for (const [name, change, right] of [
    ["added funds", { ...captured(" 14 "), funding_id: "wfp_active" }, applied],
    ["added funds of another amount", { ...captured("14.01"), funding_id: "wfp_active" }, null],
    ["added funds that are a number", { ...captured(14), funding_id: "wfp_active" }, null],
    ["added funds of nothing", { ...captured("0.00"), funding_id: "wfp_active" }, null],
    ["added funds without an amount", { ...fact("captured"), funding_id: "wfp_active" }, null],
    ["a paid refund", refunded("refunded", "wfp_paid"), applied],
    ["a paid refund that came back", refunded("refunded", "wfp_returned", { refundAmount: "7" }), applied],
    ["a paid refund of another amount", refunded("refunded", "wfp_paid", { refundAmount: "7.01" }), null],
    ["a paid refund in a named currency", refunded("refunded", "wfp_paid", { currencyCode: " USD " }), applied],
    ["a paid refund of money set aside", refunded("refunded", "wfp_active", { refundAmount: "6.00" }), null],
    ["a paid refund nobody asked for", refunded("refunded", "wfp_spent"), null],
    [
      "a paid refund that is an exception",
      refunded("refunded", "wfp_spent", { refundAmount: "1.00", factId: "fact_1" }),
      applied,
    ],
    ["a refund that failed", refunded("refund-failed", "wfp_returned"), applied],
    ["a refund that failed and is not back", refunded("refund-failed", "wfp_paid"), null],
    [
      "a refund that failed by another name",
      refunded("refund-failed", "wfp_returned", { processorRefundReference: "re_2" }),
      null,
    ],
    [
      "a refund that failed and is an exception",
      refunded("refund-failed", "wfp_active", { refundAmount: "6.00", factId: "fact_2" }),
      applied,
    ],
    ["a refund without its money", refunded("refund-failed", "wfp_returned", { refundAmount: null }), null],
    ["a lost dispute", disputed(), applied],
    ["a lost dispute with another fee", disputed({ disputeFeeAmount: "0" }), null],
    ["a lost dispute of another lot", disputed({ fundingId: "wfp_clawed" }), null],
    ["a lost dispute nobody knows", disputed({ disputeId: "dp_9" }), null],
    ["a lost dispute that cost nothing", disputed({ disputeId: "dp_2", fundingId: "wfp_clawed" }), null],
    [
      "a lost dispute without a fee",
      disputed({ disputeId: "dp_2", fundingId: "wfp_clawed", disputeAmount: "9", disputeFeeAmount: "0" }),
      applied,
    ],
    ["a fact of a wallet nobody opened", { ...captured("14.00"), account_id: id("acc", 402) }, null],
  ] as const satisfies readonly (readonly [string, Line, string | null])[])
    await set(name, { funding_id: `wfp_of_${n + 1}`, ...change }, right);

  const strange = id("acc", 403);
  await tellWallet(bench, strange, [walletOf(strange).opened, walletOf(strange).event("nobody-knows", {})]);
  const unread = event();
  await keep(bench, unread, { account_id: strange });
  await compare.same("one of a wallet nobody can read", 500, act(bench, unread, "set-aside"));

  // An operator says why.
  const silent = event();
  await keep(bench, silent, { funding_id: "wfp_silent" });
  for (const action of ["set-aside", "return"] as const) {
    for (const body of [
      ...["", "{", "null", "[]", '"No."', "{}"],
      { reason: "" },
      { reason: " \u00a0\ufeff\n" },
      { reason: 5 },
      { reason: null },
      { reason: ["No."] },
      { reason: "x".repeat(501) },
      { reason: "\u{1f409}".repeat(251) },
    ]) {
      const name = `${action} because ${JSON.stringify(body).slice(0, 40)}`;
      const { native } = await compare.same(name, 400, act(bench, silent, action, body));
      is(bench, name, () => native.json(), { error: { code: "validation_failed" } });
    }
    await compare.same(`${action} of no such fact`, 404, act(bench, "evt_nobody", action));
    await compare.same(`${action} of an escaped one`, 404, act(bench, `%20${silent}`, action));
  }
  const most = { reason: ` ${"\u{1f409}".repeat(250)}\n`, more: 1 };
  await compare.same("as much as may be said", 200, act(bench, silent, "set-aside", most));
  await compare.same("a zero in the reason", 500, act(bench, silent, "return", { reason: "a\0b" }));

  // One goes back with all that an operator set aside of its funding, and with nothing else.
  const several = { funding_id: "wfp_several" };
  const [first, second, waiting, other] = [event(), event(), event(), event()];
  await keep(bench, first, several);
  await keep(bench, second, { ...several, applying_until: ago(minute) });
  await keep(bench, waiting, { ...several, attempt_count: 0, last_failure_reason: null });
  await keep(bench, other, { ...several, held_reason: "refund-without-reservation" });
  for (const one of [first, second]) await compare.same(`${one} set aside`, 200, act(bench, one, "set-aside"));
  for (const one of [waiting, other]) await compare.same(`${one} is not aside`, 409, act(bench, one, "return"));
  const { native } = await compare.same("both returned", 200, act(bench, second, "return"));
  is(bench, "both returned", () => native.json(), { outcome: "returned", returned_fact_count: 2 });
  for (const door of ["front", "back"] as const)
    await compare.same(`returned again, ${door}`, 409, act(bench, first, "return"), { door });
  await compare.same("set aside before it fails again", 409, act(bench, first, "set-aside"));
  await compare.same("set aside behind", 200, act(bench, aside, "return"), { door: "back" });
}

/** A pass has the fact for a moment, and what it did decides. */
export async function heldUp(bench: Bench) {
  const { compare } = bench;
  for (const [n, [name, sql, status, right]] of (
    [
      ["was only looked at", `SELECT FROM ${kept} WHERE event_id = $1 FOR UPDATE`, 200, undefined],
      ["was applied", `DELETE FROM ${kept} WHERE event_id = $1`, 409, "already-applied"],
      ["is being applied", `UPDATE ${kept} SET applying_until = '${later}' WHERE event_id = $1`, 409, "being-applied"],
      ["is new again", `UPDATE ${kept} SET attempt_count = 0 WHERE event_id = $1`, 409, "not-failing"],
    ] as const
  ).entries()) {
    const event = `evt_held_${n}`;
    await keep(bench, event);
    await held.blocking(
      bench,
      (client: PgPoolClient) => client.query(sql, [event]),
      async (release) => {
        const answer = compare.same(`one that ${name}`, status, act(bench, event, "set-aside"));
        await held.waiting(bench, "settlement");
        await release();
        const { native } = await answer;
        is(bench, `one that ${name}`, () => native.json<Line>().reason, right);
      },
      "settlement",
    );
  }
}

const recorded: Caught = {
  table: "settlement_wallet_funding_kept_fact_actions",
  on: "BEFORE INSERT ON settlement_wallet_funding_kept_fact_actions",
  when: "true",
};
const committed: Caught = {
  ...recorded,
  kind: "CONSTRAINT",
  on: "AFTER INSERT ON settlement_wallet_funding_kept_fact_actions DEFERRABLE INITIALLY DEFERRED",
};

/** The host dies on its way, and whoever asks again learns whether it was done. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  for (const action of ["set-aside", "return"] as const)
    for (const [name, write, isStored] of [
      ["the action", recorded, false],
      ["the commit", committed, true],
    ] as const) {
      const event = `evt_dying_${action}_${isStored}`;
      await keep(bench, event, {
        funding_id: event,
        held_reason: action === "return" ? "set-aside-by-operator" : null,
      });
      const ask = act(bench, event, action);
      await dies(bench, [name, write, isStored], ask, 500);
      await compare.same(`${action} again after a death at ${name}`, isStored ? 409 : 200, ask);
    }
}

/** Many at once, half at either host. The two sides differ from here on. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const event = "evt_crowded";
  await keep(bench, event, { funding_id: event });
  for (const action of ["set-aside", "return"] as const) {
    const answers = await Promise.all(
      times(() => act(bench, event, action)).map((ask, n) =>
        compare.alone(action, "native", ask, n % 2 ? "back" : "front"),
      ),
    );
    const statuses = answers.map(({ status }) => status).sort();
    is(bench, `${action} many times`, () => statuses, [200, ...Array(statuses.length - 1).fill(409)]);
  }
  const { rows } = await databases
    .on("native", "settlement")
    .query<{
      action: string;
      fact_count: number;
    }>(`SELECT action, fact_count FROM ${recorded.table} WHERE event_id = $1 ORDER BY action_sequence`, [event]);
  is(bench, "what was recorded", () => rows.map((row) => [row.action, row.fact_count]), [
    ["set-aside", 1],
    ["returned", 1],
  ]);
}

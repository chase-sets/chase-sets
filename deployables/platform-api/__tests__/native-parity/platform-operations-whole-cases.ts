import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides } from "./databases";
import { after } from "./freshness";
import { expected, unread } from "./payments-reads";
import { alikeCases, caseId, caseRows, caseWords, drawn, drawnId, placed } from "./platform-operations-case-fixtures";
import { operator, paths } from "./platform-operations-reads";
import { known, less, pay, source, whole, type Money } from "./platform-operations-support-decisions";
import {
  at,
  begun,
  closed,
  delivered,
  refused,
  resolved,
  tell,
  type Event,
  type Line,
} from "./platform-operations-support-steps";
import { ago, day, hour } from "./times";

const context = "platform-operations";
const labels = "support-return-label-source-projection";
const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};
const one = (bench: Bench, name: string, caller: CallerName = operator) => bench.at(`${paths.queue}/${name}`, caller);
/** From here on the worker says that it has read every return label. */
const labelled = (bench: Bench) =>
  everywhere(
    bench,
    `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
      VALUES ($1, $2, 'active', now())
      ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = 'active'`,
    [context, labels],
  );
/** Nothing is known again of what was paid. */
const forgotten = async (bench: Bench) => {
  await everywhere(bench, "TRUNCATE support_order_refund_sources, support_order_refund_payments");
  await everywhere(bench, "DELETE FROM event_projection_group_generations WHERE projection_name = ANY($1)", [
    [source, labels],
  ]);
};

type Offer = Readonly<{ key: string } | null>;
type Whole = Readonly<{
  operatorPolicy: Readonly<{
    recommendedAction: string;
    refundCap: string | null;
    refundPrefill: string | null;
    responsibilityReasons: readonly unknown[];
  }>;
  returnEnding: unknown;
  remedy_offer: Readonly<{
    propose: Offer;
    approve: Offer;
    correct: Offer;
    effects: readonly Readonly<{ effect: string; retry: Offer; waive: Offer; release: Offer }>[];
  }>;
}>;

/** Who may give the next yes to a remedy: people are told apart, by their accounts where a record names nobody. */
async function whoApproves(bench: Bench, request: string) {
  const { compare, databases } = bench;
  const { rows } = await databases.on("native", context).query<{
    was: string;
  }>("SELECT remedy_approval::text AS was FROM support_request_pages WHERE support_request_id = $1", [request]);
  const set = (value: string) =>
    everywhere(
      bench,
      "UPDATE support_request_pages SET remedy_approval = remedy_approval || $2::jsonb WHERE support_request_id = $1",
      [request, value],
    );
  const [me, colleague, another] = [id("usr", 9), id("usr", 1), id("usr", 2)];
  const [here, elsewhere] = [accounts.platform, accounts.stranger];
  const yes = (account: string, user?: string) => ({ approvedByAccountId: account, approvedByUserId: user });
  for (const [name, account, user, approvals, isAllowed] of [
    ["a colleague proposed", here, colleague, [], true],
    ["they proposed in another account", elsewhere, me, [], false],
    ["somebody of their account proposed", here, null, [], false],
    ["somebody of another account proposed", elsewhere, null, [], true],
    ["a colleague approved", here, another, [yes(here, colleague)], true],
    ["they approved in another account", here, another, [yes(elsewhere, me)], false],
    ["somebody of their account approved", here, another, [yes(here)], false],
  ] as const) {
    const change = { requiredApprovalCount: 2, reservationStatus: "not-required", reservationExpiresAt: null };
    await set(JSON.stringify({ ...change, proposedByAccountId: account, proposedByUserId: user, approvals }));
    const said = `a remedy to approve after ${name}`;
    const { native } = await compare.same(said, 200, one(bench, request));
    type Told = Readonly<{ remedy_offer: { approve: { allowed: boolean } | null } }>;
    expected(bench, said, native, () => native.json<Told>().remedy_offer.approve?.allowed, isAllowed);
  }
  await everywhere(
    bench,
    "UPDATE support_request_pages SET remedy_approval = $2::jsonb WHERE support_request_id = $1",
    [request, rows[0]!.was],
  );
}

/** Every request as support reads it, with what there is to do about it. */
export async function wholeCases(bench: Bench) {
  const { compare } = bench;
  const seen = new Set<string>();
  const see = (what: string, is: boolean) => is && seen.add(what);
  const all = caseRows.map((row) => String(row.support_request_id));
  const approvable: string[] = [];
  const look = async (when: string, those: readonly string[]) => {
    for (const name of those) {
      const ask = one(bench, encodeURIComponent(name));
      const { native } = await compare.same(`the whole request ${name} ${when}`, 200, ask);
      if (native.status !== 200) continue;
      const { operatorPolicy: policy, returnEnding, remedy_offer: offer } = native.json<Whole>();
      see(policy.recommendedAction, true);
      see(policy.refundCap === null ? "no cap" : "a cap", true);
      see("less than the cap", policy.refundPrefill !== null && policy.refundPrefill !== policy.refundCap);
      see("the cap", policy.refundPrefill !== null && policy.refundPrefill === policy.refundCap);
      see(returnEnding === null ? "no ending" : "an ending", true);
      for (const step of ["propose", "approve", "correct"] as const) see(step, offer[step] !== null);
      if (offer.approve !== null) approvable.push(name);
      for (const effect of offer.effects)
        for (const step of ["retry", "waive", "release"] as const) see(step, effect[step] !== null);
    }
  };
  await look("while nothing is known of its money", all);
  await known(bench);
  await look("of an order nobody recorded", all.slice(0, 40));
  // The orders of those drawn are of several requests each, and all of them have the one line.
  const orders = [...new Set(caseRows.map((row) => String(row.order_id)))];
  for (const [n, order] of orders.entries()) {
    const money = (["unknown", "unrecorded", whole, less] as const)[n % 4]!;
    await pay(bench, order.replace("ord_", "sup_"), money);
  }
  await everywhere(bench, `UPDATE support_order_refund_sources SET line_ids = '["line_1", "line_2"]'`);
  await look("with what was paid", all);
  for (const [what, missing] of [
    ["what is recommended", ["resolve", "escalate", "response"]],
    ["what can be refunded", ["no cap", "a cap", "less than the cap", "the cap"]],
    ["how it ended", ["no ending", "an ending"]],
    ["the steps of a remedy", ["propose", "approve", "correct", "retry", "waive", "release"]],
  ] as const) {
    const without = missing.filter((name) => !seen.has(name));
    compare.note(what, without.length === 0 ? null : `is without ${without.join(", ")}`);
  }

  await everyCaller(bench, "support.platform.view", [
    ["GET", `${paths.queue}/${placed.quiet}`, 200],
    ["GET", `${paths.queue}/${caseId(999)}`, 404],
    ["GET", `${paths.queue}/${caseId(999)}/return-decision`, 404],
  ]);
  for (const name of [`%20${placed.quiet}`, placed.quiet.toLowerCase(), "escalate-overdue", "sup_", "orders", "SUP-1"])
    await compare.same(`no whole request ${name}`, 404, one(bench, name));

  await whoApproves(bench, approvable.at(-1)!);

  // Rows nobody writes.
  const change = (set: string, value: unknown) =>
    everywhere(bench, `UPDATE support_request_pages SET ${set} = $2 WHERE support_request_id = $1`, [
      placed.quiet,
      value,
    ]);
  const usual = caseRows.find((row) => row.support_request_id === placed.quiet)!;
  for (const [name, column, value, typescript] of [
    ["a whole request of a kind nobody knows", "flow_type", "nothing", 400],
    ["a whole request with an offer that is no offer", "offers", "[null]", 500],
  ] as const) {
    await change(column, value);
    await unread(bench, name, one(bench, placed.quiet), typescript);
    await change(column, column === "offers" ? "[]" : usual[column]);
  }
  for (const lines of [
    "[]",
    '[{"lineId": "line_1", "amount": "x", "currencyCode": "USD"}]',
    '[{"lineId": "line_1", "amount": "3"}]',
  ]) {
    await change("affected_line_items", lines);
    await compare.same(`a whole request of ${lines}`, 200, one(bench, placed.quiet));
  }
  await change("affected_line_items", usual.affected_line_items);
  await compare.same("the whole request as it was", 200, one(bench, placed.quiet));
  await forgotten(bench);
}

const disputed = (): Event => [
  "return-condition-disputed",
  { orderId: id("ord", 1), disputedAt: at(hour / 2), reason: caseWords, disputedByAccountId: accounts.stranger },
];
const decidedWith =
  (outcome: string, refundAmount: string | null): (() => Event) =>
  () => [
    "return-decided",
    {
      orderId: id("ord", 1),
      outcome,
      refundAmount,
      reason: `${caseWords} ${outcome}`,
      decidedAt: at(0),
      decidedByAccountId: accounts.platform,
    },
  ];

/** What the seller objected to a return and what support decided, as each of them reads it. */
export async function returnDecisions(bench: Bench) {
  const { compare, databases } = bench;
  const back = () => resolved("return-for-refund");
  const cases = {
    "that was only opened": await begun(bench, {}),
    "that is on its way": await begun(bench, {}, back),
    "that arrived": await begun(bench, {}, back, delivered),
    "that the seller disputes": await begun(bench, {}, back, delivered, disputed),
    "with a full refund": await begun(bench, {}, back, delivered, disputed, decidedWith("full", "40.00")),
    "with a part of it": await begun(bench, {}, back, delivered, disputed, decidedWith("part", "7.50")),
    "without a refund": await begun(bench, {}, back, delivered, disputed, decidedWith("none", null)),
    "of no amount": await begun(bench, {}, () => resolved("return-for-refund", null), delivered),
    "that went no further": await begun(bench, {}, () => resolved("no-action"), closed),
    "of one account": await begun(bench, { sellerAccountId: accounts.owner }, back, delivered),
  } as const;
  const most = new Set<string>();
  const look = async (when: string) => {
    for (const [name, which] of Object.entries(cases)) {
      const { native } = await compare.same(
        `support on a return ${name}, ${when}`,
        200,
        one(bench, `${which}/return-decision`),
      );
      most.add(String(native.json<Line>().maximumRefundAmount));
      for (const caller of ["owner", "stranger"] as const)
        await compare.same(
          `${caller} on a return ${name}, ${when}`,
          caller === "stranger" && name === "of one account" ? 404 : 200,
          bench.at(`${paths.cases}/${which}/return-decision`, caller),
        );
    }
  };
  const disputes = cases["that the seller disputes"];
  await look("while nothing is known of its money");
  await known(bench);
  await look("while nothing is known of its label");
  await labelled(bench);
  await look("of an order nobody recorded");
  for (const [n, which] of Object.values(cases).entries())
    await pay(bench, which, ([whole, less, "unrecorded"] as const satisfies readonly Money[])[n % 3]!);
  await look("with what was paid");
  for (const [n, which] of Object.values(cases).entries())
    for (const side of sides)
      await insert(databases.on(side, context), "support_return_label_sources", {
        support_request_id: which,
        return_shipment_id: `rsh_whole_${n}`,
        status: "delivered",
        label_status: "ready",
        cost_payer: n % 4 === 3 ? "seller" : "buyer",
        postage_amount_cents: [425, null, 99_999][n % 3],
        ship_by_deadline_at: ago(day),
        return_by_deadline_at: ago(-day),
        updated_at: ago(day),
      });
  await look("with its label");
  compare.note("the most that can be refunded", most.size > 4 && most.has("null") ? null : `is ${[...most].join()}`);
  const stopped = [`${labels}:fulfillment:v1`, "fulfillment.return-shipment-rsh_whole_3"];
  await everywhere(
    bench,
    `INSERT INTO event_projection_blocked_streams
       (projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
        last_seen_global_position, state, updated_at)
     VALUES ($1, $2, 1, 1, 1, 'retrying', now())`,
    stopped,
  );
  const { native } = await compare.same(
    "support on a return whose label is stopped",
    200,
    one(bench, `${disputes}/return-decision`),
  );
  expected(bench, "a label that is stopped", native, () => native.json<Line>().maximumRefundAmount, null);
  await everywhere(
    bench,
    "DELETE FROM event_projection_blocked_streams WHERE projection_key = $1 AND stream_id = $2",
    stopped,
  );

  await everyCaller(bench, "support.view", [
    ["GET", `${paths.cases}/${caseId(999_999)}/return-decision`, 404],
    ["GET", `${paths.cases}/${placed.quiet}/return-decision`, 404],
  ]);
  for (const [name, caller, status] of [
    [disputes, "recovery", 404],
    [disputes, operator, 404],
    ["ord_1", "owner", 404],
    [`sup_${"a".repeat(81)}`, "owner", 404],
    [`%20${disputes}`, "owner", 404],
    ["sup_", "owner", 404],
  ] as const) {
    await compare.same(
      `the return ${name} for ${caller}`,
      status,
      bench.at(`${paths.cases}/${name}/return-decision`, caller),
    );
    if (name !== disputes)
      await compare.same(`the return ${name} for support`, status, one(bench, `${name}/return-decision`));
  }
  // A history no host wrote.
  const parked = await begun(bench, {}, back);
  await tell(bench, parked, [["parked"]], 2);
  for (const caller of ["owner", "stranger"] as const)
    await compare.same(
      `${caller} on a history no host wrote`,
      200,
      bench.at(`${paths.cases}/${parked}/return-decision`, caller),
    );
  await forgotten(bench);
}

/** The order somebody asks about, before they open a request. */
export async function casesOrders(bench: Bench) {
  const { compare, databases } = bench;
  const order = (n: number) => id("ord", 70_000 + n);
  const line = (lineId: string, more: Line = {}) => ({
    lineId,
    itemTitle: caseWords,
    productSummary: { rarity: "Rare", 9: 1, 10: 2 },
    quantity: 2,
    ...more,
  });
  const orders = {
    plain: { return_context: [line("line_b"), line("line_a"), line("line_c")] },
    bare: { return_context: [] },
    few: { return_context: [{ lineId: "line_a" }, line("line_b", { quantity: null, more: 1 })] },
    both: { return_context: [line("line_a")], seller_account_id: accounts.owner },
    sold: { return_context: [line("line_a")], buyer_account_id: accounts.stranger, seller_account_id: accounts.owner },
    others: { return_context: [], buyer_account_id: accounts.platform },
  } as const satisfies Readonly<Record<string, Line>>;
  const names = Object.keys(orders) as readonly (keyof typeof orders)[];
  const orderOf = (name: keyof typeof orders) => order(names.indexOf(name));
  for (const side of sides) {
    const db = databases.on(side, context);
    for (const name of names) {
      await insert(db, "support_order_sources", {
        order_id: orderOf(name),
        buyer_account_id: accounts.owner,
        seller_account_id: accounts.stranger,
        status: "delivered",
        total_amount: "1234.5",
        created_at: ago(day),
        updated_at: ago(day),
        ...orders[name],
        return_context: JSON.stringify(orders[name].return_context),
      });
      for (const [line_id, amount, currency_code] of [
        ["line_a", "12.50", "USD"],
        ["line_b", "0", null],
      ] as const)
        await insert(db, "support_order_affected_line_amounts", {
          order_id: orderOf(name),
          line_id,
          amount,
          currency_code,
        });
    }
  }
  const ask = (name: string, caller: CallerName = "owner"): Ask => bench.at(`${paths.cases}/orders/${name}`, caller);
  const told = async (when: string) => {
    for (const name of names)
      for (const caller of ["owner", "stranger"] as const) {
        const isTheirs = !(name === "both" && caller === "stranger") && !(name === "others" && caller === "owner");
        await compare.same(
          `the order ${name} for ${caller}, ${when}`,
          isTheirs ? 200 : 404,
          ask(orderOf(name), caller),
        );
      }
  };
  await told("without a request");
  // The first that is open, whoever opened it.
  const moved = [alikeCases[0], alikeCases[1], drawnId(0), drawnId(1)];
  for (const [n, status] of ["closed", "open", "waiting-on-buyer", "cancelled"].entries())
    await everywhere(
      bench,
      `UPDATE support_request_pages SET order_id = $2, status = $3, opened_at = $4 WHERE support_request_id = $1`,
      [moved[n], orderOf(n % 2 ? "plain" : "sold"), status, ago((5 - n) * day)],
    );
  await everywhere(bench, "UPDATE support_request_pages SET order_id = $2 WHERE support_request_id = $1", [
    drawnId(drawn - 1),
    orderOf("plain"),
  ]);
  await told("with a request");
  await compare.same("an order with spaces", 200, ask(`%20${orderOf("plain")}%20`));

  const required = "Order is required.";
  const other = "Expected an order ID starting with ord_.";
  for (const [name, message] of [
    ["%20", required],
    ["%C2%A0", required],
    ["1", other],
    ["ORD_1", other],
    ["sup_1", other],
    ["ord_", "Order not found for support."],
    [order(999), "Order not found for support."],
    [orderOf("others"), "Support request is not available for this account."],
  ] as const)
    await refused(bench, `the order ${name}`, 404, message, ask(name));
  await everyCaller(bench, "support.view", [["GET", `${paths.cases}/orders/${order(999)}`, 404]]);

  await everywhere(bench, "ALTER TABLE support_order_affected_line_amounts RENAME TO put_away");
  await unread(bench, "an order whose lines nobody finds", ask(orderOf("plain")), 404);
  await everywhere(bench, "ALTER TABLE put_away RENAME TO support_order_affected_line_amounts");
  await compare.same("the order again", 200, ask(orderOf("plain")));
}

/** What became of an attempt cannot be asked in any other way. */
export async function lookups(bench: Bench) {
  const { compare } = bench;
  const which = await begun(bench, {});
  const [key, hash] = ["a".repeat(22), "0".repeat(64)];
  const good = `actionKind=close&requestHash=${hash}`;
  const ask = (name: string | null, query: string, attempt = key, caller: CallerName = "owner") =>
    bench.at(`${paths.cases}${name === null ? "" : `/${name}`}/participant-attempts/${attempt}?${query}`, caller);
  const none = { outcome: "not-recorded" };
  for (const [name, request] of [
    ["an attempt nobody made", ask(which, good)],
    ["an attempt on nobody's request", ask(caseId(999_999), good)],
    ["an attempt on the request of others", ask(which, good, key, "recovery")],
    ["an attempt on a page without events", ask(placed.quiet, good)],
    ["an attempt to open one", ask(null, `requestHash=${hash}`)],
    ["the same in another order", ask(which, `requestHash=${hash}&actionKind=close`)],
    ["the same in other letters", ask(which, `requestHas%68=${hash}&actionKind=cl%6Fse`)],
  ] as const) {
    const { native } = await compare.same(name, 200, request);
    expected(bench, name, native, () => native.json(), none);
  }
  const [noQuery, noAction, noAttempt, noTarget] = [
    "invalid-participant-query",
    "invalid-participant-action",
    "invalid-participant-attempt",
    "invalid-participant-target",
  ];
  for (const [code, request] of [
    [noQuery, ask(which, "")],
    [noQuery, ask(which, "actionKind=close")],
    [noQuery, ask(which, `requestHash=${hash}`)],
    [noQuery, ask(which, `${good}&more=1`)],
    [noQuery, ask(which, `${good}&actionKind=close`)],
    [noQuery, ask(which, `${good}&=`)],
    [noQuery, ask(null, good)],
    [noQuery, ask(null, "")],
    [noAction, ask(which, `actionKind=&requestHash=${hash}`)],
    [noAction, ask(which, `actionKind=Close&requestHash=${hash}`)],
    [noAction, ask(which, `actionKind=open-support-request&requestHash=${hash}`)],
    [noAction, ask(which, `actionKind=constructor&requestHash=${hash}`)],
    [noAttempt, ask(which, "actionKind=close&requestHash=")],
    [noAttempt, ask(which, `actionKind=close&requestHash=${"A".repeat(64)}`)],
    [noAttempt, ask(which, good, "a".repeat(21))],
    [noAttempt, ask(which, good, "a".repeat(129))],
    [noAttempt, ask(null, `requestHash=${hash}`, `${key}.`)],
  ] as const) {
    const { native } = await compare.same(`${code} by ${request.path}`, 400, request);
    const { error } = native.json<{ error: Line }>();
    compare.note(`${code} by ${request.path}`, error.code === code ? null : `is ${String(error.code)}`);
  }
  for (const name of ["ord_1", "sup_", "sup_a%20", `sup_${"a".repeat(81)}`]) {
    const { native } = await compare.same(`an attempt on ${name}`, 400, ask(name, good));
    const { error } = native.json<{ error: Line }>();
    compare.note(`an attempt on ${name}`, error.code === noTarget ? null : `is ${String(error.code)}`);
  }
  await everyCaller(bench, "support.view", [
    ["GET", `${paths.cases}/${caseId(999_999)}/participant-attempts/${key}?${good}`, 200],
    ["GET", `${paths.cases}/participant-attempts/${key}`, 400],
  ]);

  // Each waits for all that this context follows, and one that names it does so at both hosts.
  const { rows } = await bench.databases
    .on("native", context)
    .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events");
  const behind = { [context]: Number(rows[0]!.last) + 1_000 };
  for (const [path, caller] of [
    [`${paths.queue}/${placed.quiet}`, operator],
    [`${paths.queue}/${which}/return-decision`, operator],
    [`${paths.cases}/${which}/return-decision`, "owner"],
    [`${paths.cases}/orders/${id("ord", 70_000)}`, "owner"],
    [`${paths.cases}/${which}/participant-attempts/${key}?${good}`, "owner"],
    [`${paths.cases}/participant-attempts/${key}?requestHash=${hash}`, "owner"],
  ] as const) {
    const ask = after(bench, path, behind, caller);
    const own = { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: context } };
    await compare.same(`${path} behind something newer`, 503, own);
  }
}

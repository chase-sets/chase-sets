import { CHASE_SETS_READ_TARGET_CONTEXT_HEADER } from "@chase-sets/http/responses";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import * as held from "./identity-attempts";
import { policy } from "./ordering-fixtures";
import { postage, purchase, sale } from "./ordering-reads";
import {
  cancelled as cancelledEvent,
  checkouts as made,
  listing,
  ofPending,
  orders,
  pending,
  source,
  streamOf,
  tell,
} from "./ordering-writes-fixtures";
import { expected } from "./payments-reads";
import { strike } from "./collections-failures";

type Line = Readonly<Record<string, unknown>>;
type Made = Readonly<{ id: string; version: number; status: string }>;

export const context = "ordering";
export const count = (bench: Bench, side?: Side) => held.events(bench, side, context);
export const align = (bench: Bench) => held.align(bench, context);
export const everywhere = async ({ databases }: Bench, sql: string, values: readonly unknown[] = []) => {
  for (const side of sides) await databases.on(side, context).query(sql, [...values]);
};

/** What the API says of any failure of its own. */
export const failure = "Internal server error.";

/** Looks at what the native side says of a refusal or a failure. */
export async function refused(bench: Bench, name: string, ask: Ask, message: string, door: "front" | "back" = "front") {
  const { native } = await bench.compare.same(name, message === failure ? 500 : 400, ask, { door });
  const { error } = native.json<{ error?: Line }>();
  bench.compare.note(name, error?.message === message ? null : `is refused with ${String(error?.message)}`);
}

const orderPath = (caller: CallerName) => (caller === "stranger" ? sale : purchase);
/** The stranger sold what the owner bought. */
const cancel = ({ at }: Bench, n: number, caller: "owner" | "stranger" = "owner", body?: unknown) =>
  at(`${orderPath(caller)(n)}/cancel`, caller, { method: "POST", ...(body === undefined ? {} : { body }) });

const checkout = "/account/purchases/checkout/orders";
const ordersOf = (n: number | string, sourceType = "cart-checkout") =>
  `${checkout}?${new URLSearchParams({ sourceType, checkoutSessionId: typeof n === "string" ? n : source(n) })}`;

/** Which orders a checkout made. */
export async function checkouts(bench: Bench) {
  const { compare, at } = bench;
  type Told = Readonly<{ orderIds: readonly string[]; orderedLines?: unknown }>;
  const asked = async (
    name: string,
    path: string,
    right: readonly number[],
    caller: CallerName = "owner",
    lines: readonly unknown[] | null = null,
  ) => {
    const { native } = await compare.same(`checkout: ${name}`, 200, at(path, caller));
    const told = () => native.json<Told>();
    expected(bench, `checkout: ${name}`, native, () => told().orderIds.join(), right.map((n) => id("ord", n)).join());
    expected(bench, `checkout: the lines of ${name}`, native, () => told().orderedLines ?? null, lines);
  };
  await asked("made", ordersOf(made.made), [1, 2], "owner", [{ lineKey: "cli_1", quantity: 2 }]);
  await asked("bought now", ordersOf(made.boughtNow, "buy-now"), [3], "owner", []);
  await asked("bought another way", ordersOf(made.boughtNow), []);
  await asked("of another", ordersOf(made.ofAnother), []);
  await asked("of another, by that one", ordersOf(made.ofAnother), [4], "recovery");
  await asked("still being made", ordersOf(made.pending), [ofPending[0], ofPending[1]]);
  await asked("made in part", ordersOf(made.pendingInPart), []);
  await asked("with an order of another", ordersOf(made.pendingForAnother), []);
  await asked("taken back", ordersOf(made.compensating), []);
  await asked("nobody knows", ordersOf("nothing"), []);
  await asked("without a name", `${checkout}?sourceType=buy-now`, []);
  const twice = `${ordersOf(made.made)}&checkoutSessionId=x&sourceType=y`;
  await asked("asked for twice", twice, [1, 2], "owner", [{ lineKey: "cli_1", quantity: 2 }]);
  for (const one of ["empty", "blank", "numbered"] as const)
    await compare.same(`checkout: ${one}`, 500, at(ordersOf(made[one]), "owner"));
  const wrong = "Ordering checkout source must be cart-checkout or buy-now.";
  for (const type of ["", "cart", "offer-acceptance", "Buy-Now"])
    await refused(bench, `checkout of ${JSON.stringify(type)}`, at(ordersOf(made.made, type), "owner"), wrong);
  await refused(bench, "checkout of nothing", at(checkout, "owner"), wrong);
  await compare.same("checkout: a zero", 500, at(`${checkout}?sourceType=buy-now&checkoutSessionId=%00`, "owner"));
  // It is told what was stored a moment ago.
  const position = Number(
    (
      await bench.databases
        .on("native", context)
        .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events")
    ).rows[0]!.last,
  );
  const after = (seen: number) => {
    const ask = fresh.after(bench, ordersOf(made.made), { ordering: seen });
    return { ...ask, headers: { ...ask.headers, [CHASE_SETS_READ_TARGET_CONTEXT_HEADER]: context } };
  };
  await compare.same("checkout: that is there", 200, after(position));
  await compare.same("checkout: ahead", 503, after(position + 1));

  // Its orders are looked for, and meanwhile whoever made them stores that they are, with the lines they hold.
  const late = made.pending;
  const lines = [{ lineKey: "cli_late", quantity: 3 }];
  await held.blocking(
    bench,
    (client) => client.query("LOCK TABLE event_store_events IN ACCESS EXCLUSIVE MODE"),
    async (release) => {
      const all = asked("made as it is asked for", ordersOf(late), [ofPending[0], ofPending[1]], "owner", lines);
      await held.waiting(bench, context);
      await note(bench, late, { status: "created", ordered_lines: JSON.stringify(lines) });
      await release();
      await all;
    },
    context,
  );
  await note(bench, late, { status: "pending", ordered_lines: null });
}

const note = (bench: Bench, n: number, of: Readonly<{ status: string; ordered_lines: string | null }>) =>
  everywhere(
    bench,
    "UPDATE ordering_order_source_claims SET status = $1, ordered_lines = $2 WHERE source_reference_id = $3",
    [of.status, of.ordered_lines, source(n)],
  );

/** Who may change what. */
export async function writers(bench: Bench) {
  await everyCaller(bench, "orders.manage", [
    ["POST", `${purchase(9_999)}/cancel`, 400],
    ["POST", `${sale(9_999)}/cancel`, 400],
  ]);
  await everyCaller(bench, "postage-policies.manage", [
    ["POST", postage, 400],
    ["PUT", `${postage}/${policy(99)}`, 400],
    ["POST", `${postage}/preview`, 200],
    ["POST", `${postage}/${policy(99)}/activate`, 400],
    ["POST", `${postage}/${policy(99)}/clone`, 400],
    ["POST", `${postage}/${policy(99)}/retire`, 400],
  ]);
  await everyCaller(bench, "a caller", [
    ["GET", checkout, 400],
    ["GET", ordersOf("nothing"), 200],
  ]);
}

const claims = async ({ databases }: Bench, n: number, side: Side = "native") => {
  const { rows } = await databases.on(side, context).query<{
    status: string;
  }>("SELECT status FROM ordering_listing_purchase_limit_claims WHERE source_reference_id = $1 ORDER BY claim_id", [source(n)]);
  return rows.map(({ status }) => status).join();
};
const used = async ({ databases }: Bench, n: number, line = 1, side: Side = "native") => {
  const { rows } = await databases.on(side, context).query<{ used: string }>(
    `SELECT day_quantity || ' ' || customer_account_quantity AS used FROM ordering_listing_purchase_limit_usage
      WHERE buyer_account_id = $1 AND listing_id = $2`,
    [accounts.owner, listing(n, line)],
  );
  return rows[0]?.used;
};
const must = ({ compare }: Bench, name: string, is: unknown, right: unknown) =>
  compare.note(name, is === right ? null : `is ${String(is)}, not ${String(right)}`);

/** What may be cancelled, by whom, and what each is told who may not. */
export async function cancelled(bench: Bench) {
  const { compare, at } = bench;
  const said = (what: string, why: string) => `${what} cancellation is ${why}`;
  for (const [name, reason] of [
    [
      "unshipped",
      "not ready yet because its shipment is still being set up. Try again in a few minutes, and contact support if this does not change.",
    ],
    ["stopped", "now handled through support because its shipment was cancelled."],
    ["packing", "now handled through support because fulfillment has started."],
    ["packed", "now handled through support because fulfillment has started."],
  ] as const) {
    await refused(bench, `a purchase: ${name}`, cancel(bench, orders[name]), said("Purchase", reason));
    await refused(bench, `a sale: ${name}`, cancel(bench, orders[name], "stranger"), said("Sale", reason));
  }
  await refused(
    bench,
    "a purchase that is over",
    cancel(bench, orders.over),
    "Only pending purchases can be cancelled.",
  );
  await refused(
    bench,
    "a sale that is over",
    cancel(bench, orders.over, "stranger"),
    "Only pending sales can be cancelled.",
  );
  const confirming =
    "This purchase's payment is still being confirmed, so it cannot be cancelled until the payment completes or fails.";
  await refused(bench, "a purchase that is being paid", cancel(bench, orders.confirming), confirming);
  const stranger = { method: "POST" };
  await refused(
    bench,
    "a sale as a purchase",
    at(`${purchase(1)}/cancel`, "stranger", stranger),
    "Purchase not found.",
  );
  await refused(bench, "a purchase as a sale", at(`${sale(1)}/cancel`, "owner", stranger), "Sale not found.");
  await refused(bench, "an order without a history", cancel(bench, orders.onlyAPage), "Order must be created first.");
  await align(bench);

  for (const [name, caller, version, body] of [
    ["reserving", "owner", 2],
    ["paying", "owner", 4, {}],
    ["declined", "owner", 4, "{"],
    ["ready", "owner", 5, "null"],
    ["readyToo", "stranger", 5, { reason: "seller-cancelled" }],
    ["bySeller", "stranger", 2, ""],
    ["limitedToo", "stranger", 2],
    ["withoutSource", "owner", 2],
    ["withoutLines", "owner", 2],
    ["settled", "owner", 6],
    ["untold", "owner", 2],
  ] as const satisfies readonly (readonly [keyof typeof orders, "owner" | "stranger", number, unknown?])[]) {
    const { native } = await compare.same(name, 200, cancel(bench, orders[name], caller, body));
    expected(bench, name, native, () => native.json<Made>().version, version);
  }
  must(bench, "the limit of one bought now", await used(bench, orders.limitedToo), "4 8");

  await compare.same("one with limits", 200, cancel(bench, orders.limited));
  must(
    bench,
    "its claims",
    await claims(bench, orders.limited),
    "released,released,released,released,released,claimed,claimed,claimed",
  );
  for (const [line, right] of [
    [1, "4 8"],
    // Another day was counted since.
    [2, "5 7"],
    [3, "5 9"],
    [4, "0 0"],
    [5, undefined],
  ] as const)
    must(bench, `what is used of listing ${line}`, await used(bench, orders.limited, line), right);
}

/** One host cancels what the other did, before and after its page says so. */
export async function again(bench: Bench) {
  const { compare, databases } = bench;
  const { overAlready } = orders;
  for (const side of sides)
    await tell(databases.on(side, context), streamOf(overAlready), [cancelledEvent(overAlready)], 1);
  const before = await count(bench);
  for (const [name, n, caller, version] of [
    ["one that ended a moment ago", overAlready, "owner", 2],
    ["one that was cancelled", orders.reserving, "stranger", 2],
    ["one its seller cancelled", orders.bySeller, "owner", 2],
  ] as const)
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`${name}, ${door}`, 200, cancel(bench, n, caller), { door });
      expected(bench, name, native, () => native.json<Made>().version, version);
    }
  must(bench, "what was stored again", await count(bench), before);
  must(bench, "the limit of one that ended a moment ago", await claims(bench, overAlready), "released");
  await bench.sync();
  for (const door of ["front", "back"] as const) {
    for (const n of [overAlready, orders.reserving, orders.bySeller, orders.limited])
      await refused(
        bench,
        `${n} when its page says so`,
        cancel(bench, n),
        "Only pending purchases can be cancelled.",
        door,
      );
    await compare.same("its page", 200, bench.at(purchase(orders.limited), "owner"), { door });
    await compare.same("the page of one that was sold", 200, bench.at(sale(orders.readyToo), "stranger"), { door });
  }
}

/** What no host wrote is not told to anyone as if the caller could mend it. */
export async function odd(bench: Bench) {
  const { compare, databases, at } = bench;
  const before = await count(bench);
  await compare.same("an event that is too large", 500, cancel(bench, orders.crowded));
  must(bench, "what is too large", await count(bench), before);

  for (const side of sides)
    await tell(databases.on(side, context), streamOf(orders.noted), [["ordering.order.parity-noted", {}]], 1);
  for (const [name, ask] of [
    ["an event nobody writes", cancel(bench, orders.noted)],
    ["an event nobody writes, in a checkout", at(ordersOf(made.pendingNoted), "owner")],
    ["an address nobody writes", cancel(bench, orders.oddEmail)],
  ] as const)
    await compare.same(name, 500, ask);
  await align(bench);
}

export const audit = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: id("usr", 1), forAccountId: accounts.owner },
} as unknown as EventStoreContext;

/** Somebody else has what a cancellation needs. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  for (const [name, sql, value] of [
    [
      "a claim",
      "SELECT FROM ordering_listing_purchase_limit_claims WHERE source_reference_id = $1 FOR UPDATE",
      source(orders.held),
    ],
  ] as const)
    await held.blocking(
      bench,
      (client) => client.query(sql, [value]),
      async (release) => {
        const asked = compare.same(`one that waits for ${name}`, 200, cancel(bench, orders.held));
        await held.waiting(bench, context);
        await release();
        await asked;
      },
      context,
    );
  must(bench, "the limit of one that waited", await used(bench, orders.held), "4 8");

  // Another event is first. Nothing of the cancellation is kept.
  const { overtaken } = orders;
  const [eventType, payload] = pending(overtaken);
  await held.blocking(
    bench,
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
        { streamId: streamOf(overtaken), expectedVersion: 1, context: audit, events: [{ eventType, payload }] },
      ]),
    async (release) => {
      const asked = compare.same("one that is overtaken", 409, cancel(bench, overtaken));
      await held.waiting(bench, context);
      await release();
      const { native } = await asked;
      const { code } = native.json<{ error: { code: string } }>().error;
      compare.note("one that is overtaken", code === "conflict" ? null : `is refused as ${code}`);
    },
    context,
  );
  for (const side of sides) {
    must(bench, `the claim of one that is overtaken, ${side}`, await claims(bench, overtaken, side), "claimed");
    must(bench, `the limit of one that is overtaken, ${side}`, await used(bench, overtaken, 1, side), "5 9");
  }
  await align(bench);
  const { native } = await compare.same("one that was overtaken, again", 200, cancel(bench, overtaken));
  expected(bench, "one that was overtaken, again", native, () => native.json<Made>().version, 3);
}

/** The host dies before or as a cancellation is committed, and the caller asks again. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const kind = "ordering.order.cancelled";
  for (const [name, n, write, isStored] of [
    ["before it is committed", orders.dead, held.inserted(kind), false],
    ["as it is committed", orders.deadToo, held.committing(kind), true],
  ] as const) {
    await strike(bench, context, name, cancel(bench, n), write, isStored);
    must(bench, `the claim of one that died ${name}`, await claims(bench, n), isStored ? "released" : "claimed");
    if (isStored) await compare.alone(`the other side ${name}`, "typescript", cancel(bench, n), "front", 200);
    await align(bench);
    for (const door of ["front", "back"] as const) {
      const { native } = await compare.same(`one that died ${name}, ${door}`, 200, cancel(bench, n), { door });
      expected(bench, name, native, () => native.json<Made>().version, 2);
    }
    must(bench, `the limit of one that died ${name}`, await used(bench, n), "4 8");
  }
}

const crowd = 12;

/** Many at once, by both sides of an order and at both hosts. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  for (const [n, both] of [
    [orders.raced, false],
    [orders.racedToo, true],
  ] as const) {
    const before = await count(bench);
    const asks = Array.from({ length: crowd }, (_, index) =>
      cancel(bench, n, both && index % 4 > 1 ? "stranger" : "owner"),
    );
    const answers = await atOnce(bench, `${n} at once`, [200, 400, 409], asks);
    const versions = new Set(
      answers.filter(({ status }) => status === 200).map((answer) => answer.json<Made>().version),
    );
    must(bench, `the versions of ${n}`, [...versions].join(), "2");
    must(bench, `the events of ${n}`, (await count(bench)) - before, 1);
    must(bench, `the limit of ${n}`, await used(bench, n), "4 8");
    // The other side is told once, by whoever was first here.
    const { rows } = await databases.on("native", context).query<{
      reason: string;
    }>("SELECT payload ->> 'reason' AS reason FROM event_store_events WHERE stream_id = $1 AND stream_version = 2", [streamOf(n)]);
    const first = rows[0]?.reason === "seller-cancelled" ? "stranger" : "owner";
    await compare.alone(`${n} on the other side`, "typescript", cancel(bench, n, first), "front", 200);
    await align(bench);
  }
}

/** All that is stored is the same, and nothing private is in what the native host tells others. */
export async function stored(bench: Bench) {
  const { compare, databases, fixture, hosts } = bench;
  await bench.sync();
  // A host that is asked to stop sends what it has not told yet.
  await bench.restart();
  for (const [table, key] of [
    ["event_store_events", "global_position"],
    ["event_store_streams", "stream_id"],
    ["ordering_order_pages", "display_reference, order_id"],
    ["ordering_order_hold_pages", "hold_id"],
    ["ordering_order_source_claims", "source_type, source_reference_id"],
    ["ordering_listing_purchase_limit_claims", "claim_id"],
    ["ordering_listing_purchase_limit_usage", "buyer_account_id, listing_id"],
    ["ordering_postage_policy_pages", "created_at, policy_id"],
    ["ordering_postage_policy_history", "history_id"],
  ] as const) {
    const on = (side: Side) => databases.on(side, context);
    const rows = await compare.rows(table, on, `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`);
    compare.note(`${table} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, word] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/marketplace/admin/postage-policies/{id}/retire"],
  ] as const) {
    compare.note(name, text.includes(word) ? null : `do not hold ${word}`);
    for (const [index, secret] of [...fixture.secrets, accounts.owner].entries())
      compare.note(name, text.includes(secret) ? `hold what they may not, ${index}` : null);
  }
}

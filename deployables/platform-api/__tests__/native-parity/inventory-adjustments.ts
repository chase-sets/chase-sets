import { createHash } from "node:crypto";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, refusal, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { readable, send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { after } from "./freshness";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { count, finished, says } from "./inventory-locations";
import { single } from "./inventory-reads";
import { costEvents, stockEvents } from "./inventory-receipts";
import { contextOf, decide, orderId, stock, stockUp } from "./inventory-stock";
import { item } from "./inventory-words";

const adjusted = "inventory.item.adjusted";
const released = "inventory.hold.released";
const recorded = "inventory.hold-collision-recorded";

/** Why stock changed, in a seller's own words. None of it may be logged. */
export const unlogged = ["Maren dropped it", "behind Rosewood"] as const;
const [reason, note] = unlogged;

const named = (n: number) => `2d1f7a50-8c3b-4e6d-9f21-${String(n).padStart(12, "0")}`;
let last = 0;
const next = () => named((last += 1));

type Body = Readonly<Record<string, unknown>>;
type Sent = Readonly<{ attempt?: string; caller?: CallerName }>;
export type Both = Readonly<Record<Side, Answer>>;
type Told = Readonly<{ version: number; status: string }>;

const adjust = ({ at }: Bench, n: number, body: unknown, { attempt = next(), caller = "owner" }: Sent = {}) =>
  at(`${single(n)}/adjustments`, caller, {
    method: "POST",
    body,
    headers: { "Inventory-Mutation-Attempt": attempt },
  });
const more = (quantityDelta: unknown, rest: Body = {}): Body => ({ quantityDelta, reason, ...rest });
const less = more;
/** A sale the orders give way to. */
const honored = (quantityDelta: number, rest: Body = {}) =>
  less(quantityDelta, { collisionMode: "honor-offline", confirmSellerCannotFulfill: true, ...rest });
const actual = (unitAmount: string) => ({ kind: "actual", currencyCode: "USD", unitAmount });

/** Changes the same item on both sides, with one attempt, and notes the version and the status told. */
async function changedTo(
  bench: Bench,
  name: string,
  ask: Ask | ((side: Side) => Ask),
  version: number,
  { status = "adjusted", door = "front" }: Readonly<{ status?: string; door?: "front" | "back" }> = {},
) {
  const answers = await bench.compare.same(name, 200, ask, { door });
  if (answers.native.status !== 200) return answers;
  const told = answers.native.json<Told>();
  const isRight = told.version === version && told.status === status;
  bench.compare.note(name, isRight ? null : `is ${told.status} at ${told.version}, not ${status} at ${version}`);
  return answers;
}

/** The same attempt once more at either host, which stores nothing and is told the same. */
export async function again(bench: Bench, name: string, status: number, ask: Ask | ((side: Side) => Ask), first: Both) {
  const before = await count(bench);
  for (const door of ["back", "front"] as const) {
    const title = `${name}, again at the ${door}`;
    const { native } = await bench.compare.same(title, status, ask, { door });
    bench.compare.note(title, readable(native.text) === readable(first.native.text) ? null : `is told ${native.text}`);
  }
  bench.compare.note(`${name}, again`, (await count(bench)) === before ? null : "stored events");
}

export async function refused(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const [before, attempts] = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  const notAccepted = "inventory_mutation_refused";
  const failed = "Request failed.";
  const unreadable = "Inventory stock history is unavailable";
  const correction = { quantityDelta: 0, reasonCode: "correction", receiptCost: { kind: "unknown" } };
  const orders = "Honor offline cannot displace";
  const notForAReturn = "Copies from a return go back into stock from the return.";
  const tooMany = "Inventory mutation quantity is invalid.";
  for (const [name, n, body, word, status = 400] of [
    ["a body that is no JSON", stock.free, "{", notAccepted],
    ["a list", stock.free, [], notAccepted],
    ["a field nobody knows", stock.free, more(1, { accountId: accounts.owner }), notAccepted],
    ["a cost that is none", stock.free, more(1, { receiptCost: null }), notAccepted],
    ["a cost of another kind", stock.free, more(1, { receiptCost: { kind: "free" } }), notAccepted],
    ["a cost below nothing", stock.free, more(1, { receiptCost: actual("-1") }), notAccepted],
    [
      "a rate above all of it",
      stock.free,
      more(1, { receiptCost: { kind: "market-rate-v2", marketUnitAmount: "1", rateBps: 10_001 } }),
      notAccepted,
    ],
    ["a day for less", stock.free, less(-1, { acquisitionOccurredAt: null }), failed],
    ["a day for nothing", stock.free, more(0, { acquisitionOccurredAt: "2026-01-01T00:00:00Z" }), failed],
    ["a cost for less", stock.free, less(-1, { receiptCost: actual("1") }), failed],
    ["a correction of more", stock.free, { ...correction, quantityDelta: 1, reason, correctsEntryId: "evt_1" }, failed],
    ["a correction of nothing", stock.free, { ...correction, reason, correctsEntryId: " " }, failed],
    [
      "a correction without a cost",
      stock.free,
      more(0, { reasonCode: "correction", correctsEntryId: "evt_1" }),
      failed,
    ],
    [
      "a correction for another reason",
      stock.free,
      { ...correction, reason, reasonCode: "found", correctsEntryId: "evt_1" },
      failed,
    ],
    [
      "a reason nobody may choose",
      stock.free,
      less(-1, { reasonCode: "sold-external-channel" }),
      "Choose why the quantity changed.",
    ],
    [
      "a reason only a return has",
      stock.free,
      more(1, { reasonCode: "return-restocked" }),
      "Choose why the quantity changed.",
    ],
    ["a note that is no text", stock.free, more(1, { note: 5 }), "The note must be text."],
    ["a choice nobody knows", stock.free, less(-1, { collisionMode: "both" }), "Choose whether to keep the orders"],
    ["a sale of more", stock.free, honored(1), "when you're taking stock away"],
    ["a sale for another reason", stock.free, honored(-1, { reasonCode: "lost" }), "Sold outside Chase Sets"],
    [
      "a sale nobody confirmed",
      stock.free,
      honored(-1, { confirmSellerCannotFulfill: "true" }),
      "honor_offline_confirmation_required",
    ],
    ["a day that is no text", stock.free, more(1, { acquisitionOccurredAt: 5 }), ""],
    ["a day nobody can read", stock.free, more(1, { acquisitionOccurredAt: "yesterday" }), ""],
    ["a day without a zone", stock.free, more(1, { acquisitionOccurredAt: "2026-01-01T00:00:00" }), ""],
    ["a day that is to come", stock.free, more(1, { acquisitionOccurredAt: "2099-01-01T00:00:00Z" }), ""],
    ["a day before any card", stock.free, more(1, { acquisitionOccurredAt: "1899-12-31T23:59:59Z" }), ""],
    ["a day no month has", stock.free, more(1, { acquisitionOccurredAt: "2026-02-30T00:00:00Z" }), ""],
    ["a zone nobody lives in", stock.free, more(1, { acquisitionOccurredAt: "2026-01-01T00:00:00+16:00" }), ""],
    ["half a card", stock.free, more(0.5), "safe integer"],
    ["half a card less", stock.free, less(-1.5), "safe integer"],
    ["no number", stock.free, more("many"), "safe integer"],
    ["more than can be counted", stock.free, more(1e21), "safe integer"],
    ["nothing", stock.free, more(0), "must change inventory"],
    ["no change at all", stock.free, {}, "must change inventory"],
    ["nothing, at a cost", stock.free, more(0, { receiptCost: actual("1") }), "Only receipts can carry a cost."],
    ["more than there is", stock.free, less(-11), "cannot fall below zero"],
    ["more than there is, to a sale", stock.free, honored(-11), "cannot fall below zero"],
    ["more for no reason", stock.free, more(1, { reason: " \t" }), "Choose why the quantity changed."],
    ["less for no reason", stock.free, less(-1, { reason: undefined }), "Choose why the quantity changed."],
    ["more that a return brought", stock.free, more(1, { reason: " return-restocked " }), notForAReturn],
    ["less that a return brought", stock.free, less(-1, { reason: " return-restocked " }), notForAReturn],
    ["a sale that a return brought", stock.free, honored(-1, { reason: "return-restocked" }), notForAReturn],
    ["more than an item holds", stock.free, more(2_147_483_647), tooMany],
    ["more than an item holds, for no reason", stock.free, more(2_147_483_647, { reason: "" }), tooMany],
    ["less than an item holds at most", stock.free, less(-2_147_483_647), "cannot fall below zero"],
    ["less than any item holds", stock.free, less(-2_147_483_648, { reason: "" }), tooMany],
    ["less than any item holds, of an item nobody has", 999, less(-2_147_483_648), tooMany],
    ["less for no reason, of an item nobody has", 999, less(-1, { reason: "" }), "Choose why the quantity changed."],
    ["more for no reason, of an item nobody has", 999, more(1, { reason: "" }), "Inventory item not found."],
    ["less for no reason than there is", stock.free, less(-11, { reason: "" }), "Choose why the quantity changed."],
    ["a reason that has no text", stock.free, more(1, { reason: { toString: 1 } }), "", 500],
    ["a number that has none", stock.free, more({ valueOf: 1, toString: 1 }), "", 500],
    ["a reason that cannot be stored", stock.free, more(1, { reason: "a\u0000b" }), "", 500],
    ["an item nobody has", 999, more(1), "Inventory item not found."],
    ["less of an item nobody has", 999, less(-1), "Inventory item not found."],
    ["an item of another", stock.ofStranger, more(1), "Inventory item not found."],
    ["less of an item of another", stock.ofStranger, less(-1), "Inventory item not found."],
    ["an item with a hold nobody can read", stock.oddHold, more(1), unreadable],
    ["less of an item with a hold nobody can read", stock.oddHold, less(-1), unreadable],
    ["an item with a change nobody can read", stock.oddChange, more(1), unreadable],
    ["less of an item with a change nobody can read", stock.oddChange, less(-1), unreadable],
    ["an item that keeps more than there is", stock.tooMuchHeld, more(5), unreadable],
    ["less of an item that keeps more than there is", stock.tooMuchHeld, less(-1), unreadable],
    ["what a seller set aside", stock.promised, honored(-10), orders],
    ["what was let go before", stock.letGo, honored(-1), "Only confirmed inventory reservations can be released."],
    [
      "a correction of an entry nobody knows",
      stock.free,
      { ...correction, reason, correctsEntryId: "evt_1" },
      "requires the current cost entry",
    ],
    [
      "a correction without a reason",
      stock.free,
      { ...correction, correctsEntryId: "evt_1" },
      "requires a cost, a reason",
    ],
    [
      "a correction for an item of another",
      stock.ofStranger,
      { ...correction, reason, correctsEntryId: "evt_1" },
      "receipt history is unavailable",
    ],
    [
      "a correction for an item nobody has",
      999,
      { ...correction, reason, correctsEntryId: "evt_1" },
      "receipt history is unavailable",
    ],
  ] as readonly (readonly [string, number, unknown, string, number?])[]) {
    const title = `a change of ${name}`;
    says(bench, title, await compare.same(title, status, adjust(bench, n, body)), word);
  }
  const unnamed = "a change without a name";
  says(
    bench,
    unnamed,
    await compare.same(unnamed, 400, adjust(bench, stock.free, more(1), { attempt: "" })),
    notAccepted,
  );
  // Only the native host refuses this.
  const half = "a change for half a character";
  const torn = adjust(bench, stock.free, JSON.stringify(more(1)).replace(reason, "\\ud800"));
  const { text } = await compare.alone(half, "native", torn, "front", 400);
  compare.note(half, text.includes(notAccepted) ? null : `says ${text}`);
  compare.note("refused changes", (await count(bench)) === before ? null : "stored events");
  const kept = (await count(bench, "inventory_mutation_attempts")) - attempts;
  compare.note("refused changes", kept === 0 ? null : `kept ${kept} receipts`);
  await align(bench, "inventory");
}

/** Who may let a sale win over orders. */
export const deciders: ReadonlySet<string> = new Set([
  "owner",
  "owner by bearer",
  "owner beside cookies nobody can decode",
  "manager",
  "stranger",
  "recovery",
  "platform admin",
  "member by Google",
  "member with a linked login",
  "member without an email",
  "member Auth's copy does not have",
]);

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    for (const [what, status, body] of [
      ["more", 400, more(1)],
      ["less", 400, less(-1)],
      ["nothing that is known", 400, "{"],
      ["a sale nobody confirmed", deciders.has(name) ? 400 : 403, honored(-1, { confirmSellerCannotFulfill: false })],
      ["a sale", deciders.has(name) ? 400 : 403, honored(-1)],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? status, adjust(bench, 999, body, who));
  }
}

const eventAt = async ({ databases }: Bench, side: Side, stream: string, version: number) => {
  const { rows } = await databases.on(side, "inventory").query<{
    id: string;
  }>("SELECT event_id AS id FROM event_store_events WHERE stream_id = $1 AND stream_version = $2", [stream, version]);
  return rows[0]?.id ?? "evt_none";
};

/** What a receipt says of its own ids. That it is right shows when the other host answers from it. */
async function pairReceipts({ compare, databases }: Bench, attempt: string) {
  const key = createHash("sha256").update(`${attempt}\n`).digest("hex");
  const [typescript, native] = await Promise.all(
    sides.map(async (side) => {
      const { rows } = await databases.on(side, "inventory").query<{
        intent_hash: string;
        result_hash: string;
      }>("SELECT intent_hash, result_hash FROM inventory_mutation_attempts WHERE attempt_key = $1", [key]);
      return rows[0];
    }),
  );
  if (!typescript || !native) return compare.note(`the receipt of ${attempt}`, "is not there");
  compare.twins.pair(typescript.intent_hash, native.intent_hash);
  compare.twins.pair(typescript.result_hash, native.result_hash);
}

type Entry = Readonly<{ stream_id: string; stream_version: number }>;

/** An item with its ledger by stream and its holds by id: what happened at the same moment has no order of its own. */
const inOrder = ({ text }: Answer) => {
  const shown = JSON.parse(text) as Readonly<{
    ledger: readonly Entry[];
    holds: readonly Readonly<{ hold_id: string }>[];
  }>;
  const ledger = [...shown.ledger].sort(
    (one, other) =>
      Number(one.stream_id > other.stream_id) - Number(one.stream_id < other.stream_id) ||
      one.stream_version - other.stream_version,
  );
  const holds = [...shown.holds].sort(
    (one, other) => Number(one.hold_id > other.hold_id) - Number(one.hold_id < other.hold_id),
  );
  return readable(JSON.stringify({ ...shown, ledger, holds }));
};

export const shown = async (bench: Bench, name: string, n: number, total: number) => {
  await bench.sync();
  const { native } = await bench.compare.same(name, 200, bench.at(single(n), "owner"), { told: inOrder });
  const is = native.json<Readonly<{ total_quantity: number }>>().total_quantity;
  bench.compare.note(name, is === total ? null : `has ${is}, not ${total}`);
};

/** What a card cost is changed on the item it is now, once its details were corrected. */
export async function correctedCards(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const costs = async (n: number, at: number, attempt = next()) => {
    const [typescript, native] = await Promise.all(sides.map((side) => eventAt(bench, side, stockEvents(n), at)));
    const entries = { typescript: typescript!, native: native! };
    const body = { quantityDelta: 0, reason, reasonCode: "correction", receiptCost: actual("3") };
    return (side: Side) => adjust(bench, n, { ...body, correctsEntryId: entries[side] }, { attempt });
  };
  for (const [name, at] of [
    ["the cost of a card that is another item", 1],
    ["the cost of the card after it", 3],
  ] as const) {
    const ask = await costs(stock.slab, at);
    const before = await count(bench);
    for (const door of ["front", "back"] as const) {
      const title = `${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, ask, { door }), "details were corrected");
    }
    compare.note(name, (await count(bench)) === before ? null : "stored events");
  }
  for (const [name, n, version] of [
    ["the cost of the item it is now", stock.slabNow, 1],
    ["the cost of two, of which one is another item", stock.slabOfTwo, 3],
  ] as const) {
    const attempt = next();
    const ask = await costs(n, 1, attempt);
    const answers = await changedTo(bench, name, ask, version, { status: "receipt-cost-corrected" });
    await again(bench, name, 200, ask, answers);
    await pairReceipts(bench, attempt);
  }
}

export async function changed(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.free;
  let version = 1;
  const odd = "\u00e9\u{1f0a1}\u2028<&>'\"\\ %25 \r\n\t.";
  const day = (acquisitionOccurredAt: unknown) => more(1, { acquisitionOccurredAt });
  for (const [name, body] of [
    ["one more", more(1)],
    ["one more, found", more("1", { reasonCode: "found", note: ` ${note}\u00a0` })],
    ["more without a note", more(true, { reasonCode: null, note: " ", collisionMode: null })],
    ["more by intake", more([2], { reasonCode: "intake", note: null, confirmSellerCannotFulfill: "x" })],
    ["more, for what each cost", more(3, { receiptCost: actual(" 007.5 ") })],
    ["more, for a total", more(3, { receiptCost: { kind: "actual", currencyCode: "EUR", totalAmount: "-0.05" } })],
    [
      "more, for about a total",
      more(7, { receiptCost: { kind: "estimated", currencyCode: "USD", totalAmount: "100" } }),
    ],
    ["more, for a part of the market", more(2, { receiptCost: { kind: "market-rate-v2", marketUnitAmount: "12.35" } })],
    [
      "more, for nearly nothing",
      more(2, {
        receiptCost: {
          kind: "market-rate-v2",
          marketUnitAmount: "0.1",
          rateBps: 1,
          deductionCents: 9_007_199_254_740_991,
        },
      }),
    ],
    ["more, for nobody knows what", more(1, { receiptCost: { kind: "unknown" } })],
    ["bought on a day", day("2026-02-01T10:00:00.120-05:30")],
    ["bought at the end of a day", day("2026-02-01T24:00:00Z")],
    ["bought to the billionth", day("1900-01-01T00:00:00.123456789Z")],
    ["bought nobody knows when", day("")],
    ["bought no day", day(null)],
    ["odd words", more(1, { reason: odd, note: odd })],
    ["a number for a reason", more(1, { reason: 1e21 })],
    ["a list for a reason", more(1, { reason: [1, [null, "a"]] })],
    ["less", less(-1)],
    ["less, as a text", less(" -2 ", { reasonCode: "damaged", note })],
    ["less, to a sale", less(-1, { reasonCode: "sold-offline" })],
    ["less, to a sale that meets no order", honored(-1)],
    ["less, to a sale with its reason", honored(-2, { reasonCode: "sold-offline", note: null })],
    ["less, as a correction", less(-1, { reasonCode: "correction", collisionMode: "protect-orders" })],
  ] as const) {
    const ask = adjust(bench, n, body);
    version += 1;
    const answers = await changedTo(bench, name, ask, version, { door: version % 5 === 0 ? "back" : "front" });
    await again(bench, name, 200, ask, answers);
  }

  const first = named(9_001);
  const one = more(1, { note: "x" });
  version += 1;
  await changedTo(bench, "a change with a name", adjust(bench, n, one, { attempt: first }), version);
  for (const door of ["front", "back"] as const) {
    const another = "conflicts with its accepted intent";
    for (const [name, ask, word] of [
      ["for one more", adjust(bench, n, more(2, { note: "x" }), { attempt: first }), another],
      ["for less", adjust(bench, n, less(-1, { note: "x" }), { attempt: first }), another],
      ["without its note", adjust(bench, n, more(1), { attempt: first }), another],
      ["for another item", adjust(bench, stock.held, one, { attempt: first }), another],
      [
        "by a colleague",
        adjust(bench, n, one, { attempt: first, caller: "manager" }),
        "Inventory mutation is not authorized.",
      ],
      [
        "by a stranger",
        adjust(bench, n, one, { attempt: first, caller: "stranger" }),
        "Inventory mutation is not authorized.",
      ],
    ] as const) {
      const title = `the same attempt ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, ask, { door }), word);
    }
    const spaced = { note: " x", reason: `${reason} `, quantityDelta: "1", acquisitionOccurredAt: "" };
    const title = `the same change in other words, ${door}`;
    await changedTo(bench, title, adjust(bench, n, spaced, { attempt: first }), version, { door });
  }

  // What a lot cost is corrected by the entry that says so now.
  const unpaid = { quantityDelta: 0, reason, reasonCode: "correction", receiptCost: actual("2") };
  let corrected = 0;
  const correct = async (name: string, stream: string, at: number, body: Body, door: "front" | "back" = "front") => {
    const attempt = next();
    const [typescript, native] = await Promise.all(sides.map((side) => eventAt(bench, side, stream, at)));
    const entries = { typescript: typescript!, native: native! };
    const ask = (side: Side) => adjust(bench, n, { ...body, correctsEntryId: ` ${entries[side]} ` }, { attempt });
    const answers = await changedTo(bench, name, ask, version, { status: "receipt-cost-corrected", door });
    await again(bench, name, 200, ask, answers);
    await pairReceipts(bench, attempt);
    const title = `${name}, by the entry it replaced`;
    const replaced = await compare.same(title, 400, (side) => ({
      ...ask(side),
      headers: { ...ask(side).headers, "Inventory-Mutation-Attempt": named(9_100 + (corrected += 1)) },
    }));
    says(bench, title, replaced, "requires the current cost entry");
  };
  const [bought, costs] = [stockEvents(n), costEvents(n)];
  await correct("a cost that was unknown", bought, 2, { ...unpaid, note });
  await correct("a cost that was corrected", costs, 1, { ...unpaid, receiptCost: { kind: "unknown" } }, "back");
  await correct("a cost of several", bought, 6, {
    ...unpaid,
    note: "",
    receiptCost: { kind: "estimated", currencyCode: "USD", totalAmount: "10" },
  });
  const [ofLess, less400] = ["a correction of what was taken away", "requires the current cost entry"];
  const taken = await Promise.all(sides.map((side) => eventAt(bench, side, bought, 20)));
  const refusedIt = await compare.same(ofLess, 400, (side) =>
    adjust(bench, n, { ...unpaid, correctsEntryId: taken[sides.indexOf(side)] }, { attempt: named(9_200) }),
  );
  says(bench, ofLess, refusedIt, less400);

  const events = Number(
    (
      await bench.databases
        .on("native", "inventory")
        .query<{ last: string }>("SELECT max(global_position)::text AS last FROM event_store_events")
    ).rows[0]!.last,
  );
  const read = after(bench, single(n), { inventory: events });
  await compare.same("the item before the worker saw it", 503, read);
  await shown(bench, "the item with all of its lots", n, 10 + 31 - 8 + 1);
  await compare.same("the item once the worker saw it", 200, read);
}

export async function kept(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const orders = (...numbers: readonly number[]) => `Orders that need this stock: ${numbers.map(orderId).join(", ")}.`;
  const collided = "hold-collision-recorded";
  let version = 1;
  for (const [name, body, status, word] of [
    ["less than is free", less(-1), "adjusted", ""],
    ["more than is free", less(-5), collided, `4 are set aside for orders, so they weren't removed. ${orders(3, 2)}`],
    ["when nothing is free", less(-1, { reasonCode: "lost", note }), collided, "1 are set aside for orders"],
    ["to a sale, and the newest gives way", honored(-1), collided, "1 orders can't be filled now."],
    ["to a sale of two", honored(-2, { note }), collided, "1 orders can't be filled now."],
    ["to a sale of what is left of an order", honored(-3), collided, "1 orders can't be filled now."],
    [
      "when only the seller's own is kept",
      less(-1),
      collided,
      "1 are set aside for orders, so they weren't removed.\"",
    ],
  ] as const) {
    const title = `less ${name}`;
    const ask = adjust(bench, stock.promised, body, { caller: "manager" });
    version += 1;
    const answers = await changedTo(bench, title, ask, version, { status, door: version % 4 === 0 ? "back" : "front" });
    says(bench, title, answers, word);
    await again(bench, title, 200, ask, answers);
  }
  // Earlier releases stored changes and holds that say no reason.
  await changedTo(bench, "more of an item that says no reason", adjust(bench, stock.unsaid, more(1)), 4);
  await changedTo(bench, "less of an item that says no reason", adjust(bench, stock.unsaid, less(-1)), 5);
  const own = "less of what the seller set aside";
  says(
    bench,
    own,
    await compare.same(own, 400, adjust(bench, stock.promised, honored(-1))),
    "Honor offline cannot displace",
  );
  await shown(bench, "the item whose orders gave way", stock.promised, 2);

  const all = await changedTo(bench, "all of it to a sale", adjust(bench, stock.kept, honored(-3)), 2, {
    status: collided,
  });
  says(bench, "all of it to a sale", all, '"releasedHoldQuantity":3');
  const none = "less of an item that is sold out";
  says(bench, none, await compare.same(none, 400, adjust(bench, stock.kept, less(-1))), "cannot fall below zero");
  await changedTo(bench, "more of an item that is sold out", adjust(bench, stock.kept, more(2)), 3);
  await shown(bench, "the item that is in stock again", stock.kept, 2);
}

/** Requests of Marketplace's that rest on the stock are settled before it changes. */
export async function decided(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.decided;
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, n, request)));
  const outcome = async (request: string, expected: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === expected ? null : `is ${rows[0]?.status}`);
    }
  };
  let version = 1;
  for (const [request, body, door] of [
    ["a request before more", more(1), "front"],
    ["a request before less", less(-1), "front"],
    ["a request before the host behind", less(-1), "back"],
  ] as const) {
    for (const open of await both(request)) await open();
    version += 1;
    await changedTo(bench, `a change after ${request}`, adjust(bench, n, body), version, { door });
    await outcome(request, "ABORTED");
  }
  const lost = "a request nobody can say the end of";
  const opening = await both(lost);
  const attempt = next();
  for (const body of [more(1), less(-1)]) {
    const title = `${body.quantityDelta} after ${lost}`;
    await compare.same(title, 409, adjust(bench, n, body, { attempt }));
  }
  for (const open of opening) await open();
  version += 1;
  await changedTo(bench, `a change once ${lost} was found`, adjust(bench, n, more(1), { attempt }), version);
  await outcome(lost, "ABORTED");

  const committed = "a request that was granted";
  for (const open of await both(committed)) await open();
  for (const side of sides)
    await databases
      .on(side, "marketplace")
      .query("UPDATE event_request_terminals SET status = 'COMMITTED' WHERE request_id = $1", [committed]);
  version += 1;
  await changedTo(bench, `a change after ${committed}`, adjust(bench, n, less(-1)), version);
  await outcome(committed, "COMMITTED");
  await align(bench, "inventory");
}

/** A certified card is in stock on one item. */
export async function certified(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const inUse = "PSA certification number # 0077 is already in your inventory.";
  const twice = "a card that another item has in stock";
  says(bench, twice, await compare.same(twice, 400, adjust(bench, stock.soldOut, more(1))), inUse);
  await changedTo(bench, "the other item is sold", adjust(bench, stock.another, less(-1)), 2);
  await changedTo(bench, "the card comes back", adjust(bench, stock.soldOut, more(1)), 3);
  const back = "the card on the other item again";
  says(
    bench,
    back,
    await compare.same(back, 400, adjust(bench, stock.another, more(1))),
    "is already in your inventory.",
  );
  await changedTo(bench, "more of what is in stock", adjust(bench, stock.soldOut, more(1)), 4);
  await changedTo(bench, "the card is sold", adjust(bench, stock.soldOut, less(-2)), 5);
  await changedTo(bench, "the card on the other item", adjust(bench, stock.another, more(1)), 3);
  await changedTo(bench, "a number that names no card", adjust(bench, stock.uncertified, more(1)), 3);

  // Another item's events decide, and here one of them is gone.
  const move = async (from: number, to: number) => {
    for (const side of sides)
      await databases
        .on(side, "inventory")
        .query("UPDATE event_store_events SET stream_version = $1 WHERE stream_id = $2 AND stream_version = $3", [
          to,
          stockEvents(stock.gap),
          from,
        ]);
  };
  await changedTo(bench, "a card two items had", adjust(bench, stock.gap, more(1)), 4);
  await move(4, 5);
  const unread = "a card on an item nobody can read";
  says(bench, unread, await compare.same(unread, 400, adjust(bench, stock.besideGap, more(1))), "Contact support.");
  await move(5, 4);
  const still = "a card on an item that can be read again";
  says(
    bench,
    still,
    await compare.same(still, 400, adjust(bench, stock.besideGap, more(1))),
    "already in your inventory",
  );
  await align(bench, "inventory");
}

export async function damaged(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const everywhere = async (sql: string) => {
    for (const side of sides) await databases.on(side, "inventory").query(sql);
  };
  const attempt = next();
  const ask = adjust(bench, stock.receipted, more(1), { attempt });
  const first = await changedTo(bench, "a change with a receipt", ask, 2);
  const key = `attempt_key = encode(sha256(convert_to('${attempt}' || chr(10), 'UTF8')), 'hex')`;
  await everywhere(`CREATE TABLE receipt_as_it_was AS SELECT * FROM inventory_mutation_attempts WHERE ${key}`);
  for (const [name, set, word] of [
    [
      "that was never finished",
      "status = 'accepted', result = NULL, result_hash = NULL, completed_at = NULL",
      "reconciliation",
    ],
    ["with another result", "result = result || '{\"version\": 9}'", "reconciliation"],
    ["of another intent", "intent_hash = repeat('a', 64)", "accepted intent"],
    ["of another item", `target_id = '${item(stock.free)}'`, "accepted intent"],
    ["asked for by another", `requesting_account_id = '${accounts.stranger}'`, "not authorized"],
  ] as const) {
    await everywhere(`UPDATE inventory_mutation_attempts SET ${set} WHERE ${key}`);
    for (const door of ["front", "back"] as const) {
      const title = `a receipt ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, ask, { door }), word);
    }
    await everywhere(
      `DELETE FROM inventory_mutation_attempts WHERE ${key}; INSERT INTO inventory_mutation_attempts SELECT * FROM receipt_as_it_was`,
    );
  }
  await everywhere("DROP TABLE receipt_as_it_was");
  await again(bench, "a receipt as it was", 200, ask, first);
}

export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.held;
  let version = 1;
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stockEvents(n)]);
  const conflict = (name: string, { text }: Answer) =>
    compare.note(name, text.includes('"code":"conflict"') ? null : `says ${text}`);
  const lock = (scope: string) => (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [scope]);
  const receipts = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  for (const [name, hold] of [
    ["an item that is held", row],
    ["an item somebody settles", lock(`owner_stream:${stockEvents(n)}`)],
    ["a receipt that is held", receipts],
  ] as const)
    for (const body of [more(1), less(-1)]) {
      const ask = adjust(bench, n, body);
      const title = `${name}, for ${body.quantityDelta}`;
      // Which of its two clocks is first decides what the TypeScript API tells.
      const late = async () =>
        conflict(`${title}, for long`, await bench.compare.alone(title, "native", ask, "front", 409));
      await blocking(bench, hold, late, "inventory");
      version += 1;
      await blocking(
        bench,
        hold,
        async (release) => {
          const asked = changedTo(bench, `${title}, for a moment`, ask, version);
          await waiting(bench, "inventory");
          await release();
          await asked;
        },
        "inventory",
      );
    }

  // Somebody else is first. Less is taken from what there is then, and more is asked for again.
  const another = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStreamsInTransaction(client, [
      {
        streamId: stockEvents(n),
        expectedVersion: version,
        context: contextOf(accounts.owner),
        events: [{ eventType: adjusted, payload: { itemId: item(n), quantityDelta: 1, reason: "Counted" } as never }],
      },
    ]);
  for (const [name, body, isRepeated] of [
    ["less", less(-1), true],
    ["more", more(1), false],
  ] as const) {
    const ask = adjust(bench, n, body);
    const title = `${name} of an item somebody else changes first`;
    await blocking(
      bench,
      another,
      async (release) => {
        const asked = isRepeated ? changedTo(bench, title, ask, version + 2) : compare.same(title, 409, ask);
        await waiting(bench, "inventory");
        await release();
        await asked;
      },
      "inventory",
    );
    await align(bench, "inventory");
    version += 1;
    if (!isRepeated) await changedTo(bench, `${title}, again`, ask, version + 1);
    version += 1;
  }
}

/** The host dies before or while a change is committed, and the change is asked for again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const versions: Record<number, number> = { [stock.cut]: 1, [stock.cutPromised]: 1 };
  const collided = "hold-collision-recorded";
  for (const [word, n, body, write, isStored, status] of [
    ["at its event", stock.cut, more(1), inserted(adjusted), false, "adjusted"],
    ["at its receipt", stock.cut, less(-1), finished, false, "adjusted"],
    ["at its commit", stock.cut, more(1), committing(adjusted), true, "adjusted"],
    ["at the commit of less", stock.cut, less(-1), committing(adjusted), true, "adjusted"],
    ["between its parts", stock.cutPromised, honored(-1), inserted(released), false, collided],
    ["at its last part", stock.cutPromised, honored(-2), inserted(recorded), false, collided],
    ["at the commit of all parts", stock.cutPromised, honored(-1), committing(recorded), true, collided],
  ] as const) {
    const ask = adjust(bench, n, body);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    const elsewhere = `a change that is cut off ${word}, on the other side`;
    await compare.alone(elsewhere, "typescript", ask, "front", isStored ? 200 : 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
        (told) => `answered ${told.status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died ${word}`, await answer);
    });
    await until("the end of the write", async () => {
      const { rows } = await native.query<{ busy: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
      );
      return rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    await align(bench, "inventory");
    await bench.restart();
    versions[n]! += 1;
    const title = `a change that was cut off ${word}`;
    const answers = await changedTo(bench, `${title}, asked for again`, ask, versions[n]!, { status });
    await again(bench, title, 200, ask, answers);
  }
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const totalOf = async (n: number) => {
    const { rows } = await databases.on("native", "inventory").query<{ total: string; least: string }>(
      `SELECT max(total) FILTER (WHERE is_last)::text AS total, min(total)::text AS least FROM (
          SELECT sum(COALESCE((payload ->> 'totalQuantity')::int, (payload ->> 'quantityDelta')::int, 0))
              OVER (ORDER BY stream_version) AS total,
            stream_version = max(stream_version) OVER () AS is_last
          FROM event_store_events WHERE stream_id = $1) AS counted`,
      [stockEvents(n)],
    );
    compare.note(`the stock of ${n}`, Number(rows[0]!.least) >= 0 ? null : `was ${rows[0]!.least}`);
    return Number(rows[0]!.total);
  };
  const all = async (name: string, asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, [200, 400, 409], asks);
    return answers.filter(({ status }) => status === 200);
  };
  const many = (ask: () => Ask, times = crowd) => Array.from({ length: times }, ask);
  const n = stock.crowded;
  for (const body of [more(1), less(-1)]) {
    const before = [await count(bench), await totalOf(n)] as const;
    const one = adjust(bench, n, body);
    const told = await all(
      "one change many times",
      many(() => one),
    );
    must("one change many times: events", (await count(bench)) - before[0], 1);
    must("one change many times: stock", (await totalOf(n)) - before[1], Number(body.quantityDelta));
    must("one change many times: answers", new Set(told.map(({ text }) => text)).size, 1);
  }
  const sold = await all(
    "many buyers of few",
    many(() => adjust(bench, n, less(-1))),
  );
  must("many buyers of few: stock", await totalOf(n), 8 - sold.length);
  compare.note("many buyers of few", sold.length > 0 ? null : "nobody was first");
  const left = await totalOf(n);
  const mixed = await all("more and less at once", [
    ...many(() => adjust(bench, n, more(1)), crowd / 2),
    ...many(() => adjust(bench, n, less(-1)), crowd / 2),
  ]);
  const by = await Promise.all(
    mixed.map(async ({ text }) => {
      const { version } = JSON.parse(text) as Told;
      const { rows } = await databases.on("native", "inventory").query<{
        delta: number;
      }>("SELECT (payload ->> 'quantityDelta')::int AS delta FROM event_store_events WHERE stream_id = $1 AND stream_version = $2", [stockEvents(n), version]);
      return rows[0]!.delta;
    }),
  );
  must("more and less at once: stock", await totalOf(n), left + by.reduce((sum, delta) => sum + delta, 0));

  // What orders have is let go once, however many sales there are.
  const promised = stock.crowdedPromised;
  const away = await all(
    "many sales of what orders have",
    many(() => adjust(bench, promised, honored(-1))),
  );
  must("many sales of what orders have: stock", await totalOf(promised), 5 - away.length);
  compare.note("many sales of what orders have", away.length > 0 ? null : "nobody was first");
  const twice = await count(
    bench,
    `(SELECT stream_id FROM event_store_events WHERE event_type IN ('${released}', 'inventory.reservation.released')
        GROUP BY stream_id HAVING count(*) > 1) AS twice`,
  );
  must("orders that were let go twice", twice, 0);

  for (let round = 0; round < 3; round += 1) {
    const [one, other] = [stock.oneOfTwo, stock.otherOfTwo];
    await all("one card on two items", [
      ...many(() => adjust(bench, one, more(1)), crowd / 2),
      ...many(() => adjust(bench, other, more(1)), crowd / 2),
    ]);
    const totals = [await totalOf(one), await totalOf(other)];
    must("one card on two items: items that have it", totals.filter((total) => total > 0).length, 1);
    for (const [at, total] of totals.entries())
      if (total > 0)
        await compare.alone("the card is sold", "native", adjust(bench, [one, other][at]!, less(-total)), "front", 200);
  }
  const gaps = await count(
    bench,
    `(SELECT stream_id FROM event_store_events WHERE stream_id LIKE 'inventory.%' GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s
              WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must("gaps in a stream", gaps, 0);
}

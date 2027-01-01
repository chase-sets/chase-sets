import { createHash } from "node:crypto";
import type { EventRecordToStore, EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { trap } from "./collections-failures";
import { readable, type Ask, type AskOf, type Door } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { again, shown } from "./inventory-adjustments";
import { count, finished, says } from "./inventory-locations";
import { everywhere } from "./inventory-new-items";
import { stockEvents } from "./inventory-receipts";
import { cutOff } from "./inventory-returns";
import { contextOf, decide, event, holdId, stock, stockUp } from "./inventory-stock";
import { item } from "./inventory-words";
import { slowly } from "./slow-commits";

const reservations = "/checkout-reservations";
const claimed = "inventory.item.stock-authority-claimed";
const placed = "inventory.hold.placed";
const prolonged = "inventory.hold.extended";
const released = "inventory.hold.released";
const expired = "inventory.hold.expired";

/** How a buyer's cart names its lines. None of it may be logged. */
export const unlogged = ["Maren's \u2702 line", "beside Tidewell"] as const;
const [lineKey, beside] = unlogged;

const named = (n: number) => `5c1d7e92-3b6a-4d8f-9e14-${String(n).padStart(12, "0")}`;
let last = 0;
const next = () => named((last += 1));

type Body = Readonly<Record<string, unknown>>;
type Line = Readonly<{ lineKey: string; sellerAccountId: string; inventoryItemId: string; quantity: number }>;
type Wish = Line & Readonly<{ checkoutSessionId: string }>;
type Buyer = "stranger" | "checkout guest" | "owner";
type Sent = Readonly<{ attempt?: string; caller?: CallerName }>;

const accountOf: Readonly<Record<Buyer, string>> = {
  stranger: accounts.stranger,
  "checkout guest": id("acc", 90),
  owner: accounts.owner,
};
const wants = (n: number, quantity: number, rest: Partial<Line> = {}): Line => ({
  lineKey,
  sellerAccountId: accounts.owner,
  inventoryItemId: item(n),
  quantity,
  ...rest,
});

const at = "2026-12-20T10:00:00.000Z";
const later = "2099-01-01T00:00:00.000Z";
const lapsedAt = "2026-12-20T10:15:00.000Z";
/** Before more time would end, and after a phase has. */
const soon = () => new Date(Date.now() + 4 * 60_000).toISOString();

/** Adds to a stream on both sides. */
async function store(
  { databases }: Bench,
  database: PlatformApiContextName,
  streamId: string,
  version: number,
  context: EventStoreContext,
  events: readonly EventRecordToStore[],
) {
  for (const side of sides)
    await createPostgresEventStore({ pool: databases.on(side, database) }).appendToStream({
      streamId,
      expectedVersion: version || "no_stream",
      context,
      events,
    });
}

const versions = new Map<string, number>();
const preview = (lines: readonly Line[]) => ({ sellerGroups: [{ lines }] });
const recorded = (lines: readonly Line[]) =>
  event("checkout.session.fulfillment-preview-recorded", {
    fulfillmentPreviewRevision: "again",
    fulfillmentPreviewSnapshot: preview(lines),
    recordedAt: at,
  });
const cancelled = event("checkout.session.cancelled", { cancelledAt: at, releasedReservationIds: [] });
const ordered = event("checkout.session.orders-created", { orderIds: ["ord_1"], recordedAt: at });

/** What a checkout says next, as Checkout stores it. */
async function goesOn(
  bench: Bench,
  session: string,
  events: readonly EventRecordToStore[],
  { caller = "stranger", tenant = "tnt_identity" }: Readonly<{ caller?: Buyer; tenant?: string }> = {},
) {
  const version = versions.get(session) ?? 0;
  versions.set(session, version + events.length);
  const context = { ...contextOf(accountOf[caller]), tenantId: tenant } as unknown as EventStoreContext;
  await store(bench, "checkout", `checkout.session-${session}`, version, context, events);
}

/** A checkout whose buyer was shown these lines. */
async function opened(
  bench: Bench,
  lines: readonly Line[],
  { caller = "stranger", tenant }: Readonly<{ caller?: Buyer; tenant?: string }> = {},
  ...then: readonly EventRecordToStore[]
) {
  const sessionId: string = id("chk", 700 + versions.size);
  const started = event("checkout.session.started", {
    sessionId,
    buyerAccountId: accountOf[caller],
    sourceType: "buy-now",
    optimizationGoal: "lowest-total",
    fulfillmentPreviewRevision: "first",
    fulfillmentPreviewSnapshot: preview(lines),
    cartReadinessSnapshot: null,
    splitGroupHandoff: null,
    shippingOption: "standard",
    lines: [],
    createdAt: at,
  });
  await goesOn(bench, sessionId, [started, ...then], { caller, tenant });
  return sessionId;
}
/** What a new checkout of one line asks for. */
const wished = async (
  bench: Bench,
  line: Line,
  caller: Buyer = "stranger",
  ...then: readonly EventRecordToStore[]
): Promise<Wish> => ({ checkoutSessionId: await opened(bench, [line], { caller }, ...then), ...line });

const hashed = (text: string) => createHash("sha256").update(text).digest("hex");
/** The id a line's hold has. */
const heldAs = ({ checkoutSessionId, lineKey, inventoryItemId }: Wish, reservationAttempt = 1) => {
  const of = { schema: "inventory.checkout-reservation.v1", checkoutSessionId, lineKey, inventoryItemId };
  const text = JSON.stringify(reservationAttempt > 1 ? { ...of, reservationAttempt } : of);
  return `hld_checkout_${hashed(text).slice(0, 32)}`;
};
const holdStream = (hold: string) => `inventory.hold-${hold}`;
const over = (hold: string, expiredAt = "2026-12-20T10:20:00.000Z") => event(expired, { holdId: hold, expiredAt });

/** A hold that was made earlier, until then. */
async function heldSince(
  bench: Bench,
  wish: Wish,
  expiresAt: string,
  { nth = 1, then = [] }: Readonly<{ nth?: number; then?: readonly EventRecordToStore[] }> = {},
) {
  const hold = heldAs(wish, nth);
  const { checkoutSessionId, lineKey, inventoryItemId, sellerAccountId, quantity } = wish;
  const made = event(placed, {
    holdId: hold,
    accountId: sellerAccountId,
    itemId: inventoryItemId,
    quantity,
    reason: "Checkout reservation",
    notes: null,
    purpose: "checkout",
    sourceRef: { checkoutSessionId, lineKey },
    expiresAt,
  });
  await store(bench, "inventory", holdStream(hold), 0, contextOf(sellerAccountId), [made, ...then]);
  return hold;
}

const withName = (attempt: string) => ({ "Inventory-Mutation-Attempt": attempt });
const reserve = (bench: Bench, body: unknown, { attempt = next(), caller = "stranger" }: Sent = {}) =>
  bench.at(reservations, caller, { method: "POST", body, headers: withName(attempt) });
const extend = (bench: Bench, hold: string, body: unknown, caller: CallerName = "stranger") =>
  bench.at(`${reservations}/${hold}/extend`, caller, { method: "POST", body });
const letGo = (bench: Bench, hold: string, body: unknown, { attempt = next(), caller = "stranger" }: Sent = {}) =>
  bench.at(`${reservations}/${hold}/release`, caller, { method: "POST", body, headers: withName(attempt) });
const of = ({ checkoutSessionId }: Wish): Body => ({ checkoutSessionId });

const notAccepted = "inventory_mutation_refused";
const notKept = "Checkout reservation is unavailable.";
const failed = `"code":"validation_failed"`;
const unavailable = `"code":"checkout_reservation_unavailable"`;
const noMoreTime = "Checkout reservation extension is unavailable.";
const notReleased = "Checkout reservation release is unavailable.";
const unknown = `{"error":{"code":"checkout_reservation_not_found"}}`;

async function told(bench: Bench, name: string, status: number, ask: AskOf, word: string, door: Door = "front") {
  const answers = await bench.compare.same(name, status, ask, { door });
  says(bench, name, answers, word);
  return answers;
}
/** Keeps the same on both sides, and looks at what is told of it. */
async function keep(
  bench: Bench,
  name: string,
  ask: Ask,
  { door = "front", as }: Readonly<{ door?: Door; as?: string }> = {},
) {
  const answers = await told(bench, name, 201, ask, `"status":"active"`, door);
  if (as) says(bench, name, answers, `"holdId":"${as}"`);
  return answers;
}
const must = ({ compare }: Bench, name: string, found: number, expected: number) =>
  compare.note(name, found === expected ? null : `${found}, not ${expected}`);
const eventsOf = (bench: Bench, hold: string, kind = "%") =>
  count(bench, `event_store_events WHERE stream_id = '${holdStream(hold)}' AND event_type LIKE '${kind}'`);

/** `inventoryMutationFingerprint` */
function fingerprint(value: unknown) {
  const canonical = (entry: unknown): string => {
    if (Array.isArray(entry)) return `[${entry.map(canonical).join(",")}]`;
    if (entry === null || typeof entry !== "object") return JSON.stringify(entry);
    const fields = Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${fields.map(([name, field]) => `${JSON.stringify(name)}:${canonical(field)}`).join(",")}}`;
  };
  return hashed(`inventory-intent/v1\n${canonical(value)}`);
}

type Receipt = Readonly<{
  key: string;
  target: string;
  intent: string;
  hash: string;
  result: Body;
  hold: Body | null;
}>;

/** The receipts of a side, each with hashes of what it is of. */
async function receiptsOf({ compare, databases }: Bench, side: Side) {
  const db = databases.on(side, "inventory");
  const { rows } = await db.query<Receipt>(
    `SELECT attempt_key AS key, target_id AS target, intent_hash AS intent, result_hash AS hash, result,
        (SELECT payload FROM event_store_events
          WHERE stream_id = 'inventory.hold-' || target_id AND event_type = '${placed}') AS hold
      FROM inventory_mutation_attempts
      WHERE target_id LIKE 'hld_checkout_%' OR target_id LIKE 'chk_%' ORDER BY attempt_key`,
  );
  for (const [index, { key, target, hash, result }] of rows.entries()) {
    const name = `the receipt ${key.slice(0, 8)} of ${side}`;
    compare.note(name, fingerprint(result) === hash ? null : "has a hash of something else");
    if (!result.storedEvents) continue;
    // The TypeScript API keeps the events of a hold that ended in its receipt, wherever it was asked.
    const short = { holdId: target, version: result.version };
    rows[index] = { ...rows[index]!, result: short, hash: fingerprint(short) };
    const sql = "UPDATE inventory_mutation_attempts SET result = $2, result_hash = $3 WHERE attempt_key = $1";
    await db.query(sql, [key, JSON.stringify(short), fingerprint(short)]);
  }
  return rows;
}

/** What is hashed names times, which each side has its own of. So one side's hash is the other's twin. */
async function alike(bench: Bench) {
  const { compare } = bench;
  const [typescript, native] = [await receiptsOf(bench, "typescript"), await receiptsOf(bench, "native")];
  must(bench, "receipts of checkouts", native.length, typescript.length);
  for (const [index, left] of typescript.entries()) {
    const right = native[index];
    const name = `the receipt ${left.key.slice(0, 8)}`;
    if (right?.key !== left.key) return compare.note(name, "is on one side only");
    compare.twins.pair(left.hash, right.hash);
    if (left.intent === right.intent) continue;
    for (const { intent, hold } of [left, right]) {
      const expiresAt = String(hold?.expiresAt).replace(/(\.\d*?)0*Z$/u, (_, part: string) =>
        part === "." ? "Z" : `${part}Z`,
      );
      compare.note(name, fingerprint({ ...hold, expiresAt }) === intent ? null : "is of another intent");
    }
    compare.twins.pair(left.intent, right.intent);
  }
}

export async function refused(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.wanted;
  const line = wants(n, 2);
  const open = await wished(bench, line);
  const theirs = (rest: Body): Body => ({ ...open, ...rest });
  const bothSell = [wants(n, 1), wants(n, 1, { sellerAccountId: accounts.stranger })];
  const sold = await opened(bench, bothSell);
  const elsewhere = await opened(bench, [line], { tenant: "tnt_other" });
  const empty = await opened(bench, []);
  const hold = await heldSince(bench, open, later);
  const gone = await wished(bench, line, "stranger", cancelled);
  const holdGone = await heldSince(bench, gone, later);
  await bench.sync();
  const before = [await count(bench), await count(bench, "inventory_mutation_attempts")];

  const odd = { toString: 1, valueOf: 1 };
  const nowhere = `{"error":{"code":"checkout_reservation_unavailable"}}`;
  for (const [name, status, body, word] of [
    ["in a body that is no JSON", 400, "{", notAccepted],
    ["in a list", 400, [], notAccepted],
    ["with a field nobody knows", 400, theirs({ accountId: accounts.owner }), notAccepted],
    ["of no checkout", 400, {}, "checkoutSessionId must start with chk_."],
    ["of a checkout that is a number", 400, theirs({ checkoutSessionId: 1 }), "checkoutSessionId must start"],
    ["of no item", 400, theirs({ inventoryItemId: null }), "inventoryItemId must start with inv_."],
    ["of no seller", 400, theirs({ sellerAccountId: "ACC_1" }), "sellerAccountId must start with acc_."],
    ["of a line that has no text", 500, theirs({ lineKey: odd }), "internal_error"],
    ["of a number that is none", 500, theirs({ quantity: odd }), "internal_error"],
    ["of a checkout nobody has", 404, theirs({ checkoutSessionId: "chk_nobody" }), nowhere],
    ["of a checkout that shows nothing", 404, theirs({ checkoutSessionId: empty }), nowhere],
    ["of a checkout of another tenant", 404, theirs({ checkoutSessionId: elsewhere }), nowhere],
    ["that two sell", 404, theirs({ checkoutSessionId: sold, quantity: 1 }), nowhere],
    ["of another line", 404, theirs({ lineKey: beside }), nowhere],
    ["of no line", 404, theirs({ lineKey: null }), nowhere],
    ["of another item", 404, theirs({ inventoryItemId: item(stock.wantedLast) }), nowhere],
    ["of another seller", 404, theirs({ sellerAccountId: accounts.stranger }), nowhere],
    ["of more than is wanted", 404, theirs({ quantity: 3 }), nowhere],
    ["of many", 404, theirs({ quantity: "many" }), nowhere],
    ["of half a card", 409, await wished(bench, wants(n, 1.5)), failed],
    ["of nothing", 409, await wished(bench, wants(n, 0)), failed],
    ["of a checkout that was cancelled", 409, await wished(bench, line, "stranger", cancelled), failed],
    ["of a checkout that has its orders", 409, await wished(bench, line, "stranger", ordered), failed],
    ["of more than is free", 409, await wished(bench, wants(stock.wantedLast, 2)), unavailable],
    ["of an item with a hold nobody can read", 409, await wished(bench, wants(stock.oddByHand, 1)), failed],
    ["of an item nobody has", 409, await wished(bench, wants(999, 1)), failed],
    ["of an item of somebody else", 409, await wished(bench, wants(stock.ofStranger, 1)), failed],
    ["by a name nobody can count to", 409, theirs({ reservationAttempt: 1e300 }), failed],
  ] as const)
    await told(bench, `stock for a checkout ${name}`, status, reserve(bench, body), word);
  await told(bench, "stock without a name", 400, reserve(bench, open, { attempt: "" }), notAccepted);
  await told(bench, "stock for another's checkout", 404, reserve(bench, open, { caller: "owner" }), nowhere);
  await told(
    bench,
    "stock for a checkout that says what nobody knows",
    500,
    reserve(bench, await wished(bench, line, "stranger", event("checkout.session.other", {}))),
    "internal_error",
  );

  const ended = `{"error":{"code":"checkout_reservation_extension_unavailable"}}`;
  for (const [name, status, ask, word] of [
    ["of a hold nobody has", 404, extend(bench, "hld_nobody", of(open)), unknown],
    ["of no checkout", 404, extend(bench, hold, {}), unknown],
    ["of a checkout that is a space", 404, extend(bench, hold, { checkoutSessionId: " " }), unknown],
    ["in a body that is no JSON", 404, extend(bench, hold, "{"), unknown],
    ["in null", 404, extend(bench, hold, "null"), unknown],
    ["of another checkout", 404, extend(bench, hold, of(gone)), unknown],
    ["by another", 404, extend(bench, hold, of(open), "owner"), unknown],
    ["of a seller's own hold", 404, extend(bench, holdId(71), of(open)), unknown],
    ["that ends earlier", 409, extend(bench, hold, of(open)), noMoreTime],
    ["of a checkout that was cancelled", 409, extend(bench, holdGone, of(gone)), ended],
  ] as const)
    await told(bench, `more time ${name}`, status, ask, word);
  for (const [name, status, ask, word] of [
    ["of a hold nobody has", 404, letGo(bench, "hld_nobody", of(open)), unknown],
    ["of no checkout", 404, letGo(bench, hold, {}), unknown],
    ["of another checkout", 404, letGo(bench, hold, of(gone)), unknown],
    ["by another", 404, letGo(bench, hold, of(open), { caller: "owner" }), unknown],
    ["of a seller's own hold", 404, letGo(bench, holdId(71), of(open)), unknown],
    ["without a name", 400, letGo(bench, hold, of(open), { attempt: "" }), notAccepted],
    ["with a field nobody knows", 400, letGo(bench, hold, { ...of(open), quantity: 1 }), notAccepted],
    ["in a list", 400, letGo(bench, hold, []), notAccepted],
    ["in a body that is no JSON", 400, letGo(bench, hold, "{"), notAccepted],
  ] as const)
    await told(bench, `the release ${name}`, status, ask, word);
  const after = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  compare.note("refused checkouts", String(after) === String(before) ? null : `stored ${after}, not ${before}`);
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, ["orders.manage", "guest-checkout.manage"]);
    for (const [what, status, ask] of [
      ["stock for a checkout", 400, reserve(bench, {}, who)],
      ["more time", 404, extend(bench, "hld_nobody", {}, who.caller)],
      ["a release of a checkout's", 404, letGo(bench, "hld_nobody", {}, who)],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? status, ask);
  }
}

export async function kept(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.wanted;
  const another = wants(stock.wantedLonger, 1, { lineKey: beside });
  for (const [caller, door] of [
    ["stranger", "front"],
    ["checkout guest", "back"],
  ] as const) {
    const line = wants(n, 2);
    const wish = { checkoutSessionId: await opened(bench, [line, another], { caller }), ...line };
    const [title, attempt] = [`stock for the checkout of the ${caller}`, next()];
    const mine = { attempt, caller };
    const made = await keep(bench, title, reserve(bench, wish, mine), { door, as: heldAs(wish) });
    await again(bench, title, 201, reserve(bench, wish, mine), made);
    const spaced = { ...wish, lineKey: ` ${lineKey}\u00a0`, quantity: " 2 ", reservationAttempt: null };
    await again(bench, `${title}, in other words`, 201, reserve(bench, spaced, mine), made);
    // Until the list shows the hold its name is taken.
    await told(bench, `${title}, asked for anew at once`, 409, reserve(bench, wish, { caller }), failed, door);
    const other = { ...wish, ...another };
    await told(bench, `${title}, by the same name for another line`, 409, reserve(bench, other, mine), notKept, door);

    const result = `/mutation-attempts/${attempt}`;
    await told(bench, `${title}: what became of it`, 200, bench.at(result, caller), heldAs(wish));
    await compare.same(`${title}: what became of it, for the seller`, 404, bench.at(result, "owner"));
    await bench.sync();
    for (const door of ["front", "back"] as const) {
      const anew = reserve(bench, wish, { caller });
      const seen = await keep(bench, `${title}, asked for anew at the ${door}`, anew, { door, as: heldAs(wish) });
      await again(bench, `${title}, asked for anew at the ${door}`, 201, anew, seen);
    }
    await keep(bench, `another line for the ${caller}`, reserve(bench, other, { caller }), { as: heldAs(other) });
  }

  // An item is kept once for all its copies, under the key of its first line.
  const split = [wants(n, 1), wants(n, 2, { lineKey: beside })] as const;
  const session = { checkoutSessionId: await opened(bench, split) };
  for (const line of split)
    await compare.same(`a line of ${line.quantity} of a split item`, 404, reserve(bench, { ...session, ...line }));
  await keep(bench, "all lines of a split item", reserve(bench, { ...session, ...wants(n, 3) }));

  // The buyer takes fewer once stock was kept for them.
  const wish = await wished(bench, wants(n, 2));
  await keep(bench, "stock before the checkout changes", reserve(bench, wish));
  await bench.sync();
  await goesOn(bench, wish.checkoutSessionId, [recorded([wants(n, 1)])]);
  const fewer = { ...wish, quantity: 1 };
  await told(bench, "fewer while more is kept", 409, reserve(bench, fewer), failed);
  await told(
    bench,
    "what was kept before the change",
    200,
    letGo(bench, heldAs(wish), of(wish)),
    `"status":"released"`,
  );
  await bench.sync();
  await keep(bench, "fewer once more was let go", reserve(bench, fewer), { as: heldAs(wish, 2) });

  // Several lines in one request. The native host hands it on, and either goes on with what the other kept.
  const several = [wants(n, 1), wants(n, 1, { lineKey: beside, inventoryItemId: item(stock.wantedBefore) })] as const;
  const shared = { checkoutSessionId: await opened(bench, several) };
  const [ours, handedOn] = [next(), next()];
  const first = { ...shared, ...several[0] };
  await keep(bench, "the first of several", reserve(bench, first, { attempt: ours }), { as: heldAs(first) });
  const batch = bench.at(`${reservations}/batch`, "stranger", {
    method: "POST",
    body: {
      ...shared,
      lines: several.map((line, index) => ({ ...line, mutationAttemptId: index ? handedOn : ours })),
    },
  });
  const second = { ...shared, ...several[1] };
  const all = await compare.same("several at a time", 200, batch, { relayed: true });
  for (const line of [first, second]) says(bench, "several at a time", all, heldAs(line));
  const before = await count(bench);
  for (const door of ["back", "front"] as const)
    await compare.same(`several again at the ${door}`, 200, batch, { door, relayed: true });
  must(bench, "several again, what is stored", await count(bench), before);
  await keep(bench, "the second of several", reserve(bench, second, { attempt: handedOn }), { as: heldAs(second) });
  await bench.sync();
  const released = `"status":"released"`;
  await told(bench, "the second of several, let go", 200, letGo(bench, heldAs(second), of(second)), released);

  // Which of its holds for the line it is may be said.
  const nth = await wished(bench, wants(n, 1));
  await keep(bench, "the third hold", reserve(bench, { ...nth, reservationAttempt: "3.9" }), { as: heldAs(nth, 3) });
  await keep(bench, "none that counts", reserve(bench, { ...nth, reservationAttempt: "x" }), { as: heldAs(nth) });
  const worn = await wished(bench, wants(n, 1));
  for (let nth = 1; nth <= 25; nth += 1)
    await heldSince(bench, worn, lapsedAt, { nth, then: [over(heldAs(worn, nth))] });
  await bench.sync();
  await told(bench, "a line that had 25 holds", 409, reserve(bench, worn), failed);
  const next26 = reserve(bench, { ...worn, reservationAttempt: 2 });
  await keep(bench, "a line that had 25 holds, from its second", next26, { as: heldAs(worn, 26) });
  await shown(bench, "the item that checkouts want", n, 30);
  await alike(bench);
  await align(bench, "inventory");
}

export async function extended(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.wantedLonger;
  for (const caller of ["stranger", "checkout guest"] as const) {
    const wish = await wished(bench, wants(n, 1), caller);
    const hold = await heldSince(bench, wish, soon());
    await bench.sync();
    const ask = extend(bench, hold, of(wish), caller);
    const title = `more time for the ${caller}`;
    for (const [nth, door] of [
      ["first", "front"],
      ["second", "back"],
      ["third", "front"],
    ] as const) {
      await told(bench, `${title}, the ${nth}`, 200, ask, `"holdId":"${hold}"`, door);
      if (nth === "first") await bench.sync();
    }
    for (const door of ["front", "back"] as const)
      await told(bench, `${title}, the fourth, ${door}`, 409, ask, noMoreTime, door);
    await bench.sync();
    const done = letGo(bench, hold, of(wish), { caller });
    await told(bench, `what the ${caller} keeps longer`, 200, done, `"extensionCount":3`);
    await told(bench, `${title} before the release is seen`, 409, ask, noMoreTime);
    await bench.sync();
    await told(bench, `${title} after the release`, 409, ask, noMoreTime);
  }
  const wish = await wished(bench, wants(n, 1));
  await keep(bench, "stock that needs no more time yet", reserve(bench, wish));
  const early = extend(bench, heldAs(wish), of(wish));
  await compare.same("more time before the hold is seen", 404, early);
  await bench.sync();
  await told(bench, "more time that is too early", 409, early, noMoreTime);
  await shown(bench, "the item that is kept longer", n, 9);
  await alike(bench);
  await align(bench, "inventory");
}

export async function returned(bench: Bench) {
  await stockUp(bench);
  const n = stock.wantedLonger;
  const isOver = `"status":"released"`;
  for (const [caller, door] of [
    ["stranger", "back"],
    ["checkout guest", "front"],
  ] as const) {
    const wish = await wished(bench, wants(n, 2), caller);
    const [hold, title, attempt] = [heldAs(wish), `the release by the ${caller}`, next()];
    await keep(bench, `stock before ${title}`, reserve(bench, wish, { caller }), { door });
    const ask = letGo(bench, hold, of(wish), { attempt, caller });
    await told(bench, `${title} before the hold is seen`, 404, ask, unknown);
    await bench.sync();
    const gone = await told(bench, title, 200, ask, isOver, door);
    await again(bench, title, 200, ask, gone);
    const anew = () => letGo(bench, hold, of(wish), { caller });
    await told(bench, `${title}, asked for anew at once`, 409, anew(), notReleased, door);
    await bench.sync();
    for (const door of ["front", "back"] as const)
      await told(bench, `${title}, asked for anew, ${door}`, 200, anew(), isOver, door);
    await keep(bench, `stock after ${title}`, reserve(bench, wish, { caller }), { as: heldAs(wish, 2) });
    await bench.sync();
    const second = (sent: Sent) => letGo(bench, heldAs(wish, 2), of(wish), { caller, ...sent });
    await told(bench, `${title}, by the same name for another hold`, 409, second({ attempt }), notReleased);
    // A checkout that is over still lets go.
    await goesOn(bench, wish.checkoutSessionId, [caller === "stranger" ? cancelled : ordered], { caller });
    await told(bench, `${title}, of a checkout that is over`, 200, second({}), isOver);
  }
  const lost = await wished(bench, wants(n, 1));
  const hold = await heldSince(bench, lost, lapsedAt, { then: [over(heldAs(lost))] });
  await bench.sync();
  await told(bench, "the release of a hold that ended", 200, letGo(bench, hold, of(lost)), `"status":"expired"`);
  await shown(bench, "the item that is let go", n, 9);
  await alike(bench);
  await align(bench, "inventory");
}

export async function lapsed(bench: Bench) {
  await stockUp(bench);
  const [n, other] = [stock.wantedBefore, stock.wantedLonger];
  const forgotten = async (n: number, quantity: number) => {
    const wish = await wished(bench, wants(n, quantity));
    return { wish, hold: await heldSince(bench, wish, lapsedAt) };
  };

  // All there is was kept for checkouts nobody came back to.
  const three = [await forgotten(n, 4), await forgotten(n, 4), await forgotten(n, 4)];
  await bench.sync();
  const all = await wished(bench, wants(n, 12));
  const [whole, ask] = ["all that others forgot", reserve(bench, all)];
  await again(bench, whole, 201, ask, await keep(bench, whole, ask));
  for (const { hold } of three) must(bench, `${whole}: ends`, await eventsOf(bench, hold, expired), 1);
  await bench.sync();
  await told(bench, "all of it, let go", 200, letGo(bench, heldAs(all), of(all)), `"status":"released"`);

  // The list is behind: one was given more time, one has ended, and one is still forgotten.
  const [longer, before, still] = [await forgotten(n, 1), await forgotten(n, 1), await forgotten(n, 1)];
  await bench.sync();
  const more = event(prolonged, { holdId: longer.hold, extendedAt: at, expiresAt: later, extensionCount: 1 });
  for (const [{ hold }, change] of [
    [longer, more],
    [before, over(before.hold)],
  ] as const)
    await store(bench, "inventory", holdStream(hold), 1, contextOf(accounts.owner), [change]);
  const rest = "what one of three leaves";
  await keep(bench, rest, reserve(bench, await wished(bench, wants(n, 11))), { door: "back" });
  for (const { hold } of [longer, before, still]) must(bench, rest, await eventsOf(bench, hold), 2);
  await told(bench, "one more than that", 409, reserve(bench, await wished(bench, wants(n, 1))), unavailable);

  // What was ended for a checkout that is refused in the end is as it was.
  const { hold: spared } = await forgotten(other, 1);
  await bench.sync();
  const vain = "a refusal after others were ended";
  const many = reserve(bench, await wished(bench, wants(n, 12)));
  await told(bench, vain, 409, many, unavailable);
  must(bench, vain, await eventsOf(bench, spared), 1);
  await align(bench, "inventory");

  // A line whose own hold lapsed has the next one.
  await bench.sync();
  const { wish } = await forgotten(other, 1);
  await bench.sync();
  await keep(bench, "a line that was forgotten itself", reserve(bench, wish), { as: heldAs(wish, 2) });
  await shown(bench, "the item that was forgotten", n, 12);
  await alike(bench);
  await align(bench, "inventory");
}

/** Requests of Marketplace's that rest on the stock are settled before a checkout has it. */
export async function decided(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.wantedDecided;
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, n, request)));
  const outcome = async (request: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === "ABORTED" ? null : `is ${rows[0]?.status}`);
    }
  };
  const holding = await wished(bench, wants(n, 1));
  const hold = await heldSince(bench, holding, soon());
  await bench.sync();
  for (const door of ["front", "back"] as const)
    for (const [what, status, ask] of [
      ["a checkout", 201, reserve(bench, await wished(bench, wants(n, 1)))],
      ["more time", 200, extend(bench, hold, of(holding))],
    ] as const) {
      const request = `a request before ${what} at the ${door}`;
      for (const open of await both(request)) await open();
      await compare.same(`${what} after ${request}`, status, ask, { door });
      await outcome(request);
    }

  const lost = "a request nobody can say the end of, before a checkout";
  const opening = await both(lost);
  const asks = [
    ["a checkout", 201, reserve(bench, await wished(bench, wants(n, 1))), 500, "internal_error"],
    ["more time", 200, extend(bench, hold, of(holding)), 500, "internal_error"],
    ["a release", 200, letGo(bench, hold, of(holding)), 500, "internal_error"],
  ] as const;
  for (const [what, , ask, status, word] of asks) await told(bench, `${what} after ${lost}`, status, ask, word);
  await align(bench, "inventory");
  for (const open of opening) await open();
  for (const [what, status, ask] of asks) await compare.same(`${what} once the request was found`, status, ask);
  await outcome(lost);
  await bench.sync();
  await alike(bench);
  await align(bench, "inventory");
}

export async function damaged(bench: Bench) {
  await stockUp(bench);
  const wish = await wished(bench, wants(stock.wantedDecided, 1));
  const attempt = next();
  const ask = reserve(bench, wish, { attempt });
  const made = await keep(bench, "a checkout with a receipt", ask);
  const receipts = "inventory_mutation_attempts";
  const key = `attempt_key = encode(sha256(convert_to('${attempt}' || chr(10), 'UTF8')), 'hex')`;
  await everywhere(bench, `CREATE TABLE receipt_as_it_was AS SELECT * FROM ${receipts} WHERE ${key}`);
  const restore = () =>
    everywhere(bench, `DELETE FROM ${receipts} WHERE ${key}; INSERT INTO ${receipts} SELECT * FROM receipt_as_it_was`);
  for (const [name, set] of [
    ["that was never finished", "status = 'accepted', result = NULL, result_hash = NULL, completed_at = NULL"],
    ["with another result", "result = result || '{\"quantity\": 9}'"],
    ["of another intent", "intent_hash = repeat('a', 64)"],
    ["of another kind", "family = 'item-adjust'"],
    ["asked for by the seller", "requesting_account_id = account_id"],
    ["asked for by nobody", "requesting_account_id = NULL"],
  ] as const) {
    await everywhere(bench, `UPDATE ${receipts} SET ${set} WHERE ${key}`);
    for (const door of ["front", "back"] as const)
      await told(bench, `a checkout with a receipt ${name}, ${door}`, 409, ask, failed, door);
    await restore();
  }
  // Its part alone has a receipt, which names when the hold was to end.
  await everywhere(bench, `DELETE FROM ${receipts} WHERE ${key}`);
  for (const door of ["front", "back"] as const)
    await told(bench, `a checkout whose part alone has a receipt, ${door}`, 409, ask, failed, door);
  await restore();
  await everywhere(bench, "DROP TABLE receipt_as_it_was");
  await again(bench, "a checkout with its receipt as it was", 201, ask, made);
  await bench.sync();
  await alike(bench);
  await align(bench, "inventory");
}

export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.wantedHeld;
  const settled = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`owner_stream:${stockEvents(n)}`]);
  const receipts = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  const before = async () => {
    const wish = await wished(bench, wants(n, 1));
    const hold = await heldSince(bench, wish, soon());
    await bench.sync();
    return { wish, hold };
  };
  for (const [name, hold] of [
    ["an item somebody settles", settled],
    ["a receipt that is held", receipts],
  ] as const) {
    const [longer, done] = [await before(), await before()];
    // Whether it was done is not known then, so the checkout has to look.
    const asks: (readonly [string, Ask, number])[] = [
      ["a checkout", reserve(bench, await wished(bench, wants(n, 1))), 201],
      ["a release", letGo(bench, done.hold, of(done.wish)), 200],
    ];
    // More time has no receipt.
    if (hold === settled) asks.push(["more time", extend(bench, longer.hold, of(longer.wish)), 200]);
    for (const [what, ask, status] of asks) {
      const title = `${what} with ${name}`;
      const forLong = async () => {
        const { text } = await compare.alone(title, "native", ask, "front", 500);
        compare.note(`${title}, for long`, text.includes("internal_error") ? null : `says ${text}`);
      };
      const forAMoment = async (free: () => Promise<void>) => {
        const asked = compare.same(`${title}, for a moment`, status, ask);
        await waiting(bench, "inventory");
        await free();
        await asked;
      };
      for (const during of [forLong, forAMoment]) await blocking(bench, hold, during, "inventory");
      await align(bench, "inventory");
    }
  }

  // Somebody else is first.
  const overtaken = async (
    title: string,
    [status, word]: readonly [number, string],
    ask: Ask,
    streamId: string,
    change: EventRecordToStore,
  ) => {
    const first = async (client: PgPoolClient, side: Side) => {
      const { rows } = await client.query<{ version: number }>(
        "SELECT current_version::int AS version FROM event_store_streams WHERE stream_id = $1",
        [streamId],
      );
      const events = createPostgresEventStore({ pool: databases.on(side, "inventory") });
      await events.appendToStreamsInTransaction(client, [
        { streamId, expectedVersion: rows[0]!.version, context: contextOf(accounts.owner), events: [change] },
      ]);
    };
    const during = async (free: () => Promise<void>) => {
      const asked = told(bench, title, status, ask, word);
      await waiting(bench, "inventory");
      await free();
      await asked;
    };
    await blocking(bench, first, during, "inventory");
    await align(bench, "inventory");
  };
  await overtaken(
    "a checkout for an item somebody else changes first",
    [201, `"status":"active"`],
    reserve(bench, await wished(bench, wants(n, 1))),
    stockEvents(n),
    event("inventory.item.adjusted", { itemId: item(n), quantityDelta: 1, reason: "Counted" }),
  );
  // A COMMIT that gets no answer in time: it is done, so nobody is told that it was refused.
  const unanswered = reserve(bench, await wished(bench, wants(n, 1)));
  const [extended, freed] = [await before(), await before()];
  for (const [title, kind, ask] of [
    ["more time without an answer", prolonged, extend(bench, extended.hold, of(extended.wish))],
    ["a release without an answer", released, letGo(bench, freed.hold, of(freed.wish))],
    ["a checkout without an answer", placed, unanswered],
  ] as const) {
    await slowly(bench, "inventory", kind, async () => {
      await told(bench, title, 500, ask, "internal_error");
    });
    await align(bench, "inventory");
  }
  const stored = await count(bench);
  await keep(bench, "a checkout without an answer, again", unanswered);
  compare.note("a checkout without an answer, again", (await count(bench)) === stored ? null : "was kept twice");
  const [longer, gone] = [await before(), await before()];
  await overtaken(
    "more time that somebody else asks for first",
    [500, "internal_error"],
    extend(bench, longer.hold, of(longer.wish)),
    holdStream(longer.hold),
    event(prolonged, { holdId: longer.hold, extendedAt: at, expiresAt: later, extensionCount: 1 }),
  );
  await overtaken(
    "the release of a hold that ends first",
    [500, "internal_error"],
    letGo(bench, gone.hold, of(gone.wish)),
    holdStream(gone.hold),
    over(gone.hold, later),
  );
  await bench.sync();
  await alike(bench);
  await align(bench, "inventory");
}

/** The host dies before or while stock is kept, and the same is asked for again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.wantedCut;
  const wish = async () => reserve(bench, await wished(bench, wants(n, 1)));
  const before = async (expiresAt: string) => {
    const wish = await wished(bench, wants(n, 1));
    return { wish, hold: await heldSince(bench, wish, expiresAt) };
  };
  const afterLapse = async () => {
    await before(lapsedAt);
    await bench.sync();
    return wish();
  };
  const more = async () => {
    const { wish, hold } = await before(soon());
    await bench.sync();
    return extend(bench, hold, of(wish));
  };
  const release = async () => {
    const { wish, hold } = await before(later);
    await bench.sync();
    return letGo(bench, hold, of(wish));
  };
  for (const [word, asked, write, isStored, status] of [
    ["at the end of a hold that lapsed", afterLapse, inserted(expired), false, 201],
    ["at the item", wish, inserted(claimed), false, 201],
    ["at the hold", wish, inserted(placed), false, 201],
    ["at the receipt of a checkout", wish, finished, false, 201],
    ["at the commit of a checkout", wish, committing(placed), true, 201],
    ["at more time", more, inserted(prolonged), false, 200],
    ["at the commit of more time", more, committing(prolonged), true, 200],
    ["at the release", release, inserted(released), false, 200],
    ["at the commit of a release", release, committing(released), true, 200],
  ] as const) {
    const ask = await asked();
    const native = databases.on("native", "inventory");
    if (!isStored) {
      // Whether anything was done is not known where a database fails, so the checkout has to look.
      const undo = [await trap(native, true, write), await trap(databases.on("typescript", "inventory"), true, write)];
      await told(bench, `what a database refuses ${word}`, 500, ask, "internal_error");
      for (const drop of undo) await drop();
    } else await compare.alone(`what is cut off ${word}, on the other side`, "typescript", ask, "front", status);
    const drop = await trap(native, false, write);
    await cutOff(bench, word, ask);
    await drop();
    await align(bench, "inventory");
    await bench.restart();
    const title = `what was cut off ${word}, asked for again`;
    const answers = await compare.same(title, status, ask);
    // More time has no receipt: the same request gives more.
    if (!word.endsWith("more time")) await again(bench, title, status, ask, answers);
    await align(bench, "inventory");
  }
  await shown(bench, "the item whose checkouts were cut off", n, 19);
  await alike(bench);
  await align(bench, "inventory");
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.wantedCrowded;
  // A checkout that others were ahead of each time is 500, and looks its attempt up.
  const all = async (name: string, asks: readonly Ask[], allowed = [201, 409, 500]) => {
    const answers = await atOnce(bench, name, allowed, asks);
    const odd = answers.find(({ status, text }) => status === 500 && !text.includes('"code":"internal_error"'));
    compare.note(name, odd ? `says ${odd.text}` : null);
    return answers.map(({ status, text }, nth) => ({ status, text, isNative: nth % 2 === 0 }));
  };
  const many = (ask: (nth: number) => Ask) => Array.from({ length: crowd }, (_, nth) => ask(nth));
  const each = async (n: number) => {
    const asks: Ask[] = [];
    while (asks.length < crowd) asks.push(reserve(bench, await wished(bench, wants(n, 1))));
    return asks;
  };
  const holds = () =>
    count(bench, `event_store_events WHERE event_type = '${placed}' AND payload ->> 'itemId' = '${item(n)}'`);

  const wish = await wished(bench, wants(n, 1));
  const one = reserve(bench, wish);
  const line = "one line many times";
  const same = await all(
    line,
    many((nth) => (nth % 3 ? one : reserve(bench, wish))),
  );
  must(bench, line, await holds(), 1);
  const receipts = same.filter(({ status }) => status === 201).map(({ text }) => readable(text));
  must(bench, `${line}: answers`, new Set(receipts).size, 1);

  // There are eight, and one of them is kept.
  const few = "many buyers of few";
  const won = await all(few, await each(n));
  const kept = won.filter(({ status }) => status === 201).length;
  must(bench, few, (await holds()) - 1, kept);
  // The TypeScript API gives up on a buyer when others were first three times. The native host keeps what there is.
  const lost = won.filter(({ status, isNative }) => status !== 201 && isNative).length;
  compare.note(
    few,
    kept === 7 || (kept < 7 && lost === 0) ? null : `${kept} have one, ${lost} have none of the native host`,
  );

  await bench.sync();
  const go = "one hold that many let go";
  const away = await all(
    go,
    many(() => letGo(bench, heldAs(wish), of(wish))),
    [200, 409, 500],
  );
  compare.note(go, away.some(({ status }) => status === 200) ? null : "nobody could");
  must(bench, go, await eventsOf(bench, heldAs(wish)), 2);

  // Each checkout of a seller's ends what was forgotten.
  const forgotten: string[] = [];
  while (forgotten.length < 4)
    forgotten.push(await heldSince(bench, await wished(bench, wants(stock.wantedCut, 1)), lapsedAt));
  await bench.sync();
  const end = "what many find forgotten";
  const found = await all(end, await each(stock.wanted));
  compare.note(end, found.some(({ status }) => status === 201) ? null : "nobody could");
  for (const hold of forgotten) must(bench, end, await eventsOf(bench, hold, expired), 1);

  // One that nobody can read stays as it is, and keeps no other checkout from the seller's stock.
  const odd = await heldSince(bench, await wished(bench, wants(stock.wantedCut, 1)), lapsedAt);
  await bench.sync();
  await databases
    .on("native", "inventory")
    .query("UPDATE event_store_events SET payload = payload || '{\"more\": 1}' WHERE stream_id = $1", [
      holdStream(odd),
    ]);
  const name = "a checkout beside a lapsed hold nobody can read";
  await compare.alone(name, "native", reserve(bench, await wished(bench, wants(stock.wanted, 1))), "front", 201);
  must(bench, name, await eventsOf(bench, odd), 1);
}

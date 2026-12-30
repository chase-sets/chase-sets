import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { EventRecordToStore } from "@chase-sets/event-core/storage";
import { atOnce, type Bench } from "./bench";
import { accounts, refusal, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { again, shown, type Both } from "./inventory-adjustments";
import { count, finished, says } from "./inventory-locations";
import { allocation, single } from "./inventory-reads";
import { stockEvents } from "./inventory-receipts";
import { contextOf, decide, holdId, stock, stockUp } from "./inventory-stock";
import { item } from "./inventory-words";

const claimed = "inventory.item.stock-authority-claimed";
const placed = "inventory.hold.placed";
const released = "inventory.hold.released";
const chosen = "inventory.channel-stock-allocation.set";

/** Why a seller keeps some, in their own words. None of it may be logged. */
export const unlogged = ["Maren wants these", "under the counter"] as const;
const [reason, notes] = unlogged;

const named = (n: number) => `3f2a8b61-9d4c-4f7e-8a32-${String(n).padStart(12, "0")}`;
let last = 0;
const next = () => named((last += 1));

type Body = Readonly<Record<string, unknown>>;
type Sent = Readonly<{ attempt?: string; caller?: CallerName }>;
type AskOf = Ask | ((side: Side) => Ask);
type Door = "front" | "back";
type Kept = Readonly<{ id: string; version: number }>;
type Chosen = Readonly<{ allocation: Readonly<{ revision: number }> }>;

const withName = (attempt: string) => ({ "Inventory-Mutation-Attempt": attempt });
const aside = (quantity: unknown, rest: Body = {}): Body => ({ quantity, reason, notes, ...rest });
const place = ({ at }: Bench, n: number, body: unknown, { attempt = next(), caller = "owner" }: Sent = {}) =>
  at(`${single(n)}/holds`, caller, { method: "POST", body, headers: withName(attempt) });
const release = (
  { at }: Bench,
  hold: string,
  { attempt = next(), caller = "owner", body = {} }: Sent & { body?: unknown } = {},
) => at(`/holds/${hold}/release`, caller, { method: "POST", body, headers: withName(attempt) });
/** Releases the hold each side made of the same request. */
const releaseOf =
  (bench: Bench, made: Both, attempt = next()) =>
  (side: Side) =>
    release(bench, made[side].json<Kept>().id, { attempt });

const pool = (expectedRevision: number): Body => ({ mode: "shared-pool", partitions: [], expectedRevision });
const parts = (expectedRevision: number, ...units: readonly number[]): Body => ({
  mode: "partitioned",
  partitions: units.map((units, n) => ({ channelConnectionId: `channel-${n + 1}`, units })),
  expectedRevision,
});
const choose = ({ at }: Bench, n: number, body: unknown, caller: CallerName = "owner") =>
  at(allocation(n), caller, { method: "PUT", body });

const conflicts = "conflicts with its accepted intent";
const nobody = "Inventory item not found.";
const tooMany = "Holds cannot exceed the available quantity for an inventory item.";
const notAccepted = "inventory_mutation_refused";
const moved = "channel-stock-allocation-revision-conflict";
const unread = "channel-stock-allocation-history-invalid";

/** Sets some of the same item aside on both sides, and looks at what is told of it. */
async function keep(bench: Bench, name: string, ask: Ask, door: Door = "front") {
  const answers = await bench.compare.same(name, 201, ask, { door });
  says(bench, name, answers, '"status":"placed"');
  says(bench, name, answers, '"version":1');
  return answers;
}

/** Chooses for the same item on both sides, and looks at the revision that is told. */
async function chose(bench: Bench, name: string, ask: Ask, revision: number, door: Door = "front") {
  const answers = await bench.compare.same(name, 200, ask, { door });
  if (answers.native.status !== 200) return answers;
  const told = answers.native.json<Chosen>().allocation.revision;
  bench.compare.note(name, told === revision ? null : `is at ${told}, not at ${revision}`);
  return answers;
}

const everywhere = async ({ databases }: Bench, sql: string) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql);
};
const choicesOf = (n: number) => `inventory.channel-stock-allocation-${item(n)}`;

export async function refused(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const before = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  const n = stock.setAside;
  const [whole, invalid] = ["must be a safe integer", "Inventory mutation quantity is invalid."];
  const unreadable = "Inventory stock history is unavailable";
  const notByHand = "inventory_hold_not_seller_releasable";
  const noHoldId = "holdId must start with hld_.";
  const noHold = "Inventory hold not found.";
  const noReason = "Give a reason for the hold.";
  const failed = "internal_error";
  for (const [name, status, ask, word] of [
    ["in a body that is no JSON", 400, place(bench, n, "{"), notAccepted],
    ["in a list", 400, place(bench, n, []), notAccepted],
    ["with a field nobody knows", 400, place(bench, n, aside(1, { accountId: accounts.owner })), notAccepted],
    ["without a name", 400, place(bench, n, aside(1), { attempt: "" }), notAccepted],
    ["of half a card", 400, place(bench, n, aside(1.5)), whole],
    ["of a word", 400, place(bench, n, aside("many")), whole],
    ["of more than can be counted", 400, place(bench, n, aside(1e21)), whole],
    ["of none", 400, place(bench, n, aside(0)), invalid],
    ["of less than none", 400, place(bench, n, aside(-1)), invalid],
    ["of no number", 400, place(bench, n, aside(null)), invalid],
    ["of an item with a hold nobody can read", 400, place(bench, stock.oddByHand, aside(1)), unreadable],
    ["of an item with a change nobody can read", 400, place(bench, stock.oddChange, aside(1)), unreadable],
    ["of an item that keeps more than there is", 400, place(bench, stock.tooMuchHeld, aside(1)), unreadable],
    ["of more than is free", 400, place(bench, n, aside(6)), tooMany],
    ["of more than is free, for no reason", 400, place(bench, n, aside(6, { reason: "" })), tooMany],
    ["of an item nobody has", 400, place(bench, 999, aside(1, { reason: "" })), nobody],
    ["of an item of another", 400, place(bench, stock.ofStranger, aside(1)), nobody],
    ["for no reason", 400, place(bench, n, aside(1, { reason: " \t\ufeff" })), noReason],
    ["without a reason", 400, place(bench, n, { quantity: 1 }), noReason],
    ["for a reason that has no text", 500, place(bench, n, aside(1, { reason: { toString: 1 } })), failed],
    ["for a reason that cannot be stored", 500, place(bench, n, aside(1, { reason: "a\u0000b" })), failed],
  ] as const) {
    const title = `a hold ${name}`;
    says(bench, title, await compare.same(title, status, ask), word);
  }
  for (const [name, status, ask, word] of [
    ["nobody has", 400, release(bench, "hld_nobody"), noHold],
    ["that is an item", 400, release(bench, item(n)), noHoldId],
    ["in capitals", 400, release(bench, "HLD_1"), noHoldId],
    ["of a checkout", 400, release(bench, holdId(72)), notByHand],
    ["of an order", 400, release(bench, holdId(73)), notByHand],
    ["of an order that was a checkout", 400, release(bench, holdId(74)), notByHand],
    ["of another", 400, release(bench, holdId(71), { caller: "stranger" }), noHold],
    ["nobody can read", 400, release(bench, holdId(75)), unreadable],
    ["without a name", 400, release(bench, holdId(71), { attempt: "" }), notAccepted],
    ["with a field", 400, release(bench, holdId(71), { body: { reason } }), notAccepted],
    ["with a list", 400, release(bench, holdId(71), { body: [] }), notAccepted],
    ["with a body that is no JSON", 400, release(bench, holdId(71), { body: "{" }), notAccepted],
  ] as const) {
    const title = `the release of a hold ${name}`;
    says(bench, title, await compare.same(title, status, ask), word);
  }
  const channel = (channelConnectionId: unknown, units: unknown = 1) => ({ channelConnectionId, units });
  const partitioned = (...partitions: readonly unknown[]) => ({ mode: "partitioned", partitions, expectedRevision: 0 });
  const closed = "must be recursively closed.";
  const scalars = "must contain 1 to 128 Unicode scalars.";
  const order = "must be unique and ascending";
  for (const [name, body, word] of [
    ["in a list", [], closed],
    ["that is null", "null", closed],
    ["that is a text", '"x"', closed],
    ["of nothing", {}, closed],
    ["with a field nobody knows", { ...pool(0), more: 1 }, closed],
    ["without its revision", { mode: "shared-pool", partitions: [] }, closed],
    ["of another mode", { ...pool(0), mode: "both" }, "must be shared-pool or partitioned."],
    ["without a mode", { ...pool(0), mode: null }, "must be shared-pool or partitioned."],
    ["without a list", { ...pool(0), partitions: {} }, "partitions must be an array."],
    ["that is shared and is not", { ...parts(0, 1), mode: "shared-pool" }, "cannot declare partitions."],
    ["with a part that is a number", partitioned(1), "partitions[0] must be an object."],
    ["with a part that is a list", partitioned([]), "partitions[0]"],
    ["with a part that says more", partitioned({ ...channel("a"), more: 1 }), closed],
    ["with a part of no channel", partitioned(channel("")), scalars],
    ["with a part of a number", partitioned(channel(1)), scalars],
    ["with a part of a long channel", partitioned(channel("\u{1f0cf}".repeat(129))), scalars],
    ["with a part that is no NFC", partitioned(channel("e\u0301")), "must already be NFC."],
    ["with a part with a space", partitioned(channel("a\u00a0")), "must be trim-stable."],
    ["with a part with a control", partitioned(channel("a\u0085b")), "contains a forbidden scalar."],
    ["with a part with no character", partitioned(channel("a\u{1ffff}b")), "contains a forbidden scalar."],
    ["with less than none", partitioned(channel("a", -1)), "partitions[0].units must be an integer"],
    ["with half a card", partitioned(channel("a"), channel("b", 1.5)), "partitions[1].units must be an integer"],
    ["with a text of units", partitioned(channel("a", "1")), "units must be an integer"],
    ["with more than can be counted", partitioned(channel("a", 2_147_483_648)), "units must be an integer"],
    ["with one channel twice", partitioned(channel("a"), channel("a")), order],
    ["in another order", partitioned(channel("b"), channel("a")), order],
    ["in the order of UTF-16", partitioned(channel("\u{1f0a1}"), channel("\uffe0")), order],
    ["of a revision that is a text", { ...pool(0), expectedRevision: "0" }, "expectedRevision must be an integer"],
    ["of a revision below nothing", pool(-1), "expectedRevision must be an integer"],
    ["of a revision nobody can count", pool(2 ** 53), "expectedRevision must be an integer"],
  ] as const) {
    const title = `a choice of channels ${name}`;
    says(bench, title, await compare.same(title, 400, choose(bench, stock.shared, body)), word);
  }
  for (const [name, n] of [
    ["nobody has", 999],
    ["of another", stock.ofStranger],
  ] as const) {
    const title = `a choice for an item ${name}`;
    says(bench, title, await compare.same(title, 400, choose(bench, n, pool(0))), nobody);
  }
  const early = "a choice of a revision that is to come";
  says(bench, early, await compare.same(early, 409, choose(bench, stock.shared, pool(1))), moved);

  // What the native host says in its own words.
  const half = JSON.stringify(aside(1)).replace(reason, "\\ud800");
  for (const [name, ask, word] of [
    ["a hold for half a character", place(bench, n, half), notAccepted],
    ["a choice in a body that is no JSON", choose(bench, stock.shared, "{"), "must be JSON"],
    ["a choice in no body", choose(bench, stock.shared, ""), "must be JSON"],
  ] as const) {
    const { text } = await compare.alone(name, "native", ask, "front", 400);
    compare.note(name, text.includes(word) ? null : `says ${text}`);
  }
  const after = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  compare.note("refused holds", String(after) === String(before) ? null : `stored ${after}, not ${before}`);
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    for (const [what, ask] of [
      ["a hold", place(bench, 999, aside(0), who)],
      ["a hold of nothing that is known", place(bench, 999, "{", who)],
      ["the release of a hold", release(bench, "hld_nobody", who)],
      ["a choice of channels", choose(bench, 999, {}, who.caller)],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? 400, ask);
  }
}

export async function kept(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.setAside;
  const odd = "\u00e9\u{1f0a1}\u2028<&>'\"\\ %25 \r\n\t.";
  for (const [name, body] of [
    ["one", aside(1)],
    ["one as a text", aside(" 1 ", { reason: ` ${reason}\u00a0`, notes: ` ${notes}\t` })],
    ["one in a list", aside([1], { notes: null })],
    ["one that is true", aside(true, { notes: 5 })],
    ["one with odd words", aside(1, { reason: odd, notes: odd })],
  ] as const) {
    const title = `a hold of ${name}`;
    const ask = place(bench, n, body);
    const made = await keep(bench, title, ask);
    await again(bench, title, 201, ask, made);
    const letGo = releaseOf(bench, made);
    const gone = await compare.same(`${title}, let go`, 200, letGo);
    says(bench, title, gone, '"version":2');
    await again(bench, `${title}, let go`, 200, letGo, gone);
    const twice = `${title}, let go twice`;
    says(bench, twice, await compare.same(twice, 400, releaseOf(bench, made)), "Only active holds can be released.");
  }

  const first = next();
  const made = await keep(bench, "a hold at the host behind", place(bench, n, aside(2), { attempt: first }), "back");
  const letGo = next();
  for (const door of ["front", "back"] as const) {
    const notHers = "Inventory mutation is not authorized.";
    for (const [name, ask, word] of [
      ["for more", place(bench, n, aside(3), { attempt: first }), conflicts],
      ["for another reason", place(bench, n, aside(2, { reason: "x" }), { attempt: first }), conflicts],
      ["without its notes", place(bench, n, aside(2, { notes: null }), { attempt: first }), conflicts],
      ["for another item", place(bench, stock.setAsideDecided, aside(2), { attempt: first }), conflicts],
      ["by a colleague", place(bench, n, aside(2), { attempt: first, caller: "manager" }), notHers],
      ["to let go", releaseOf(bench, made, first), conflicts],
    ] as readonly (readonly [string, AskOf, string])[]) {
      const title = `the same attempt to keep ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, ask, { door }), word);
    }
    const spaced = place(bench, n, aside("2", { reason: `${reason} ` }), { attempt: first });
    await again(bench, `the same hold in other words, ${door}`, 201, spaced, made);
  }
  // By then something else was kept, and the answer is still the first one.
  await keep(bench, "all that is free", place(bench, n, aside(3)));
  const nothing = "a hold when nothing is free";
  says(bench, nothing, await compare.same(nothing, 400, place(bench, n, aside(1))), tooMany);
  await again(bench, "a hold at the host behind", 201, place(bench, n, aside(2), { attempt: first }), made);
  const gone = await compare.same("its release at the host behind", 200, releaseOf(bench, made, letGo), {
    door: "back",
  });
  await again(bench, "its release", 200, releaseOf(bench, made, letGo), gone);
  await compare.same("a hold the seller had before", 200, release(bench, holdId(71)));
  await keep(bench, "of what that left", place(bench, n, aside(3)));
  await shown(bench, "the item that is set aside", n, 10);
  await align(bench, "inventory");
}

export async function shared(bench: Bench) {
  await stockUp(bench);
  const { compare, at } = bench;
  const n = stock.shared;
  const doors: readonly Door[] = ["front", "back"];
  let revision = 0;
  for (const [name, body] of [
    ["everywhere", pool],
    ["in two places", (at: number) => parts(at, 3, 0)],
    ["in no place", (at: number) => parts(at)],
    [
      "in odd places",
      (at: number) => ({
        ...parts(at),
        partitions: ["\u00e9 'x'\"\\", "\uffe0", "\u{1f0a1}".repeat(128)].map((channelConnectionId) => ({
          units: 2_147_483_647,
          channelConnectionId,
        })),
      }),
    ],
    ["for whom its body names", (at: number) => ({ ...pool(at), accountId: accounts.stranger, inventoryItemId: 1 })],
  ] as const)
    for (const door of doors) {
      const title = `a choice to sell ${name}, ${door}`;
      const ask = choose(bench, n, body(revision));
      revision += 1;
      await chose(bench, title, ask, revision, door);
      for (const door of doors) {
        const same = `${title}, again at the ${door}`;
        const answers = await compare.same(same, 409, ask, { door });
        says(bench, same, answers, moved);
        says(bench, same, answers, `"actualRevision":${revision}`);
      }
    }
  const written = "a revision written as a fraction";
  await chose(
    bench,
    written,
    choose(bench, n, JSON.stringify(pool(987)).replace("987", `${revision}.0`)),
    revision + 1,
  );
  await bench.sync();
  await compare.same("where the item may be sold", 200, at(allocation(n), "owner"));
  await align(bench, "inventory");
}

/** Requests of Marketplace's that rest on the stock are settled before it is set aside or shared. */
export async function decided(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.setAsideDecided;
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, n, request)));
  const outcome = async (request: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === "ABORTED" ? null : `is ${rows[0]?.status}`);
    }
  };
  let revision = 0;
  let made = await keep(bench, "a hold before any request", place(bench, n, aside(1)));
  for (const door of ["front", "back"] as const) {
    const request = (what: string) => `a request before ${what}, ${door}`;
    for (const open of await both(request("a hold"))) await open();
    const later = await keep(bench, `a hold after a request, ${door}`, place(bench, n, aside(1)), door);
    await outcome(request("a hold"));
    for (const open of await both(request("a release"))) await open();
    await compare.same(`a release after a request, ${door}`, 200, releaseOf(bench, made), { door });
    await outcome(request("a release"));
    made = later;
    for (const open of await both(request("a choice"))) await open();
    revision += 1;
    await chose(bench, `a choice after a request, ${door}`, choose(bench, n, pool(revision - 1)), revision, door);
    await outcome(request("a choice"));
  }
  const lost = "a request nobody can say the end of, before a hold";
  const opening = await both(lost);
  const [first, second] = [place(bench, n, aside(1)), releaseOf(bench, made)];
  for (const [what, ask] of [
    ["a hold", first],
    ["a release", second],
    ["a choice", choose(bench, n, pool(revision))],
  ] as const)
    await compare.same(`${what} after ${lost}`, 409, ask);
  for (const open of opening) await open();
  await keep(bench, "a hold once the request was found", first);
  await outcome(lost);
  await compare.same("a release once the request was found", 200, second);
  await chose(bench, "a choice once the request was found", choose(bench, n, pool(revision)), revision + 1);
  await align(bench, "inventory");
}

/** What was chosen before decides nothing where it does not hold together. */
export async function damaged(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.sharedDamaged;
  for (const revision of [0, 1, 2])
    await chose(bench, `choice ${revision} before the damage`, choose(bench, n, parts(revision, 1)), revision + 1);
  const events = `event_store_events WHERE stream_id = '${choicesOf(n)}'`;
  await everywhere(bench, `CREATE TABLE choices_as_they_were AS SELECT * FROM ${events}`);
  const payload = (path: string, value: string) => `payload = jsonb_set(payload, '{${path}}', '${value}')`;
  for (const [name, set, first, tail] of [
    ["of another kind", "event_type = 'inventory.channel-stock-allocation.other'", "unknown-event", "unknown-event"],
    ["of another version", payload("eventVersion", "2"), "unsupported-event-version", "unsupported-event-version"],
    ["that says more", payload("more", "1"), "inconsistent-history", "invalid-tail"],
    ["of another seller", payload("accountId", `"${accounts.stranger}"`), "inconsistent-history", "invalid-tail"],
    ["for another seller", `for_account_id = '${accounts.stranger}'`, "inconsistent-history", "invalid-tail"],
    ["of another item", payload("inventoryItemId", '"inv_1"'), "inconsistent-history", "invalid-tail"],
    ["of parts out of order", payload("mode", '"shared-pool"'), "inconsistent-history", "invalid-tail"],
    [
      "of another moment",
      "occurred_at = occurred_at + interval '1 millisecond'",
      "inconsistent-history",
      "invalid-tail",
    ],
    ["at no moment", payload("setAt", '"yesterday"'), "inconsistent-history", "invalid-tail"],
  ] as const)
    for (const [at, why] of [
      [1, first],
      [2, first],
      [3, tail],
    ] as const) {
      await everywhere(
        bench,
        `UPDATE event_store_events SET ${set} WHERE stream_id = '${choicesOf(n)}' AND stream_version = ${at}`,
      );
      const title = `a choice after choice ${at} ${name}`;
      for (const door of ["front", "back"] as const) {
        const answers = await compare.same(`${title}, ${door}`, 409, choose(bench, n, pool(3)), { door });
        says(bench, title, answers, unread);
        says(bench, title, answers, `"${why}"`);
        says(bench, title, answers, `"eventIndex":${at - 1}`);
      }
      await everywhere(
        bench,
        `DELETE FROM ${events}; INSERT INTO event_store_events SELECT * FROM choices_as_they_were`,
      );
    }
  await everywhere(
    bench,
    `UPDATE event_store_events SET stream_version = 9 WHERE stream_id = '${choicesOf(n)}' AND stream_version = 2`,
  );
  const gap = "a choice after a gap";
  says(bench, gap, await compare.same(gap, 409, choose(bench, n, pool(3))), "wrong-order-or-version");
  await everywhere(
    bench,
    `UPDATE event_store_events SET stream_version = 2 WHERE stream_id = '${choicesOf(n)}' AND stream_version = 9`,
  );
  await everywhere(bench, "DROP TABLE choices_as_they_were");

  // What another account chose before the seller's own first choice is passed over, and nothing after it is.
  const another = (change: string, versions: string) =>
    everywhere(
      bench,
      `UPDATE event_store_events SET ${change} WHERE stream_id = '${choicesOf(n)}' AND stream_version ${versions}`,
    );
  const theirs = `for_account_id = '${accounts.stranger}', ${payload("accountId", `"${accounts.stranger}"`)}`;
  const own = `for_account_id = '${accounts.owner}', ${payload("accountId", `"${accounts.owner}"`)}`;
  for (const [name, versions, asked, word] of [
    ["whose first is another's", "= 1", 2, '"actualRevision":3'],
    ["that are all another's", "< 4", 3, '"actualRevision":0'],
    ["whose second is another's", "= 2", 3, '"inconsistent-history","eventIndex":1'],
    ["whose last is another's", "= 3", 3, '"invalid-tail","eventIndex":2'],
  ] as const) {
    await another(theirs, versions);
    for (const door of ["front", "back"] as const) {
      const title = `a choice after choices ${name}, ${door}`;
      says(bench, title, await compare.same(title, 409, choose(bench, n, pool(asked)), { door }), word);
    }
    await another(own, versions);
  }
  await chose(bench, "a choice after all is as it was", choose(bench, n, pool(3)), 4);
  await another(theirs, "< 5");
  await chose(bench, "a first choice after another's", choose(bench, n, parts(0, 2)), 5);
  await chose(bench, "the choice after it", choose(bench, n, pool(5)), 6, "back");
}

export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.setAsideHeld;
  const settled = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`owner_stream:${stockEvents(n)}`]);
  const receipts = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  let revision = 0;
  for (const [name, hold] of [
    ["an item somebody settles", settled],
    ["a receipt that is held", receipts],
  ] as const) {
    const made = await keep(bench, `a hold before ${name}`, place(bench, n, aside(1)));
    const asks: [string, AskOf, number][] = [
      ["a hold", place(bench, n, aside(1)), 201],
      ["a release", releaseOf(bench, made), 200],
    ];
    // A choice has no receipt.
    if (hold === settled) asks.push(["a choice", choose(bench, n, pool(revision++)), 200]);
    for (const [what, ask, status] of asks) {
      const title = `${what} with ${name}`;
      const own = typeof ask === "function" ? ask("native") : ask;
      // Which of its two clocks is first decides what the TypeScript API tells.
      const late = async () => {
        const { text } = await compare.alone(title, "native", own, "front", 409);
        const word = what === "a choice" ? moved : '"code":"conflict"';
        compare.note(`${title}, for long`, text.includes(word) ? null : `says ${text}`);
      };
      await blocking(bench, hold, late, "inventory");
      await blocking(
        bench,
        hold,
        async (free) => {
          const asked = compare.same(`${title}, for a moment`, status, ask);
          await waiting(bench, "inventory");
          await free();
          await asked;
        },
        "inventory",
      );
      await align(bench, "inventory");
    }
  }

  // Somebody else is first.
  const first =
    (streamId: (side: Side) => string, version: number, event: (side: Side) => Readonly<Record<string, unknown>>) =>
    (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStreamsInTransaction(client, [
        {
          streamId: streamId(side),
          expectedVersion: version,
          context: contextOf(accounts.owner),
          events: [event(side) as unknown as EventRecordToStore],
        },
      ]);
  const overtaken = async (
    title: string,
    status: number,
    ask: AskOf,
    another: (client: PgPoolClient, side: Side) => Promise<unknown>,
    word: string,
  ) => {
    await blocking(
      bench,
      another,
      async (free) => {
        const asked = compare.same(title, status, ask);
        await waiting(bench, "inventory");
        await free();
        says(bench, title, await asked, word);
      },
      "inventory",
    );
    await align(bench, "inventory");
  };
  const made = await keep(bench, "a hold somebody else lets go", place(bench, n, aside(1)));
  // Each of the five holds there are was told to the item.
  const adjusted = {
    eventType: "inventory.item.adjusted",
    payload: { itemId: item(n), quantityDelta: 1, reason: "Counted" },
  };
  const versionOfItem = 1 + 5;
  await overtaken(
    "a hold of an item somebody else changes first",
    201,
    place(bench, n, aside(1)),
    first(
      () => stockEvents(n),
      versionOfItem,
      () => adjusted,
    ),
    '"status":"placed"',
  );
  const idOf = (side: Side) => made[side].json<Kept>().id;
  const letGo = releaseOf(bench, made);
  await overtaken(
    "the release of a hold somebody else lets go first",
    409,
    letGo,
    first(
      (side) => `inventory.hold-${idOf(side)}`,
      1,
      (side) => ({
        eventType: released,
        payload: { holdId: idOf(side), releasedAt: "2026-12-20T10:00:00.000Z", releaseReason: "manual" },
      }),
    ),
    '"code":"conflict"',
  );
  const late = "the release of a hold somebody else let go";
  says(bench, late, await compare.same(late, 400, letGo), "Only active holds can be released.");
  const setAt = "2026-12-20T10:00:00.000Z";
  await overtaken(
    "a choice somebody else makes first",
    409,
    choose(bench, n, pool(revision)),
    first(
      () => choicesOf(n),
      revision,
      () => ({
        eventType: chosen,
        occurredAt: setAt,
        payload: {
          eventVersion: 1,
          accountId: accounts.owner,
          inventoryItemId: item(n),
          mode: "shared-pool",
          partitions: [],
          setAt,
        },
      }),
    ),
    `"actualRevision":${revision + 1}`,
  );
  await chose(bench, "a choice after somebody else's", choose(bench, n, pool(revision + 1)), revision + 2);
}

/** The host dies before or while a change is committed, and the change is asked for again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const n = stock.setAsideCut;
  const first = await keep(bench, "a hold before the crash", place(bench, n, aside(1)));
  const second = await keep(bench, "another hold before the crash", place(bench, n, aside(1)));
  for (const [word, ask, write, isStored, status] of [
    ["at the item", place(bench, n, aside(1)), inserted(claimed), false, 201],
    ["at the hold", place(bench, n, aside(1)), inserted(placed), false, 201],
    ["at the receipt of a hold", place(bench, n, aside(1)), finished, false, 201],
    ["at the commit of a hold", place(bench, n, aside(1)), committing(placed), true, 201],
    ["at a release", releaseOf(bench, first), inserted(released), false, 200],
    ["at the commit of a release", releaseOf(bench, second), committing(released), true, 200],
    ["at a choice", choose(bench, n, pool(0)), inserted(chosen), false, 200],
    ["at the commit of a choice", choose(bench, n, pool(1)), committing(chosen), true, 200],
  ] as readonly (readonly [string, AskOf, Parameters<typeof trap>[2] & object, boolean, number])[]) {
    const own = (side: Side) => (typeof ask === "function" ? ask(side) : ask);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    const elsewhere = `what is cut off ${word}, on the other side`;
    await compare.alone(elsewhere, "typescript", own("typescript"), "front", isStored ? status : 500);
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, own("native")).then(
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
    const title = `what was cut off ${word}, asked for again`;
    if (word.endsWith("choice")) {
      // A choice has no receipt: whoever made it is told that it stands.
      const made = await compare.same(title, isStored ? 409 : 200, ask);
      says(bench, title, made, isStored ? '"actualRevision":2' : '"revision":1');
    } else await again(bench, title, status, ask, await compare.same(title, status, ask));
  }
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.setAsideCrowded;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const all = async (name: string, asks: readonly Ask[]) => {
    // The TypeScript API answers that it failed where nothing is free.
    const answers = await atOnce(bench, name, [200, 201, 400, 409, 500], asks);
    return answers.filter(({ status }) => status < 300);
  };
  const many = (ask: () => Ask) => Array.from({ length: crowd }, ask);
  const holds = (more = "") =>
    count(bench, `event_store_events WHERE event_type = '${placed}' AND payload ->> 'itemId' = '${item(n)}' ${more}`);
  const one = place(bench, n, aside(1));
  const told = await all(
    "one hold many times",
    many(() => one),
  );
  must("one hold many times", await holds(), 1);
  must("one hold many times: answers", new Set(told.map(({ text }) => text)).size, 1);

  // There are eight, one of them is kept, and each asks for two.
  const some = await all(
    "many holds of few",
    many(() => place(bench, n, aside(2))),
  );
  must("many holds of few", (await holds()) - 1, some.length);
  compare.note("many holds of few", some.length > 0 && some.length < 4 ? null : `${some.length} of them`);

  const [{ id } = { id: "hld_none" }] = told.map(({ text }) => JSON.parse(text) as Kept);
  const away = await all(
    "one hold that many let go",
    many(() => release(bench, id)),
  );
  must("one hold that many let go", away.length, 1);
  const gone = `event_store_events WHERE stream_id = 'inventory.hold-${id}' AND event_type = '${released}'`;
  must("one hold that many let go: events", await count(bench, gone), 1);

  for (const revision of [0, 1]) {
    const first = await all(
      "one choice of many",
      many(() => choose(bench, n, pool(revision))),
    );
    must("one choice of many", first.length, 1);
    must(
      "one choice of many: events",
      await count(bench, `event_store_events WHERE stream_id = '${choicesOf(n)}'`),
      revision + 1,
    );
  }
}

import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { holding, trap, until } from "./collections-failures";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { again, shown } from "./inventory-adjustments";
import { count, finished, says } from "./inventory-locations";
import { restock } from "./inventory-reads";
import { stockEvents } from "./inventory-receipts";
import { contextOf, decide, event, stock, stockUp } from "./inventory-stock";
import { item } from "./inventory-words";

const pending = "inventory.restock-decision.pending";
const recorded = "inventory.restock-decision.recorded";
const adjusted = "inventory.item.adjusted";

/** What a seller says of a card that came back. None of it may be logged. */
export const unlogged = ["Rosewood bent it", "corner of it"] as const;
const [bent] = unlogged;

const named = (n: number) => `4c1d7e92-5a6b-4f3c-9b18-${String(n).padStart(12, "0")}`;
let last = 0;
const next = () => named((last += 1));

type Body = Readonly<Record<string, unknown>>;
type Sent = Readonly<{ attempt?: string; caller?: CallerName }>;
type Door = "front" | "back";

const decisionId = (n: number) => id("rstk", n);
const streamOf = (n: number) => `inventory.restock-decision-${decisionId(n)}`;
const then = "2026-12-20T10:00:00.000Z";

const answer = (outcome: unknown = "restocked", rest: Body = {}): Body => ({ expectedVersion: 1, outcome, ...rest });
const writeOff = (rest: Body = {}) => answer("written-off", rest);
const say = ({ at }: Bench, n: number | string, body: unknown, { attempt = next(), caller = "owner" }: Sent = {}) =>
  at(`${restock}/${typeof n === "string" ? n : decisionId(n)}/decision`, caller, {
    method: "POST",
    body,
    headers: { "Inventory-Mutation-Attempt": attempt },
  });

const notAccepted = "inventory_mutation_refused";
const nobody = "Restock decision not found.";
const isDecided = "Restock decision conflicts with its recorded result.";
const isAnother = "Restock decision version conflicts with the current decision.";
const unread = "Restock decision history is unavailable; reconciliation is required.";
const conflicts = "conflicts with its accepted intent";

/** The decisions of each phase, by the item that came back. An order is that of the decision, or another's. */
type Pending = Readonly<{ of: number; quantity?: number; order?: number; account?: string; toldBy?: string }>;
const range = (from: number, to: number, one: Pending) =>
  Object.fromEntries(Array.from({ length: to - from + 1 }, (_, n) => [from + n, one]));
const pendingOf: Readonly<Record<number, Pending>> = {
  ...range(1, 9, { of: stock.back, quantity: 2 }),
  10: { of: stock.back, order: 1 },
  11: { of: stock.back, toldBy: accounts.platform },
  21: { of: stock.ofStranger, account: accounts.stranger },
  22: { of: stock.ofStranger },
  23: { of: stock.backGone },
  24: { of: stock.backUntold },
  25: { of: stock.oddChange },
  26: { of: stock.tooMuchHeld },
  27: { of: stock.backCertified },
  28: { of: stock.back },
  29: { of: stock.back },
  33: { of: stock.backByHand },
  34: { of: stock.backByHand },
  35: { of: stock.backPartly },
  36: { of: stock.backFull },
  ...range(31, 32, { of: stock.back }),
  ...range(41, 46, { of: stock.backDecided }),
  ...range(51, 56, { of: stock.backHeld }),
  ...range(61, 66, { of: stock.backCut }),
  ...range(71, 90, { of: stock.backCrowded, quantity: 1 }),
};

const told = new WeakSet<Bench>();

/** Stores what waits for a seller's decision on both sides, once. */
async function cameBack(bench: Bench) {
  await stockUp(bench);
  if (told.has(bench)) return;
  told.add(bench);
  for (const side of sides) {
    const store = createPostgresEventStore({ pool: bench.databases.on(side, "inventory") });
    for (const [n, { of, quantity = 1, order, account = accounts.owner, toldBy = account }] of Object.entries(
      pendingOf,
    )) {
      const orderId = id("ord", 400 + (order ?? Number(n)));
      const payload = {
        decisionId: decisionId(Number(n)),
        accountId: account,
        orderId,
        itemId: item(of),
        quantity,
        source: "shipment-returned",
        sourceRef: { orderId, reservationRequestId: id("irr", 400 + Number(n)) },
        shipmentId: id("shp", 400 + Number(n)),
        returnReason: null,
        pendingAt: then,
      };
      const events = [event(pending, payload)];
      const context = contextOf(toldBy);
      await store.appendToStream({ streamId: streamOf(Number(n)), expectedVersion: "no_stream", events, context });
    }
  }
  await bench.sync();
}

const everywhere = async ({ databases }: Bench, sql: string) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql);
};

/** Decides the same on both sides, and looks at what is told of it. */
async function made(bench: Bench, name: string, ask: Ask, door: Door = "front") {
  const answers = await bench.compare.same(name, 200, ask, { door });
  for (const word of ['"status":"recorded"', '"version":2']) says(bench, name, answers, word);
  return answers;
}

export async function refused(bench: Bench) {
  await cameBack(bench);
  const { compare } = bench;
  await everywhere(bench, `DELETE FROM event_store_events WHERE stream_id = '${stockEvents(stock.backGone)}'`);
  const before = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  for (const [name, ask, word] of [
    ["in a body that is no JSON", say(bench, 1, "{"), notAccepted],
    ["in no body", say(bench, 1, ""), notAccepted],
    ["in a list", say(bench, 1, []), notAccepted],
    ["with a field nobody knows", say(bench, 1, answer("restocked", { accountId: accounts.owner })), notAccepted],
    ["without a version", say(bench, 1, { outcome: "restocked" }), notAccepted],
    ["of a version that is a text", say(bench, 1, answer("restocked", { expectedVersion: "1" })), notAccepted],
    ["of no version", say(bench, 1, answer("restocked", { expectedVersion: 0 })), notAccepted],
    ["of half a version", say(bench, 1, answer("restocked", { expectedVersion: 1.5 })), notAccepted],
    ["without an outcome", say(bench, 1, { expectedVersion: 1 }), notAccepted],
    ["of another outcome", say(bench, 1, answer("kept")), notAccepted],
    ["with a note that is a number", say(bench, 1, writeOff({ damageNote: 5 })), notAccepted],
    ["without a name", say(bench, 1, answer(), { attempt: "" }), notAccepted],
    ["of nothing", say(bench, "rstk_nobody", answer()), nobody],
    ["of something odd", say(bench, "%20", answer()), nobody],
    ["of what came back to another", say(bench, 21, answer()), nobody],
    ["of a version that is to come", say(bench, 1, answer("restocked", { expectedVersion: 2 })), isAnother],
    ["of an item of another", say(bench, 22, answer()), unread],
    ["of an item of another, to write it off", say(bench, 22, writeOff()), unread],
    ["of an item without its events", say(bench, 23, answer()), unread],
    ["of an item some of which came back from nowhere", say(bench, 24, writeOff()), unread],
    ["of an item some of which came back from half an order", say(bench, 35, answer()), unread],
    ["of an item that has the most there can be", say(bench, 36, answer()), "Inventory mutation quantity is invalid."],
    ["of an item with a change nobody can read", say(bench, 25, answer()), unread],
    ["of an item that keeps more than there is", say(bench, 26, answer()), "history is unavailable"],
    ["of a card another item has in stock", say(bench, 27, answer()), "is already in your inventory."],
  ] as const) {
    const title = `a decision ${name}`;
    says(bench, title, await compare.same(title, 400, ask), word);
  }
  await compare.same("a note that cannot be stored", 500, say(bench, 1, writeOff({ damageNote: "a\u0000b" })));
  const half = JSON.stringify(writeOff({ damageNote: bent })).replace(bent, "\\ud800");
  const { text } = await compare.alone("a note of half a character", "native", say(bench, 1, half), "front", 400);
  compare.note("a note of half a character", text.includes(notAccepted) ? null : `says ${text}`);
  const after = [await count(bench), await count(bench, "inventory_mutation_attempts")];
  compare.note("refused decisions", String(after) === String(before) ? null : `stored ${after}, not ${before}`);
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const who = { caller: name as CallerName };
    const turned = refusal(caller, "inventory.manage");
    for (const [what, body] of [
      ["a decision", answer()],
      ["a decision of nothing that is known", "{"],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? 400, say(bench, "rstk_nobody", body, who));
  }
}

export async function recordedOnce(bench: Bench) {
  await cameBack(bench);
  const { compare, at } = bench;
  const odd = "\u00e9\u{1f0a1}\u2028<&>'\"\\ %25 \r\n\t.";
  for (const [n, name, body, door] of [
    [1, "to put it back", answer(), "front"],
    [2, "to write it off", writeOff({ damageNote: ` ${bent}\u00a0` }), "front"],
    [3, "to put it back, at the host behind", answer("restocked", { damageNote: null }), "back"],
    [4, "to write it off, at the host behind", writeOff(), "back"],
    [5, "to put it back with odd words", answer("restocked", { damageNote: odd }), "front"],
    [6, "to write it off with no words", writeOff({ damageNote: " \t" }), "front"],
    [11, "of what a workflow told", answer(), "front"],
    [33, "to put it back beside what a seller did", answer(), "front"],
    [34, "to write it off beside what a seller did", writeOff(), "back"],
    [36, "to write off what is too much", writeOff(), "front"],
  ] as const) {
    const title = `a decision ${name}`;
    const ask = say(bench, n, body);
    await again(bench, title, 200, ask, await made(bench, title, ask, door));
    for (const outcome of ["restocked", "written-off"]) {
      const twice = `${title}, and then ${outcome}`;
      says(bench, twice, await compare.same(twice, 400, say(bench, n, answer(outcome))), isDecided);
      const known = answer(outcome, { expectedVersion: 2 });
      says(bench, twice, await compare.same(`${twice}, knowing it`, 400, say(bench, n, known)), isDecided);
    }
  }
  // Two, two, two and one were put back, and three were there.
  await shown(bench, "the item that came back", stock.back, 10);

  const first = next();
  const kept = await made(
    bench,
    "a decision in a fraction",
    say(bench, 7, JSON.stringify(writeOff({ expectedVersion: 987, damageNote: bent })).replace("987", "1.0"), {
      attempt: first,
    }),
  );
  for (const door of ["front", "back"] as const) {
    const same = { attempt: first };
    for (const [name, ask, word] of [
      ["the other way", say(bench, 7, answer("restocked", { damageNote: bent }), same), conflicts],
      ["with other words", say(bench, 7, writeOff({ damageNote: "x" }), same), conflicts],
      ["without its words", say(bench, 7, writeOff(), same), conflicts],
      ["of another version", say(bench, 7, writeOff({ expectedVersion: 2, damageNote: bent }), same), conflicts],
      ["of something else", say(bench, 8, writeOff({ damageNote: bent }), same), conflicts],
      [
        "by a colleague",
        say(bench, 7, writeOff({ damageNote: bent }), { ...same, caller: "manager" }),
        "Inventory mutation is not authorized.",
      ],
    ] as const) {
      const title = `the same attempt to decide ${name}, ${door}`;
      says(bench, title, await compare.same(title, 400, ask, { door }), word);
    }
    const spaced = say(bench, 7, writeOff({ damageNote: `${bent} ` }), same);
    await again(bench, `the same decision in other words, ${door}`, 200, spaced, kept);
  }

  const twice = "more of an order that came back already";
  for (const body of [answer(), writeOff()])
    says(bench, twice, await compare.same(twice, 400, say(bench, 10, body)), unread);
  await everywhere(
    bench,
    `INSERT INTO inventory_item_adjustment_idempotency
        (idempotency_key, account_id, item_id, command_fingerprint, claim_generation, status, created_at)
      VALUES ('restock-decision:${decisionId(8)}:restocked', '${accounts.owner}', '${item(stock.back)}', 'x', 'x',
        'in_progress', '${then}')`,
  );
  const old = "what was put back under a key of its own";
  says(bench, old, await compare.same(old, 400, say(bench, 8, writeOff())), unread);
  await everywhere(
    bench,
    "DELETE FROM inventory_item_adjustment_idempotency WHERE idempotency_key LIKE 'restock-decision:%'",
  );
  await made(bench, "what has no such key", say(bench, 8, writeOff()));
  await bench.sync();
  await compare.same("what is still to decide", 200, at(`${restock}?limit=100`, "owner"));
  await align(bench, "inventory");
}

/** What was told of something that came back decides nothing where it does not hold together. */
export async function damaged(bench: Bench) {
  await cameBack(bench);
  const { compare } = bench;
  const [open, closed] = [28, 29];
  await made(bench, "a decision before the damage", say(bench, closed, writeOff({ damageNote: bent })));
  const events = `event_store_events WHERE stream_id IN ('${streamOf(open)}', '${streamOf(closed)}')`;
  await everywhere(bench, `CREATE TABLE returns_as_they_were AS SELECT * FROM ${events}`);
  const payload = (path: string, value: string) => `payload = jsonb_set(payload, '{${path}}', '${value}')`;
  const cases = async (n: number, version: number, changes: readonly (readonly [string, string, string])[]) => {
    for (const [name, set, word] of changes) {
      await everywhere(
        bench,
        `UPDATE event_store_events SET ${set} WHERE stream_id = '${streamOf(n)}' AND stream_version = ${version}`,
      );
      for (const door of ["front", "back"] as const) {
        const title = `a decision after event ${version} ${name}, ${door}`;
        says(bench, title, await compare.same(title, 400, say(bench, n, writeOff()), { door }), word);
      }
      await everywhere(
        bench,
        `DELETE FROM ${events}; INSERT INTO event_store_events SELECT * FROM returns_as_they_were`,
      );
    }
  };
  await cases(open, 1, [
    ["of another tenant", "tenant_id = 'tnt_other'", nobody],
    ["for nobody", "for_account_id = 'usr_1'", unread],
    ["of another account", payload("accountId", `"${accounts.stranger}"`), nobody],
    ["of another decision", payload("decisionId", '"rstk_1"'), unread],
    ["of another kind", `event_type = '${recorded}'`, unread],
    ["that says more", payload("more", "1"), unread],
    ["of nothing", payload("quantity", "0"), unread],
    ["of a text of it", payload("quantity", '"1"'), unread],
    ["of half of it", payload("quantity", "1.5"), unread],
    ["from elsewhere", payload("source", '"found"'), unread],
    ["of no order", payload("orderId", '" "'), unread],
    ["of another order", payload("orderId", '"ord_1"'), unread],
    ["of an order that says more", payload("sourceRef,more", "1"), unread],
    ["of no request", "payload = payload #- '{sourceRef,reservationRequestId}'", unread],
    ["of no item", payload("itemId", '""'), unread],
    ["of a shipment that is a number", payload("shipmentId", "1"), unread],
    ["without a shipment", "payload = payload - 'shipmentId'", unread],
    ["at no moment", payload("pendingAt", '"yesterday"'), unread],
    ["on a day alone", payload("pendingAt", '"2026-12-20"'), unread],
    ["on a day there is not", payload("pendingAt", '"2026-02-30T10:00:00Z"'), unread],
    ["at the end of a day", payload("pendingAt", '"2026-12-20T24:00:00Z"'), unread],
    ["after a gap", "stream_version = 2", nobody],
  ]);
  await cases(closed, 2, [
    ["as it was", payload("quantity", "1"), isDecided],
    ["of another tenant", "tenant_id = 'tnt_other'", unread],
    ["for another", `for_account_id = '${accounts.stranger}'`, unread],
    ["of another kind", `event_type = '${pending}'`, unread],
    ["that says more", payload("more", "1"), unread],
    ["of more", payload("quantity", "2"), unread],
    ["of another outcome", payload("outcome", '"restocked"'), unread],
    ["for another reason", payload("reason", '"return-restocked"'), unread],
    ["of another request", payload("sourceRef,reservationRequestId", '"irr_1"'), unread],
    ["with a note that is a number", payload("damageNote", "1"), unread],
    ["at no moment", payload("decidedAt", "null"), unread],
    ["after a gap", "stream_version = 3", unread],
  ]);
  await everywhere(bench, "DROP TABLE returns_as_they_were");
  const head = (by: number) =>
    everywhere(
      bench,
      `UPDATE event_store_streams SET current_version = current_version + ${by} WHERE stream_id = '${streamOf(open)}'`,
    );
  await head(1);
  const cut = "a decision after what is cut off";
  says(bench, cut, await compare.same(cut, 400, say(bench, open, writeOff())), unread);
  await head(-1);
  await made(bench, "a decision after all is as it was", say(bench, open, writeOff()));
  await align(bench, "inventory");
}

/** Requests of Marketplace's that rest on the stock are settled before any of it goes back. */
export async function decided(bench: Bench) {
  await cameBack(bench);
  const { compare, databases } = bench;
  const n = stock.backDecided;
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, n, request)));
  const outcome = async (request: string, wanted: string | undefined) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === wanted ? null : `is ${rows[0]?.status}`);
    }
  };
  await made(bench, "a decision before any request", say(bench, 41, answer()));
  for (const [of, door] of [
    [42, "front"],
    [43, "back"],
  ] as const) {
    const request = `a request before a decision, ${door}`;
    for (const open of await both(request)) await open();
    await made(bench, `a decision after a request, ${door}`, say(bench, of, answer()), door);
    await outcome(request, "ABORTED");
  }
  const lost = "a request nobody can say the end of, before a decision";
  const opening = await both(lost);
  const [first, off] = [say(bench, 44, answer()), say(bench, 45, writeOff())];
  await compare.same(`a decision after ${lost}`, 409, first);
  // The stock stays as it is.
  await made(bench, `what is written off after ${lost}`, off);
  for (const open of opening) await open();
  await made(bench, "a decision once the request was found", first);
  await outcome(lost, "ABORTED");
  await align(bench, "inventory");
}

export async function heldUp(bench: Bench) {
  await cameBack(bench);
  const { compare, databases } = bench;
  const n = stock.backHeld;
  const settled = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`owner_stream:${stockEvents(n)}`]);
  const receipts = (client: PgPoolClient) =>
    client.query("LOCK TABLE inventory_mutation_attempts IN ACCESS EXCLUSIVE MODE");
  for (const [of, name, hold] of [
    [51, "an item somebody settles", settled],
    [52, "a receipt that is held", receipts],
  ] as const) {
    const title = `a decision with ${name}`;
    const ask = say(bench, of, answer());
    // Which of its two clocks is first decides what the TypeScript API tells.
    const late = async () => {
      const { text } = await compare.alone(title, "native", ask, "front", 409);
      compare.note(`${title}, for long`, text.includes('"code":"conflict"') ? null : `says ${text}`);
    };
    await blocking(bench, hold, late, "inventory");
    await blocking(
      bench,
      hold,
      async (free) => {
        const asked = made(bench, `${title}, for a moment`, ask);
        await waiting(bench, "inventory");
        await free();
        await asked;
      },
      "inventory",
    );
    await align(bench, "inventory");
  }

  // Somebody else is first.
  const first =
    (streamId: string, version: number, type: string, payload: Body) => (client: PgPoolClient, side: Side) =>
      createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStreamsInTransaction(client, [
        { streamId, expectedVersion: version, context: contextOf(accounts.owner), events: [event(type, payload)] },
      ]);
  const orderId = id("ord", 453);
  const another = {
    decisionId: decisionId(53),
    accountId: accounts.owner,
    orderId,
    itemId: item(n),
    quantity: 1,
    outcome: "written-off",
    reason: "written-off",
    sourceRef: { orderId, reservationRequestId: id("irr", 453) },
    damageNote: null,
    decidedAt: then,
  };
  for (const [title, status, ask, hold, word] of [
    [
      "a decision somebody else makes first",
      409,
      say(bench, 53, writeOff()),
      first(streamOf(53), 1, recorded, another),
      '"code":"conflict"',
    ],
    [
      "a decision of an item somebody else changes first",
      409,
      say(bench, 54, answer()),
      first(stockEvents(n), 3, adjusted, { itemId: item(n), quantityDelta: 1, reason: "Counted" }),
      '"code":"conflict"',
    ],
  ] as const) {
    await blocking(
      bench,
      hold,
      async (free) => {
        const asked = compare.same(title, status, ask);
        await waiting(bench, "inventory");
        await free();
        says(bench, title, await asked, word);
      },
      "inventory",
    );
    await align(bench, "inventory");
  }
  await made(bench, "a decision of an item somebody else changed", say(bench, 54, answer()));
  const late = "a decision somebody else made";
  says(bench, late, await compare.same(late, 400, say(bench, 53, writeOff())), isDecided);
}

/** The host dies before or while a decision is committed, and it is asked for again. */
export async function failures(bench: Bench) {
  await cameBack(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  for (const [of, word, body, write, isStored] of [
    [61, "at the stock", answer(), inserted(adjusted), false],
    [62, "at a receipt", answer(), finished, false],
    [63, "at the decision", answer(), inserted(recorded), false],
    [64, "at its commit", answer(), committing(recorded), true],
    [65, "at the commit of what is written off", writeOff(), committing(recorded), true],
  ] as const) {
    const ask = say(bench, of, body);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    const elsewhere = `a decision that is cut off ${word}, on the other side`;
    await compare.alone(elsewhere, "typescript", ask, "front", isStored ? 200 : 500);
    await cutOff(bench, `a decision ${word}`, ask);
    for (const drop of undo) await drop();
    await align(bench, "inventory");
    await bench.restart();
    const title = `a decision that was cut off ${word}, asked for again`;
    await again(bench, title, 200, ask, await made(bench, title, ask));
  }
}

/** Kills the native host while it is held at a write, and waits until nothing of it is left. */
export async function cutOff(bench: Bench, word: string, ask: Ask) {
  // A host that is killed does not send what it traced last.
  await bench.restart();
  const native = bench.databases.on("native", "inventory");
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, ask).then(
      (told) => `answered ${told.status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    bench.compare.note(`the caller of the host that died: ${word}`, await answer);
  });
  await until("the end of the write", async () => {
    const { rows } = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return rows[0]?.busy === false;
  });
}

const crowd = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  await cameBack(bench);
  const { compare } = bench;
  const n = stock.backCrowded;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const all = async (name: string, asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, [200, 400, 409], asks);
    return answers.filter(({ status }) => status === 200);
  };
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowd }, (_, n) => ask(n));
  const back = (more = "") =>
    count(bench, `event_store_events WHERE stream_id = '${stockEvents(n)}' AND event_type = '${adjusted}' ${more}`);
  const decisions = (of: number) =>
    count(bench, `event_store_events WHERE stream_id = '${streamOf(of)}' AND event_type = '${recorded}'`);

  const one = say(bench, 71, answer());
  const name = "one decision many times";
  const told = await all(
    name,
    many(() => one),
  );
  must(`${name}: decisions`, await decisions(71), 1);
  must(`${name}: stock`, await back(), 1);
  must(`${name}: answers`, new Set(told.map(({ text }) => text)).size, 1);

  const either = "many decisions of the same";
  const won = await all(
    either,
    many((of) => say(bench, 72, of % 3 ? answer() : writeOff())),
  );
  must(`${either}: made`, won.length, 1);
  must(`${either}: decisions`, await decisions(72), 1);
  must(
    `${either}: stock`,
    await back(),
    1 +
      (await count(
        bench,
        `event_store_events WHERE stream_id = '${streamOf(72)}' AND payload ->> 'outcome' = 'restocked'`,
      )),
  );

  const several = "decisions of one item";
  const before = await back();
  const made = await all(
    several,
    many((of) => say(bench, 73 + of, answer())),
  );
  must(`${several}: stock`, (await back()) - before, made.length);
  compare.note(several, made.length > 0 ? null : "nobody was first");
}

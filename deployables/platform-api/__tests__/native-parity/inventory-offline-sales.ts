import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { atOnce, type Bench } from "./bench";
import { accounts, refusal, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { align, blocking, committing, inserted, waiting } from "./identity-attempts";
import { again, deciders, shown } from "./inventory-adjustments";
import { count, says } from "./inventory-locations";
import { single } from "./inventory-reads";
import { stockEvents } from "./inventory-receipts";
import { contextOf, decide, orderId, stock, stockUp } from "./inventory-stock";
import { item } from "./inventory-words";

const recorded = "inventory.item.offline-sale-recorded";
const collided = "inventory.hold-collision-recorded";
const released = "inventory.hold.released";
const keys = "inventory_item_adjustment_idempotency";

/** What a seller noted of a sale. None of it may be logged. */
export const unlogged = ["Sold to Maren", "Rosewood show"] as const;
const [buyer, show] = unlogged;

let last = 0;
const next = () => `sale-${(last += 1)}`;

type Body = Readonly<Record<string, unknown>>;
type Told = Readonly<{ version: number; appliedQuantity: number; refusedQuantity: number }>;

const sell = ({ at }: Bench, n: number, body: unknown, caller: CallerName = "owner") =>
  at(`${single(n)}/offline-sales`, caller, { method: "POST", body });
const of = (quantity: unknown, rest: Body = {}): Body => ({
  quantity,
  channel: "in-store",
  idempotencyKey: next(),
  ...rest,
});
/** A sale the orders give way to. */
const honored = (quantity: number, rest: Body = {}) =>
  of(quantity, { collisionMode: "honor-offline", confirmSellerCannotFulfill: true, ...rest });

const unconfirmed = "offline_sale_unconfirmed";
const maybe = "it may already be recorded";
const changing = "stock was still changing";
const otherwise = "with different details";

/** Sells of the same item on both sides, and notes the version it is told and how much is gone. */
async function soldTo(
  bench: Bench,
  name: string,
  ask: Ask,
  version: number,
  applied: number,
  door: "front" | "back" = "front",
) {
  const answers = await bench.compare.same(name, 200, ask, { door });
  if (answers.native.status !== 200) return answers;
  const told = answers.native.json<Told>();
  const isRight = told.version === version && told.appliedQuantity === applied;
  const is = `${told.appliedQuantity} at ${told.version}`;
  bench.compare.note(name, isRight ? null : `sold ${is}, not ${applied} at ${version}`);
  return answers;
}

const everywhere = async ({ databases }: Bench, sql: string) => {
  for (const side of sides) await databases.on(side, "inventory").query(sql);
};

export async function refused(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const before = [await count(bench), await count(bench, keys)];
  const invalid = "validation_failed";
  const field = "unsupported field: ";
  const quantity = "positive whole-number quantity";
  const price = "canonical per-unit amount";
  const channel = "in-store, card-show, or other channel";
  const unreadable = "Inventory stock history is unavailable";
  const tooMany = "quantity is invalid";
  const n = stock.sold;
  for (const [name, of_, body, word] of [
    ["a list", n, [], "must be an object"],
    ["null", n, "null", "must be an object"],
    ["a text", n, '"x"', "must be an object"],
    ["nothing", n, {}, quantity],
    ["a field nobody knows", n, of(0, { accountId: accounts.owner }), `${field}accountId.`],
    ["the first of the fields nobody knows", n, { ...of(1), b: 1, a: 1 }, `${field}b.`],
    ["a field that is a number", n, { ...of(1), b: 1, "10": 1, "9": 1 }, `${field}9.`],
    ["none", n, of(0, { salePriceAmount: 1 }), quantity],
    ["less than none", n, of(-1), quantity],
    ["half a card", n, of(1.5), quantity],
    ["a number that is a text", n, of("1"), quantity],
    ["no number", n, of(null), quantity],
    ["a price that is a number", n, of(1, { salePriceAmount: 1.5, channel: "x" }), price],
    ["a price without cents", n, of(1, { salePriceAmount: "1" }), price],
    ["a price with a zero before it", n, of(1, { salePriceAmount: "01.50" }), price],
    ["a price below nothing", n, of(1, { salePriceAmount: "-1.50" }), price],
    ["a price with a space", n, of(1, { salePriceAmount: " 1.50" }), price],
    ["a price nobody can count", n, of(1, { salePriceAmount: "99999999999999999.00" }), price],
    ["an empty price", n, of(1, { salePriceAmount: "" }), price],
    ["no channel", n, of(1, { channel: undefined, note: 1 }), channel],
    ["a channel that has its own sales", n, of(1, { channel: "tcgplayer" }), channel],
    ["a note that is no text", n, of(1, { note: 1, collisionMode: 1 }), "note must be text"],
    ["a choice nobody knows", n, of(1, { collisionMode: "both", idempotencyKey: "" }), "collision mode is invalid"],
    ["no key", n, of(1, { idempotencyKey: undefined }), "key is required"],
    ["a key that is a number", n, of(1, { idempotencyKey: 1 }), "key is required"],
    ["a key of spaces", n, of(1, { idempotencyKey: " \u00a0\ufeff" }), "key is required"],
    ["a key that is too long", n, of(1, { idempotencyKey: "\u{1f0cf}".repeat(101) }), "200 characters or fewer"],
    ["a key with a control", n, of(1, { idempotencyKey: "a\u0085b" }), "cannot be used"],
    ["a key with a null", n, of(1, { idempotencyKey: "a\u0000b" }), "cannot be used"],
    ["a promise that is a text", n, of(1, { confirmSellerCannotFulfill: "true" }), "must be a boolean"],
    ["a promise that is null", n, of(1, { confirmSellerCannotFulfill: null }), "must be a boolean"],
    [
      "one nobody confirmed",
      n,
      honored(1, { confirmSellerCannotFulfill: undefined }),
      "honor_offline_confirmation_required",
    ],
    ["more than there is", n, of(31), "cannot fall below zero"],
    ["as many as an item holds at most", n, of(2_147_483_647), "cannot fall below zero"],
    ["more than any item holds", n, of(2_147_483_648), tooMany],
    ["more than any item holds, whatever orders need", 999, honored(2_147_483_648), tooMany],
    ["more than can be counted", n, of(1e300), tooMany],
    ["more than there is, whatever orders need", n, honored(31), "cannot fall below zero"],
    ["an item nobody has", 999, of(1), "Inventory item not found."],
    ["an item of another", stock.ofStranger, of(1), "Inventory item not found."],
    ["an item with a hold nobody can read", stock.oddHold, of(1), unreadable],
    ["an item with a change nobody can read", stock.oddChange, of(1), unreadable],
    ["an item that keeps more than there is", stock.tooMuchHeld, of(1), unreadable],
    ["what a seller set aside", stock.soldPromised, honored(10), "Honor offline cannot displace"],
    ["what was let go before", stock.letGo, honored(1), "Only confirmed inventory reservations can be released."],
  ] as readonly (readonly [string, number, unknown, string])[]) {
    const title = `a sale of ${name}`;
    const answers = await compare.same(title, 400, sell(bench, of_, body));
    says(bench, title, answers, word);
    if (!word.includes("_")) says(bench, title, answers, invalid);
  }
  // Only the native host refuses these.
  for (const [name, body, word] of [
    ["in a body that is no JSON", "{", "must be JSON"],
    ["in no body", "", "must be JSON"],
    ["for half a character", JSON.stringify(of(1, { note: "x" })).replace("x", "\\ud800"), "must be JSON"],
  ] as const) {
    const title = `a sale ${name}`;
    const { text } = await compare.alone(title, "native", sell(bench, n, body), "front", 400);
    compare.note(title, text.includes(word) ? null : `says ${text}`);
  }
  const unstorable = "a sale with a note that cannot be stored";
  const noted = await compare.same(unstorable, 503, sell(bench, n, of(1, { note: `${buyer}\u0000` })));
  says(bench, unstorable, noted, unconfirmed);
  says(bench, unstorable, noted, maybe);
  const kept = [await count(bench), await count(bench, keys)];
  compare.note("refused sales", String(kept) === String(before) ? null : `stored ${kept}, not ${before}`);
  await align(bench, "inventory");
}

export async function callers(bench: Bench) {
  for (const [name, caller] of Object.entries(bench.fixture.callers)) {
    const turned = refusal(caller, "inventory.manage");
    for (const [what, status, body] of [
      ["a sale", 400, of(1)],
      ["nothing that is known", 400, []],
      ["a sale over orders", deciders.has(name) ? 400 : 403, honored(1)],
      ["a sale nobody confirmed", deciders.has(name) ? 400 : 403, honored(1, { confirmSellerCannotFulfill: false })],
      ["a fault before who may do it", 400, honored(1, { quantity: 0 })],
    ] as const)
      await bench.compare.same(`${what} by ${name}`, turned ?? status, sell(bench, 999, body, name as CallerName));
  }
}

export async function sold(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.sold;
  let version = 1;
  const odd = "\u00e9\u{1f0a1}\u2028<&>'\"\\ %25 \r\n\t.";
  let left = 30;
  for (const [name, body] of [
    ["one", of(1)],
    ["one for a price", of(1, { salePriceAmount: "12.50", channel: "card-show", note: ` ${show}\u00a0` })],
    ["one for nothing", of(1, { salePriceAmount: "0.00", channel: "other", note: null })],
    ["one of which little is said", of(1, { salePriceAmount: null, note: " ", collisionMode: null })],
    ["several", of(3, { salePriceAmount: "999999.99", collisionMode: "protect-orders" })],
    ["one that is written as a fraction", JSON.stringify(of(9)).replace(":9", ":1.0")],
    ["one with odd words", of(1, { note: odd })],
    ["one with an odd key", of(1, { idempotencyKey: ` \u{1f0cf}/?#%25'"\\ ${"k".repeat(180)} ` })],
    ["one that meets no order", honored(1, { note: buyer })],
    ["one that keeps the orders, for sure", of(1, { confirmSellerCannotFulfill: true })],
  ] as const) {
    const ask = sell(bench, n, body);
    const quantity = typeof body === "string" ? 1 : Number(body.quantity);
    version += 2;
    left -= quantity;
    const title = `a sale of ${name}`;
    const answers = await soldTo(bench, title, ask, version, quantity, version % 3 === 0 ? "back" : "front");
    await again(bench, title, 200, ask, answers);
  }

  const key = "one form";
  const body = of(2, { salePriceAmount: "3.00", note: "x", idempotencyKey: key });
  version += 2;
  left -= 2;
  const first = await soldTo(bench, "a sale with a key", sell(bench, n, body), version, 2);
  for (const door of ["front", "back"] as const) {
    const spaced = { ...body, idempotencyKey: ` ${key}\t`, note: " x\n" };
    const title = `the same sale in other words, ${door}`;
    await soldTo(bench, title, sell(bench, n, spaced), version, 2, door);
    for (const [name, ask] of [
      ["for more", sell(bench, n, { ...body, quantity: 3 })],
      ["at another price", sell(bench, n, { ...body, salePriceAmount: "3.01" })],
      ["at no price", sell(bench, n, { ...body, salePriceAmount: null })],
      ["elsewhere", sell(bench, n, { ...body, channel: "other" })],
      ["without its note", sell(bench, n, { ...body, note: null })],
      ["over orders", sell(bench, n, { ...honored(2), ...body, collisionMode: "honor-offline" })],
      ["of another item", sell(bench, stock.soldHeld, body)],
      ["of an item nobody has", sell(bench, 999, body)],
      ["by a stranger", sell(bench, stock.ofStranger, body, "stranger")],
    ] as const) {
      const other = `the same key ${name}, ${door}`;
      const answers = await compare.same(other, 503, ask, { door });
      says(bench, other, answers, otherwise);
      says(bench, other, answers, unconfirmed);
    }
    const tooLarge = `the same key for more than any item holds, ${door}`;
    const large = sell(bench, n, { ...body, quantity: 2_147_483_648 });
    says(bench, tooLarge, await compare.same(tooLarge, 400, large, { door }), "quantity is invalid");
    // Who works for the seller changes nothing: the key is the form's.
    const colleague = `the same sale by a colleague, ${door}`;
    await soldTo(bench, colleague, sell(bench, n, body, "manager"), version, 2, door);
  }
  await again(bench, "a sale with a key", 200, sell(bench, n, body), first);

  // A key that was refused is as good as new.
  const refusedKey = { idempotencyKey: "refused before" };
  const tooMany = "a sale of too many";
  const answers = await compare.same(tooMany, 400, sell(bench, n, of(31, refusedKey)));
  says(bench, tooMany, answers, "cannot fall below zero");
  await align(bench, "inventory");
  version += 2;
  left -= 1;
  await soldTo(bench, "a sale by a key that was refused", sell(bench, n, of(1, refusedKey)), version, 1);
  await shown(bench, "the item that was sold of", n, left);
}

export async function kept(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const n = stock.soldPromised;
  let version = 1;
  for (const [name, body, applied, word] of [
    ["what is free", of(1), 1, '"collision":null'],
    ["more than is free", of(5, { note: show, salePriceAmount: "2.00" }), 1, `"orderId":"${orderId(53)}"`],
    ["when nothing is free", of(1), 0, '"refusedQuantity":1'],
    ["over orders, and the newest gives way", honored(1), 1, '"releasedHoldQuantity":2'],
    ["of what that left", of(1), 1, '"collision":null'],
    ["over what is left of the orders", honored(4, { salePriceAmount: "7.00" }), 4, '"releasedHoldQuantity":4'],
    ["when only the seller's own is kept", of(1), 0, '"affectedOrders":[]'],
  ] as const) {
    const title = `a sale ${name}`;
    const ask = sell(bench, n, body, "manager");
    // The change of the stock and the sale, or only that somebody asked.
    version += applied > 0 ? 2 : 1;
    const answers = await soldTo(bench, title, ask, version, applied, version % 3 === 0 ? "back" : "front");
    says(bench, title, answers, word);
    await again(bench, title, 200, ask, answers);
  }
  const own = "a sale of what the seller set aside";
  says(bench, own, await compare.same(own, 400, sell(bench, n, honored(1))), "Honor offline cannot displace");
  await shown(bench, "the item whose orders gave way to sales", n, 2);

  await soldTo(bench, "a sale of all of it", sell(bench, stock.soldKept, honored(3)), 3, 3);
  const none = "a sale of an item that is sold out";
  says(bench, none, await compare.same(none, 400, sell(bench, stock.soldKept, of(1))), "cannot fall below zero");
  await align(bench, "inventory");
}

/** Requests of Marketplace's that rest on the stock are settled before a sale. */
export async function decided(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.soldDecided;
  const both = (request: string) => Promise.all(sides.map((side) => decide(bench, side, n, request)));
  const outcome = async (request: string) => {
    for (const side of sides) {
      const { rows } = await databases
        .on(side, "marketplace")
        .query<{ status: string }>("SELECT status FROM event_request_terminals WHERE request_id = $1", [request]);
      compare.note(`${request} of ${side}`, rows[0]?.status === "ABORTED" ? null : `is ${rows[0]?.status}`);
    }
  };
  let version = 1;
  for (const [request, door] of [
    ["a request before a sale", "front"],
    ["a request before a sale at the host behind", "back"],
  ] as const) {
    for (const open of await both(request)) await open();
    version += 2;
    await soldTo(bench, `a sale after ${request}`, sell(bench, n, of(1)), version, 1, door);
    await outcome(request);
  }
  const lost = "a request nobody can say the end of, before a sale";
  const opening = await both(lost);
  const ask = sell(bench, n, of(1));
  for (const door of ["front", "back"] as const) {
    const title = `a sale after ${lost}, ${door}`;
    const answers = await compare.same(title, 503, ask, { door });
    says(bench, title, answers, unconfirmed);
    says(bench, title, answers, changing);
  }
  for (const open of opening) await open();
  version += 2;
  await soldTo(bench, `a sale once ${lost}, was found`, ask, version, 1);
  await outcome(lost);
  await align(bench, "inventory");
}

/** What is kept of a sale is not what the sale came to. */
export async function damaged(bench: Bench) {
  await stockUp(bench);
  const { compare } = bench;
  const key = "a sale that is damaged";
  const ask = sell(bench, stock.soldBefore, of(1, { idempotencyKey: key }));
  const first = await soldTo(bench, key, ask, 3, 1);
  const row = `idempotency_key = '${key}'`;
  await everywhere(bench, `CREATE TABLE sale_as_it_was AS SELECT * FROM ${keys} WHERE ${row}`);
  const plan = (more: string) =>
    `result_collision = jsonb_build_object('mode', 'protect-orders', 'authorizedByRole', null, 'requestedQuantity', 1,
      'appliedQuantity', 1, 'refusedQuantity', 0, 'heldQuantity', 0, 'availableQuantity', 1, 'releasedHoldQuantity', 0,
      'affectedOrders', '[]'::jsonb) || '${more}'::jsonb`;
  for (const [name, set, word, isNativeAlone] of [
    ["of other details", "command_fingerprint = repeat('a', 64)", otherwise, false],
    ["with a plan that is a list", "result_collision = '[]'", maybe, false],
    ["with a plan of another choice", plan('{"mode": "both"}'), maybe, false],
    ["with a plan of half a card", plan('{"heldQuantity": "1"}'), maybe, false],
    // Whoever takes a key ends the sale in the same transaction, so nobody leaves one like this.
    [
      "that was never finished",
      "status = 'in_progress', result_item_id = NULL, result_version = NULL, result_collision = NULL, completed_at = NULL",
      maybe,
      true,
    ],
  ] as const) {
    await everywhere(bench, `UPDATE ${keys} SET ${set} WHERE ${row}`);
    const title = `a sale ${name}`;
    if (isNativeAlone) {
      const { text } = await compare.alone(title, "native", ask, "front", 503);
      compare.note(title, text.includes(word) ? null : `says ${text}`);
    } else {
      for (const door of ["front", "back"] as const)
        says(bench, `${title}, ${door}`, await compare.same(`${title}, ${door}`, 503, ask, { door }), word);
    }
    await everywhere(bench, `DELETE FROM ${keys} WHERE ${row}; INSERT INTO ${keys} SELECT * FROM sale_as_it_was`);
  }
  await everywhere(bench, "DROP TABLE sale_as_it_was");
  await again(bench, "a sale as it was", 200, ask, first);
}

export async function heldUp(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const n = stock.soldHeld;
  let version = 1;
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stockEvents(n)]);
  const settled = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`owner_stream:${stockEvents(n)}`]);
  const table = (client: PgPoolClient) => client.query(`LOCK TABLE ${keys} IN ACCESS EXCLUSIVE MODE`);
  for (const [name, hold] of [
    ["an item that is held", row],
    ["an item somebody settles", settled],
    ["keys that are held", table],
  ] as const) {
    const ask = sell(bench, n, of(1));
    const title = `a sale of ${name}`;
    await blocking(
      bench,
      hold,
      async () => {
        const { text } = await compare.alone(`${title}, for long`, "native", ask, "front", 503);
        compare.note(`${title}, for long`, text.includes(unconfirmed) ? null : `says ${text}`);
      },
      "inventory",
    );
    version += 2;
    await blocking(
      bench,
      hold,
      async (release) => {
        // The second of the two waits for the first one's key, and is told what that came to. Either may
        // be the first, so nothing is said of their headers.
        const asked = [compare.ask(ask), compare.ask(ask)];
        await waiting(bench, "inventory");
        await release();
        for (const both of await Promise.all(asked))
          for (const side of sides) {
            const { status, text } = both[side];
            const isRight = status === 200 && (JSON.parse(text) as Told).version === version;
            compare.note(`${title}, for a moment`, isRight ? null : `${side} says ${status} ${text}`);
          }
      },
      "inventory",
    );
    await soldTo(bench, `${title}, after all`, ask, version, 1);
    await align(bench, "inventory");
  }

  // Somebody else is first, and the sale is made of what there is then.
  const another = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "inventory") }).appendToStreamsInTransaction(client, [
      {
        streamId: stockEvents(n),
        expectedVersion: version,
        context: contextOf(accounts.owner),
        events: [
          {
            eventType: "inventory.item.adjusted",
            payload: { itemId: item(n), quantityDelta: 1, reason: "Counted" },
          } as never,
        ],
      },
    ]);
  await blocking(
    bench,
    another,
    async (release) => {
      const title = "a sale of an item somebody else changes first";
      const asked = soldTo(bench, title, sell(bench, n, of(1)), version + 3, 1);
      await waiting(bench, "inventory");
      await release();
      await asked;
    },
    "inventory",
  );
  await align(bench, "inventory");
}

/** The sale and what it came to, once all else of it is written. */
const ended: Caught = {
  table: keys,
  on: `BEFORE UPDATE ON ${keys}`,
  when: "NEW.status = 'completed'",
};
const begun: Caught = { table: keys, on: `BEFORE INSERT ON ${keys}`, when: "NEW.status = 'in_progress'" };

/** The host dies before or while a sale is committed, and the seller presses again. */
export async function failures(bench: Bench) {
  await stockUp(bench);
  const { compare, databases } = bench;
  const native = databases.on("native", "inventory");
  const versions: Record<number, number> = { [stock.soldCut]: 1, [stock.soldCutPromised]: 1 };
  for (const [word, n, body, write, isStored] of [
    ["at its key", stock.soldCut, of(1), begun, false],
    ["at its event", stock.soldCut, of(1), inserted(recorded), false],
    ["at its end", stock.soldCut, of(1), ended, false],
    ["at its commit", stock.soldCut, of(1), committing(recorded), true],
    ["between its parts", stock.soldCutPromised, honored(1), inserted(released), false],
    ["at the commit of all parts", stock.soldCutPromised, honored(2), committing(collided), true],
  ] as const) {
    const ask = sell(bench, n, body);
    const undo = [await trap(native, !isStored, write)];
    if (!isStored) undo.push(await trap(databases.on("typescript", "inventory"), true, write));
    const elsewhere = `a sale that is cut off ${word}, on the other side`;
    const { text } = await compare.alone(elsewhere, "typescript", ask, "front", isStored ? 200 : 503);
    if (!isStored) {
      compare.note(elsewhere, text.includes(maybe) ? null : `says ${text}`);
      const title = `a sale that fails ${word}`;
      const answer = await compare.alone(title, "native", ask, "front", 503);
      compare.note(title, answer.text === text ? null : `says ${answer.text}`);
    }
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask).then(
        (told) => `answered ${told.status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the seller whose sale was cut off ${word}`, await answer);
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
    versions[n]! += 2;
    const title = `a sale that was cut off ${word}`;
    const answers = await soldTo(bench, `${title}, pressed again`, ask, versions[n]!, Number(body.quantity));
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
  /** What there is of an item, and what its recorded sales come to. */
  const totals = async (n: number) => {
    const { rows } = await databases.on("native", "inventory").query<{ left: number; sold: number; sales: number }>(
      `SELECT sum(COALESCE((payload ->> 'totalQuantity')::int, (payload ->> 'quantityDelta')::int, 0))::int AS left,
          COALESCE(sum((payload ->> 'quantity')::int) FILTER (WHERE event_type = '${recorded}'), 0)::int AS sold,
          (count(*) FILTER (WHERE event_type = '${recorded}'))::int AS sales
        FROM event_store_events WHERE stream_id = $1`,
      [stockEvents(n)],
    );
    return rows[0]!;
  };
  /** Presses again whatever nobody could confirm, as its seller is told to. */
  const all = async (name: string, asks: readonly Ask[]) => {
    const answers = [...(await atOnce(bench, name, [200, 400, 503], asks))];
    for (const [n, ask] of asks.entries())
      for (let time = 0; answers[n]!.status === 503 && time < 5; time += 1)
        answers[n] = await compare.alone(name, "native", ask);
    must(`${name}: unconfirmed`, answers.filter(({ status }) => status === 503).length, 0);
    return answers.filter(({ status }) => status === 200);
  };
  const applied = (answers: readonly Answer[]) =>
    answers.reduce((sum, { text }) => sum + (JSON.parse(text) as Told).appliedQuantity, 0);
  const many = (ask: () => Ask) => Array.from({ length: crowd }, ask);
  const n = stock.soldCrowded;

  for (const body of [of(1), of(1, { salePriceAmount: "2.00" })]) {
    const before = await totals(n);
    const one = sell(bench, n, body);
    const told = await all(
      "one sale many times",
      many(() => one),
    );
    const after = await totals(n);
    must("one sale many times: answers", told.length, crowd);
    must("one sale many times: different answers", new Set(told.map(({ text }) => text)).size, 1);
    must("one sale many times: sales", after.sales - before.sales, 1);
    must("one sale many times: stock", before.left - after.left, 1);
  }
  const few = await all(
    "many sales of few",
    many(() => sell(bench, n, of(1))),
  );
  must("many sales of few", few.length, 6);
  must("many sales of few: stock", (await totals(n)).left, 0);
  must("many sales of few: sold", (await totals(n)).sold, 8);

  const promised = stock.soldCrowdedPromised;
  const away = await all(
    "many sales of what orders have",
    many(() => sell(bench, promised, honored(1))),
  );
  const { left, sold: gone, sales } = await totals(promised);
  must("many sales of what orders have", away.length, 5);
  must("many sales of what orders have: stock", left, 0);
  must("many sales of what orders have: sold", gone, applied(away));
  must("many sales of what orders have: sales", sales, away.length);
  const twice = await count(
    bench,
    `(SELECT stream_id FROM event_store_events WHERE event_type IN ('${released}', 'inventory.reservation.released')
        GROUP BY stream_id HAVING count(*) > 1) AS twice`,
  );
  must("orders that gave way twice", twice, 0);
  must("keys without an end", await count(bench, `${keys} WHERE status <> 'completed'`), 0);
  const sales_ = await count(bench, `event_store_events WHERE event_type = '${recorded}'`);
  const zero = await count(bench, `${keys} WHERE (result_collision ->> 'appliedQuantity')::int = 0`);
  must("keys that were used and sales", await count(bench, keys), sales_ + zero);
}

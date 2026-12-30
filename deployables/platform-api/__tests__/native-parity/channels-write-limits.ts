import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import { everyCaller, type Bench } from "./bench";
import { insert, type CallerName } from "./callers";
import { checks, more } from "./channels-orders";
import { sales } from "./channels-reads";
import { connections, named, number, type Row } from "./channels-words";
import {
  alike,
  answer,
  byOwner,
  context,
  count,
  decisionOf,
  doors,
  good,
  kept,
  kindOf,
  message,
  messageOf,
  plain,
  post,
  put,
  said,
  seen,
  settings,
  settingsOf,
  stale,
  stampCost,
  stored,
  stream,
  toCheck,
  turn,
} from "./channels-writes";
import type { Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import * as feedback from "./platform-operations-feedback";

const { selling, ebay, setup, gone, quiet, ofStranger, elsewhere } = connections;
const align = (bench: Bench) => feedback.align(bench, context);
const stamp = (bench: Bench, amount: unknown) => put(bench, stampCost, { amount });

/** What cannot be said stores nothing, and is refused in the same words. */
export async function refusals(bench: Bench) {
  const { compare, at } = bench;
  const [events, tables] = [await stored(bench), await kept(bench)];
  for (const [name, change] of [
    ["words that are too long", { titlePrefix: "🐉".repeat(1_001) }],
    ["a footer that is too long", { descriptionFooter: "a".repeat(5_001) }],
    ["a number for words", { titleSuffix: 7 }],
    ["null for words", { titleSuffix: null }],
    ["a text for categories", { categoryAllowlist: "a" }],
    ["a category twice", { categoryAllowlist: ["a", "a"] }],
    ["an empty category", { categoryAllowlist: [""] }],
    ["a category that is too long", { categoryAllowlist: ["a".repeat(129)] }],
    ["no listings", { excludedListingIds: null }],
    ["a number for a listing", { excludedListingIds: [1] }],
    ["too many listings", { excludedListingIds: Array.from({ length: 1_001 }, (_, n) => `${n}`) }],
    ["a cap of none", { publishQuantityCap: 0 }],
    ["a cap that is too high", { publishQuantityCap: 1_001 }],
    ["a cap in words", { publishQuantityCap: "7" }],
    ["half a unit", { lowStockWithholdUnits: 0.5 }],
    ["an increase of too much", { priceIncreasePercent: 101 }],
    ["a decrease", { priceIncreasePercent: -1 }],
    ["something nobody asked", { more: 1 }],
  ] as const)
    await compare.same(`settings with ${name}`, 400, settings(bench, 0, change));
  for (const [name, change] of [
    ["no link", { template: "On its way" }],
    ["nothing", { template: "" }],
    ["two links", { template: "{trackingLink} {trackingLink}" }],
    ["another word", { template: "{trackingLink} {name}" }],
    ["marks", { template: "<b>{trackingLink}</b>" }],
    ["too much", { template: `${"🐉".repeat(194)}{trackingLink}` }],
    ["a number", { template: 7 }],
    ["whether in words", { enabled: "true" }],
    ["whether as null", { enabled: null }],
    ["something nobody asked", { more: 1 }],
  ] as const)
    await compare.same(`a message with ${name}`, 400, message(bench, 0, change));
  for (const version of [-1, 0.5, "0", null, 2 ** 53, undefined]) {
    await compare.same(`settings over ${version}`, 400, settings(bench, version));
    await compare.same(`a message over ${version}`, 400, message(bench, version));
  }

  const walk = decisionOf(quiet, "category", "walk");
  const over = (change: Row, path = walk) =>
    post(bench, path, { decision: "reject", targetKey: null, expectedStreamVersion: 0, ...change });
  for (const [name, change] of [
    ["nobody knows", { decision: "keep" }],
    ["is a list", { decision: ["reject"] }],
    ["leads nowhere", { decision: "accept" }],
    ["leads nowhere by itself", { decision: "auto-accept" }],
    ["leads to nothing", { targetKey: "" }],
    ["leads to a number", { targetKey: 7 }],
    ["leads too far", { targetKey: "k".repeat(513) }],
    ["names no target", { targetKey: undefined }],
    ["says more", { more: 1 }],
    ["was never seen", { expectedStreamVersion: -1 }],
  ] as const)
    await compare.same(`a decision that ${name}`, 400, over(change));
  const latest = { expectedStreamVersion: await seen(bench, quiet) };
  for (const [name, dimension, key, status] of [
    ["a dimension nobody knows", "colour", "walk", 400],
    ["a dimension in capitals", "Category", "walk", 400],
    ["a key that is too long", "category", "k".repeat(513), 400],
    ["a key that is as long as may be", "category", "k".repeat(512), 200],
    ["half a sequence", "category", "%25E0", 400],
    ["the same key of another dimension", "attribute", "walk", 200],
  ] as const)
    await compare.same(name, status, over(latest, decisionOf(quiet, dimension, key)));

  for (const [method, path] of [
    ["PUT", settingsOf(selling)],
    ["PUT", messageOf(selling)],
    ["POST", walk],
    ["POST", sales(selling)],
    ["POST", toCheck(selling)],
    ["PUT", stampCost],
  ] as const)
    for (const body of [undefined, "", "{", "null", "[]", '"x"', "7", "{}"])
      await compare.same(`${method} ${path} of ${body}`, 400, at(path, "owner", { method, body }));
  for (const enabled of ["true", 1, null, undefined])
    await compare.same(`sales that are ${enabled}`, 400, post(bench, sales(selling), { enabled }));
  await compare.same("sales with more", 400, post(bench, sales(selling), { enabled: false, more: 1 }));
  for (const [orderNumber, outcome] of [
    [number(checks.whole), "skip"],
    [number(checks.whole), undefined],
    [" 24A", "handled"],
    ["", "handled"],
    [24, "handled"],
    ["24é", "handled"],
    ["24A\n", "handled"],
    ["24A\0", "handled"],
    ["2".repeat(129), "handled"],
  ] as const)
    await compare.same(
      `an answer of ${outcome} to ${orderNumber}`,
      400,
      post(bench, toCheck(selling), { orderNumber, outcome }),
    );
  for (const amount of ["", "0", "0.00", "-1", "10.01", "1.", ".5", "0.785", "1e1", "one", 0.78, true, [], {}, "1\0"])
    await compare.same(`a stamp for ${JSON.stringify(amount)}`, 400, stamp(bench, amount));

  // Whose connection it is, and to which channel, is looked at once the body is right.
  for (const [name, connection] of [
    ["another account", ofStranger],
    ["nobody", 99],
  ] as const) {
    await compare.same(`settings of ${name}`, 404, settings(bench, 0, {}, connection));
    await compare.same(`a message of ${name}`, 404, message(bench, 0, {}, connection));
    await compare.same(`a mapping of ${name}`, 404, over({}, decisionOf(connection, "category", "walk")));
    await compare.same(`sales of ${name}`, 404, turn(bench, true, connection));
    await compare.same(`an order of ${name}`, 404, answer(bench, checks.whole, "handled", connection));
  }
  for (const connection of [ebay, setup, elsewhere]) {
    await compare.same(`a message of ${connection}`, 404, message(bench, 0, {}, connection));
    await compare.same(`sales of ${connection}`, 404, turn(bench, true, connection));
    await compare.same(`an order of ${connection}`, 404, answer(bench, checks.whole, "handled", connection));
  }
  await compare.same("sales of one that ended", 409, turn(bench, true, gone));
  for (const which of ["x".repeat(400), `%20${named(selling)}`, named(selling).toLowerCase(), "%F0%9F%90%89"]) {
    const body = { expectedStreamVersion: 0, settings: plain };
    await compare.same(`settings of ${which}`, 404, put(bench, settingsOf(which), body));
    await compare.same(`sales of ${which}`, 404, post(bench, sales(which), { enabled: true }));
  }

  // The TypeScript API fails at what the database cannot store, and the native host refuses it.
  const version = await seen(bench, selling);
  for (const [name, ask] of [
    ["settings with a zero", settings(bench, version, { titlePrefix: "a\0" })],
    ["a listing with a zero", settings(bench, version, { excludedListingIds: ["\0"] })],
    ["a message with a zero", message(bench, version, { template: "a\0{trackingLink}" })],
    ["a target with a zero", over({ ...latest, decision: "accept", targetKey: "a\0" })],
    ["settings with half a character", settings(bench, version, { titlePrefix: "\ud83d" })],
    ["a target with half a character", over({ ...latest, decision: "accept", targetKey: "\ud83d" })],
  ] as const) {
    await compare.alone(name, "typescript", ask, "front", 500);
    const { text } = await compare.alone(name, "native", ask, "front", 400);
    compare.note(name, text.includes("invalid_input") ? null : "is refused as something else");
  }
  await align(bench);
  compare.note("what was refused", (await stored(bench)) === events ? null : "was stored");
  compare.note("what was refused", (await kept(bench)) === tables ? null : "changed a table");
}

export async function writers(bench: Bench) {
  const { compare, fixture, at } = bench;
  const nothing = { expectedStreamVersion: 0 };
  await everyCaller(bench, "channels.manage", [
    ["PUT", settingsOf("nobody"), 400],
    ["PUT", settingsOf("nobody"), 404, { body: { ...nothing, settings: plain } }],
    ["PUT", messageOf("nobody"), 404, { body: { ...nothing, shippedMessage: good } }],
    ["POST", decisionOf("nobody", "category", "x"), 404, { body: { ...nothing, decision: "reject", targetKey: null } }],
  ]);
  // These ask for more than the rest does, once the mount has let a caller in.
  for (const [name, { may }] of Object.entries(fixture.callers))
    for (const [method, path, status, needs, body] of [
      ["POST", sales("nobody"), 404, ["orders.view", "orders.manage"], { enabled: true }],
      ["POST", toCheck("nobody"), 404, ["orders.view", "orders.manage"], { orderNumber: "1", outcome: "handled" }],
      ["PUT", stampCost, 400, ["orders.view", "inventory.view", "payouts.view"], {}],
    ] as const) {
      const isIn = may !== null && ["channels.manage", ...needs].every((permission) => may.includes(permission));
      const right = may === null ? 401 : isIn ? status : 403;
      await compare.same(`${method} ${path} by ${name}`, right, at(path, name as CallerName, { method, body }));
    }
}

/** Somebody else has what a change needs for a moment, or changes it first. */
export async function heldUp(bench: Bench) {
  const { compare, databases } = bench;
  const wait = async (
    name: string,
    status: number,
    ask: Ask,
    hold: (client: PgPoolClient, side: Side) => Promise<unknown>,
  ) => {
    await held.blocking(
      bench,
      hold,
      async (release) => {
        const answered = compare.same(name, status, ask);
        await held.waiting(bench, context);
        await release();
        await answered;
      },
      context,
    );
    await align(bench);
    await alike(bench, name);
  };
  const version = await seen(bench, selling);
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(selling)]);
  const beside = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, context) }).appendToStreamsInTransaction(client, [
      {
        streamId: stream(selling),
        expectedVersion: version + 1,
        context: byOwner,
        events: [
          {
            eventType: kindOf("shipped-message-replaced"),
            payload: { connectionId: named(selling), shippedMessage: { ...good, enabled: false } },
          },
        ],
      },
    ]);
  await wait("settings that wait for a moment", 200, settings(bench, version, { titlePrefix: "Held" }), row);
  const late = settings(bench, version + 1, { titlePrefix: "Late" });
  await wait("settings behind somebody else's message", 409, late, beside);

  const lock = (client: PgPoolClient) =>
    client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      JSON.stringify(["channels.order-absorption", named(selling)]),
    ]);
  await wait("sales that wait for what settles the history", 200, turn(bench, false), lock);

  for (const side of sides)
    await insert(databases.on(side, context), "channel_order_consumer", { connection_id: named(selling) });
  const consumer = (client: PgPoolClient) =>
    client.query("SELECT FROM channel_order_consumer WHERE connection_id = $1 FOR UPDATE", [named(selling)]);
  await wait("an answer that waits for a moment", 200, answer(bench, more[1]!, "handled"), consumer);
  await wait("an answer behind who takes up its order", 409, answer(bench, more[2]!, "handled"), async (client) => {
    await consumer(client);
    await client.query("UPDATE channel_order_observations SET state = 'processing' WHERE order_reference = $1", [
      number(more[2]!),
    ]);
  });
}

/** The host dies before or while a change is stored, a caller leaves, and a host has one connection. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const kinds = feedback.deaths(kindOf("settings-replaced"));
  for (const [n, death] of kinds.entries()) {
    const [when, , isStored] = death;
    const version = await seen(bench, selling);
    const ask = settings(bench, version, { titlePrefix: `Death ${n}` });
    await feedback.dies(bench, death, ask, 500, context);
    if (!isStored) await said(bench, `settings after a death at ${when}`, ask, ["applied", version + 1]);
    const again = `settings once more after a death at ${when}`;
    for (const door of doors) await said(bench, again, ask, ["refused", stale], door);
  }
  for (const [n, death] of feedback.deaths("channels.stamp-cost.set").entries()) {
    const [when, , isStored] = death;
    const name = `a stamp after a death at ${when}`;
    const ask = stamp(bench, `0.${n + 2}1`);
    await feedback.dies(bench, death, ask, 500, context);
    if (!isStored) await compare.same(name, 200, ask);
    const before = await stored(bench);
    for (const door of doors) await compare.same(`${name}, again, ${door}`, 200, ask, { door });
    compare.note(name, (await stored(bench)) === before ? null : "is stored twice");
  }
  const table = "channel_order_absorption";
  const on = `BEFORE INSERT OR UPDATE ON ${table}`;
  await compare.same("sales that are off before a death", 200, turn(bench, false));
  await feedback.dies(bench, ["the switch", { table, on, when: "true" }, false], turn(bench, true), 500, context);
  await alike(bench, "after a death at the switch");
  for (const door of doors) await compare.same(`sales after a death, ${door}`, 200, turn(bench, true), { door });
  await alike(bench, "after the switch");

  const version = await seen(bench, selling);
  const ask = settings(bench, version, { titlePrefix: "Left" });
  await feedback.leaves(bench, kinds[0][1], ask, 1, context);
  await said(bench, "the settings of a caller who left, again", ask, ["refused", stale]);

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await said(bench, "settings with one connection", settings(bench, version + 1), ["applied", version + 2]);
  for (const enabled of [false, true])
    await compare.same(`sales with one connection: ${enabled}`, 200, turn(bench, enabled));
  await compare.same("an answer with one connection", 200, answer(bench, more[3]!, "handled"));
  await compare.same("a stamp with one connection", 200, stamp(bench, "0.99"));
  await bench.restart();
}

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare } = bench;
  for (let round = 0; round < 3; round += 1) {
    const version = await seen(bench, selling);
    const asks = feedback.times((n) => settings(bench, version, { titlePrefix: `${round} ${n}` }));
    const answers = await feedback.crowd(bench, "many settings at once", [200, 409], asks, () => 1, context);
    const done = answers.filter(({ status }) => status === 200).length;
    compare.note("many settings at once", done === 1 ? null : `${done} are applied`);
    const turns = feedback.times((n) => turn(bench, n % 4 < 2));
    await feedback.crowd(bench, "a switch many times", [200], turns, () => 0, context);
    const handled = feedback.times(() => answer(bench, more[4 + round]!, "handled"));
    await feedback.crowd(bench, "one answer many times", [200], handled, () => 0, context);
  }
  const torn = await count(
    bench,
    `SELECT count(*) FROM channel_order_absorption
      WHERE connection_id = $1 AND (absorb_from IS NULL) <> (snapshot_captured_at IS NULL)`,
    [named(selling)],
  );
  compare.note("a switch many times", torn === 0 ? null : "is on and off at once");
  await feedback.gaps(bench, context);
}

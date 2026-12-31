import { everyCaller, type Bench } from "./bench";
import { accounts, id, insert } from "./callers";
import {
  change,
  closes,
  forgotten,
  granted,
  imports,
  inForce,
  journals,
  places,
  reopens,
  stream,
  tell,
  version,
  withdrawn,
} from "./channels-closures";
import { streams } from "./channels-fixtures";
import * as sync from "./channels-manual";
import { alike, later, paired } from "./channels-panel";
import { all, one } from "./channels-reads";
import { connections, named, print } from "./channels-words";
import { align, context, count, crowd, dies, doors, everywhere, leaves, stored } from "./channels-writes";
import type { Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { ago, day } from "./times";
import { deaths, times } from "./writes";

const { selling, ebay, setup, gone, resting, ofStranger } = connections;
const providers = `${all}/providers`;
const noProvider = "provider-setup-not-registered";

let begun = 8_000;
/** A connection of its own on both sides, after these events. It has no page unless it is said to. */
async function made(
  bench: Bench,
  then: readonly string[] = [],
  { provider = "tcgplayer", account = accounts.owner }: Readonly<{ provider?: string; account?: string }> = {},
) {
  begun += 1;
  const connectionId = named(begun);
  const bindings = [{ storageLocationId: id("loc", places.open), revision: 1 }];
  const first = { connectionId, accountId: account, providerKey: provider, environment: "sandbox" };
  for (const side of sides)
    await tell(bench.databases.on(side, context), stream(begun), [
      ["channels.connection.connected", { ...first, createdAt: "2026-12-01T10:00:00Z" }],
      ...then.map(
        (kind) =>
          [
            `channels.connection.${kind}`,
            { connectionId, ...(kind === "activated" ? { credentialReference: null, bindings } : {}) },
          ] as const,
      ),
    ]);
  await align(bench);
  return begun;
}

type Told = Readonly<{ status: string; allowedActions: readonly string[] }>;
type Refused = Readonly<{ error: Readonly<{ code: string }> }>;
/** Changes a connection both sides have, and says how many events that took. */
async function settled(
  bench: Bench,
  name: string,
  connection: number,
  what: "activate" | "disconnect",
  { door = "front", events = 1, body }: Readonly<{ door?: Door; events?: number; body?: string }> = {},
) {
  const before = await stored(bench);
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, change(bench, connection, what, body), { door });
  const right = what === "activate" ? ["active", "pause", "disconnect"] : ["disconnected"];
  const told = () => {
    const { status, allowedActions } = native.json<Told>();
    return [status, ...allowedActions];
  };
  expected(bench, `${name}, ${door}`, native, told, right);
  const after = await stored(bench);
  bench.compare.note(name, after - before === events ? null : `is ${after - before} events, not ${events}`);
}

/** Refuses a change for this reason at either door. */
async function refuses(
  bench: Bench,
  name: string,
  connection: number | string,
  what: "activate" | "disconnect",
  code: string,
  status: number,
  body?: string,
) {
  for (const door of doors) {
    const { native } = await bench.compare.same(`${name}, ${door}`, status, change(bench, connection, what, body), {
      door,
    });
    expected(bench, `${name}, ${door}`, native, () => native.json<Refused>().error.code, code);
  }
}

/** The channels there are. The native host leaves them to the other until it is told where eBay sellers sign in. */
export async function channels(bench: Bench) {
  const { compare, at } = bench;
  const [query, none] = [`${providers}?a=1`, `${providers}?`];
  await compare.same("the channels there are", 200, at(providers, "owner"), { relayed: true });
  for (const ask of [at(query, "owner"), at(`${providers}?=1`, "owner")])
    await compare.same("the channels there are, by a word", 400, ask);
  await bench.restart({ NATIVE_EBAY_ENVIRONMENT: "off" });
  for (const door of doors) await compare.same("the channels there are without eBay", 200, at(none, "owner"), { door });
  await compare.same("the channels there are without eBay, by a word", 400, at(query, "owner"));
  await everyCaller(bench, "channels.view", [["GET", providers, 200]]);
  // Nobody signs in at eBay from the other side here, which says so in the same way.
  await bench.restart({ NATIVE_EBAY_ENVIRONMENT: "sandbox" });
  const { status, text } = await compare.alone("the channels there are with eBay", "native", at(providers, "owner"));
  const items = [
    { providerKey: "tcgplayer", environment: "sandbox" },
    { providerKey: "ebay", environment: "sandbox" },
  ];
  compare.note("the channels there are with eBay", status === 200 && text === JSON.stringify({ items }) ? null : text);
  await bench.restart();
}

const loc = (n: number) => id("loc", n);
const from = (...n: readonly number[]) => JSON.stringify({ storageLocationIds: n.map(loc) });
const here = from(places.open);

/** A new connection sells from the places its seller chose. */
export async function activates(bench: Bench) {
  const { compare, at } = bench;
  for (const [n, body] of [here, from(places.renamed, places.open), `\ufeff${here}`].entries()) {
    const door = n % 2 ? "back" : "front";
    const connection = await made(bench);
    await settled(bench, "a connection that begins to sell", connection, "activate", { door, body });
    await compare.same("the connection that sells", 200, at(one(connection), "owner"));
    await refuses(bench, "one that sells already", connection, "activate", "invalid-transition", 409, body);
  }
  await alike(bench, "after connections began to sell");

  const connection = await made(bench);
  const before = await stored(bench);
  const invalid = "invalid-request";
  const many = (count: number) =>
    JSON.stringify({ storageLocationIds: Array.from({ length: count }, (_, n) => loc(1_000 + n)) });
  for (const body of [
    undefined,
    "",
    "{",
    "null",
    "[]",
    "{}",
    '{"storageLocationIds":null}',
    '{"storageLocationIds":"a"}',
    '{"storageLocationIds":[1]}',
    '{"storageLocationIds":[""]}',
    `{"storageLocationIds":["${"a".repeat(129)}"]}`,
    from(places.open, places.open),
    many(201),
    `${here.slice(0, -1)},"more":1}`,
  ])
    await refuses(bench, `places in ${body?.slice(0, 60)}`, connection, "activate", invalid, 400, body);
  const stale = "binding-not-current";
  for (const [name, body] of [
    ["a place that was put away", from(places.open, places.putAway)],
    ["a place of another account", from(places.ofAnother)],
    ["a place nobody has", from(99)],
    ["a place nobody can read", from(places.unread)],
    ["as many places as may be", many(200)],
    ["a place of many dragons", `{"storageLocationIds":["${"🐉".repeat(128)}"]}`],
  ] as const)
    await refuses(bench, name, connection, "activate", stale, 409, body);
  const over = "invalid-transition";
  for (const [name, of, code, status] of [
    ["one that is paused", resting, over, 409],
    ["one that sells", selling, over, 409],
    ["one to eBay that is paused", ebay, over, 409],
    ["one that ended", gone, "connection-disconnected", 409],
    ["one to a channel nobody knows", await made(bench, [], { provider: "card-market" }), noProvider, 409],
    ["one of another account", ofStranger, "connection-not-found", 404],
    ["nobody's", "nobody", "connection-not-found", 404],
    ["a name that is too long", "a".repeat(129), invalid, 400],
    ["a history that starts twice", streams.twice, invalid, 400],
    ["a history nobody knows", streams.unknownKind, invalid, 400],
  ] as const)
    await refuses(bench, name, of, "activate", code, status, here);
  await refuses(bench, "one without a place", connection, "activate", "binding-required", 409, from());

  await closes(bench, accounts.owner);
  await refuses(bench, "one of an account that closed", connection, "activate", over, 409, here);
  await reopens(bench, accounts.owner);
  for (const value of [{}, { maxRowsPerBatch: 0 }]) {
    await inForce(bench, imports, value);
    await forgotten();
    for (const body of [here, from()])
      await refuses(bench, "one without a policy", connection, "activate", "required-policy-incomplete", 409, body);
  }
  await withdrawn(bench, imports);
  await forgotten();
  for (const [name, of] of [
    ["one to eBay that never sold", setup],
    ["one to eBay that sells", await made(bench, ["activated"], { provider: "ebay" })],
  ] as const)
    await compare.same(name, 409, change(bench, of, "activate", here), { relayed: true });

  // What each side says its own way: an id the database cannot hold, and places nobody can read.
  const alone = async (name: string, body: string, right: Readonly<Record<Side, number>>) => {
    for (const side of sides) {
      const ask = change(bench, connection, "activate", body);
      await compare.alone(name, side, ask, "front", right[side]);
    }
  };
  await alone("a place with a zero", '{"storageLocationIds":["a\\u0000"]}', { typescript: 409, native: 400 });
  const rename = async (from: string, to: string) => {
    for (const side of sides) await bench.databases.on(side, "inventory").query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  await rename("event_store_events", "event_store_events_away");
  await alone("places while Inventory is away", here, { typescript: 409, native: 500 });
  await rename("event_store_events_away", "event_store_events");
  compare.note("what was refused", (await stored(bench)) === before + 3 ? null : "was stored");
  await settled(bench, "one that was refused before", connection, "activate", { body: here });
  await everyCaller(bench, "channels.manage", [
    ["POST", `${one("nobody")}/activate`, 404, { body: JSON.parse(here) }],
    ["POST", `${one("nobody")}/activate`, 400],
  ]);
}

/** What the seller's extension told of the market by a connection, and who it said the seller is. */
async function evidence(bench: Bench, connection: number) {
  const uuid = (kind: number) => `00000000-0000-4000-8000-${`${kind}${connection}`.padStart(12, "0")}`;
  const whose = { connection_id: named(connection), account_id: accounts.owner };
  const asked = {
    ...whose,
    pairing_id: "pairing",
    grant_id: "grant",
    request: {},
    catalog_items: {},
    currency_code: "USD",
    issued_at: ago(day),
    expires_at: later,
  };
  for (const side of sides) {
    const db = bench.databases.on(side, context);
    for (const kind of [1, 2])
      await insert(db, "channel_seller_market_evidence_requests", { ...asked, request_id: uuid(kind) });
    await insert(db, "channel_seller_market_evidence_subjects", { ...whose, subject: uuid(3), created_at: ago(day) });
    await insert(db, "channel_seller_market_evidence_products", {
      connection_id: whose.connection_id,
      provider_product_id: 1,
      catalog_item_id: "itm",
      read_at: ago(day),
      full_read_after: later,
    });
    await insert(db, "channel_tcgplayer_seller_bindings", {
      ...whose,
      seller_digest: print(`seller ${connection}`),
      bound_at: ago(day),
    });
    await insert(db, "channel_order_history_scans", {
      ...whose,
      scan_id: uuid(4),
      seller: print(`seller ${connection}`),
      status: "complete",
      due_at: later,
      last_attempt: ago(day),
    });
  }
}
const told = [
  ["channel_seller_market_evidence_requests", "request_id"],
  ["channel_seller_market_evidence_subjects", "connection_id"],
  ["channel_seller_market_evidence_products", "connection_id"],
  ["channel_seller_market_evidence_pending_withdrawals", "subject"],
  ["channel_tcgplayer_seller_bindings", "connection_id"],
  ["channel_tcgplayer_seller_binding_accounts", "account_id"],
  ["channel_order_history_scans", "connection_id"],
] as const;
/** Both sides have the same of what a connection had, and of its pairings and events. */
async function same(bench: Bench, when: string) {
  for (const [table, key] of told)
    await bench.compare.rows(
      `${table}, ${when}`,
      (side: Side) => bench.databases.on(side, context),
      `SELECT to_jsonb(row)::text AS row FROM ${table} row ORDER BY ${key}`,
    );
  await alike(bench, when);
}
/** How many withdrawals wait to be told of, and how much of a connection's evidence is left. */
const waiting = (bench: Bench) =>
  count(bench, "SELECT count(*) FROM channel_seller_market_evidence_pending_withdrawals");
const left = (bench: Bench, connection: number) =>
  count(
    bench,
    `SELECT (SELECT count(*) FROM channel_seller_market_evidence_requests WHERE connection_id = $1)
        + (SELECT count(*) FROM channel_seller_market_evidence_subjects WHERE connection_id = $1)
        + (SELECT count(*) FROM channel_tcgplayer_seller_bindings WHERE connection_id = $1)
        + (SELECT count(*) FROM channel_order_history_scans WHERE connection_id = $1 AND seller IS NOT NULL) AS count`,
    [named(connection)],
  );
const pairing = (bench: Bench, connection: number, state: string) =>
  count(bench, "SELECT count(*) FROM channel_connector_pairings WHERE connection_id = $1 AND state = $2", [
    named(connection),
    state,
  ]);

/** A connection ends with all it had, once, and stays ended. */
export async function ends(bench: Bench) {
  await sync.seeded(bench);
  const { compare, at } = bench;
  const code = { state: "code", code_expires_at: later };
  const kept = await made(bench, ["activated"]);
  await evidence(bench, kept);
  const unpaged = ["activated", "paused"];
  for (const [n, [name, begin, events]] of (
    [
      ["one that never sold", () => made(bench), 1],
      ["one that sells", () => made(bench, ["activated"]), 1],
      ["one that is paused", () => made(bench, unpaged), 1],
      ["one to a channel nobody knows", () => made(bench, ["activated"], { provider: "card-market" }), 1],
      ["one that is paired", () => paired(bench), 2],
      ["one that is paused and paired", () => paired(bench, {}, {}, { then: unpaged }), 2],
      ["one with a code nobody used", () => paired(bench, code), 2],
      ["one with a code that ran out", () => paired(bench, { state: "code" }), 2],
      ["one whose grant ended", () => paired(bench, {}, { revoked_at: ago(day) }), 2],
      ["one whose grant is gone", () => paired(bench, {}, null), 2],
      ["one nobody has seen", () => paired(bench, {}, {}, { isSeen: false }), 2],
      ["one whose pairing ended", () => paired(bench, { state: "closed" }, { revoked_at: ago(day) }), 1],
    ] as const
  ).entries()) {
    const connection = await begin();
    await evidence(bench, connection);
    const before = await waiting(bench);
    const [first, second] = n % 2 ? (["back", "front"] as const) : doors;
    await settled(bench, name, connection, "disconnect", { door: first, events });
    compare.note(`${name}, its evidence`, (await left(bench, connection)) === 0 ? null : "is there");
    compare.note(`${name}, its withdrawal`, (await waiting(bench)) === before + 1 ? null : "is not one");
    for (const door of [second, first])
      await settled(bench, `${name}, again`, connection, "disconnect", { door, events: 0 });
    await compare.same(`${name}, as it is read`, 200, at(one(connection), "owner"));
    await align(bench);
  }
  compare.note("the evidence of another connection", (await left(bench, kept)) === 5 ? null : "is not whole");
  // One that ended while its extension was still paired loses the pairing alone.
  for (const state of ["paired", "code"]) {
    const connection = await paired(bench, state === "code" ? code : {}, {}, { then: ["activated", "disconnected"] });
    await evidence(bench, connection);
    await settled(bench, `one that ended with a ${state}`, connection, "disconnect");
    await settled(bench, `one that ended with a ${state}, again`, connection, "disconnect", { events: 0 });
    compare.note(`one that ended with a ${state}`, (await left(bench, connection)) === 5 ? null : "lost its evidence");
    await align(bench);
  }
  await settled(bench, "one that ended before", gone, "disconnect", { events: 0 });
  await same(bench, "after connections ended");

  const before = await stored(bench);
  const [invalid, absent] = ["invalid-request", "connection-not-found"];
  for (const [name, of, code, status] of [
    ["one of another account", ofStranger, absent, 404],
    ["nobody's", "nobody", absent, 404],
    ["a name that is too long", "a".repeat(129), invalid, 400],
    ["a history without a start", streams.headless, invalid, 400],
    ["a history that starts twice", streams.twice, invalid, 400],
    ["a history of something else", streams.unknownKind, invalid, 400],
    ["a history of another", streams.another, invalid, 400],
    ["a history that goes on after its end", streams.onAfterTheEnd, invalid, 400],
  ] as const)
    await refuses(bench, `the end of ${name}`, of, "disconnect", code, status);
  for (const body of [" ", "{}", "null", "\ufeff\ufeff"])
    await refuses(bench, `an end that says ${JSON.stringify(body)}`, kept, "disconnect", invalid, 400, body);
  compare.note("an end that was refused", (await stored(bench)) === before ? null : "was stored");
  await settled(bench, "a mark and nothing after it", kept, "disconnect", { body: "\ufeff" });
  await everyCaller(bench, "channels.manage", [
    ["POST", `${one("nobody")}/disconnect`, 404, { body: "" }],
    ["POST", `${one("nobody")}/disconnect`, 400],
  ]);
  // The TypeScript API ends each one to eBay, and fails here where it looks for the seller, whom none of these has.
  for (const [name, status, then] of [
    ["one to eBay that is set up", 500, []],
    ["one to eBay", 500, ["activated"]],
    ["one to eBay that ended before", 200, ["activated", "disconnected"]],
  ] as const) {
    const connection = await made(bench, then, { provider: "ebay" });
    await compare.same(`the end of ${name}`, status, change(bench, connection, "disconnect"), { relayed: true });
  }
  await align(bench);
  await same(bench, "after every refusal");
}

/** Marketplace or Auth does not answer, somebody else has the connection, the host dies, and it has one connection. */
export async function failures(bench: Bench) {
  await sync.seeded(bench);
  const { compare, databases } = bench;
  const elsewhere = async (of: "auth" | "marketplace", from: string, to: string) => {
    for (const side of sides) await databases.on(side, of).query(`ALTER TABLE ${from} RENAME TO ${to}`);
  };
  // Marketplace says first that it knows. Until then the extension keeps its pairing and its grant.
  const journal = "event_configuration_guard_history";
  const sold = await paired(bench);
  await evidence(bench, sold);
  await granted(bench, sold);
  await elsewhere("marketplace", journal, `${journal}_away`);
  const pending = "connection-change-pending";
  await refuses(bench, "an end while Marketplace is away", sold, "disconnect", pending, 409);
  await elsewhere("marketplace", `${journal}_away`, journal);
  compare.note("the pairing while Marketplace is away", (await pairing(bench, sold, "paired")) === 1 ? null : "ended");
  compare.note("the evidence while Marketplace is away", (await left(bench, sold)) === 5 ? null : "is not whole");
  await same(bench, "while Marketplace was away");
  await settled(bench, "an end once Marketplace answers", sold, "disconnect", { door: "back", events: 2 });
  await journals(bench);

  const waits = await paired(bench);
  await held.blocking(
    bench,
    (client) => client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(waits)]),
    async (release) => {
      const asked = settled(bench, "an end that waits for a moment", waits, "disconnect", { events: 2 });
      await held.waiting(bench, context);
      await release();
      await asked;
    },
    context,
  );
  await align(bench);

  const grants = "auth_connector_grants";
  const signed = await paired(bench);
  await evidence(bench, signed);
  await elsewhere("auth", grants, `${grants}_away`);
  for (const door of doors)
    await compare.same("an end while Auth is away", 500, change(bench, signed, "disconnect"), { door });
  await elsewhere("auth", `${grants}_away`, grants);
  await settled(bench, "an end once Auth is back", signed, "disconnect", { events: 2 });
  await align(bench);
  await same(bench, "after Auth was away");

  for (const kind of ["channels.connector-pairing.closed", "channels.connection.disconnected"])
    for (const death of deaths(kind)) {
      const connection = await paired(bench);
      await evidence(bench, connection);
      await dies(bench, death, change(bench, connection, "disconnect"), 500);
      const name = `an end after a death at ${death[0]} of ${kind}`;
      const isWhole = (await left(bench, connection)) === (death[2] ? 0 : 5);
      compare.note(`${name}, its evidence`, isWhole ? null : "is not what it was");
      await settled(bench, name, connection, "disconnect", { events: death[2] ? 0 : 2 });
      await settled(bench, `${name}, again`, connection, "disconnect", { door: "back", events: 0 });
      await align(bench);
    }
  for (const death of deaths("channels.connection.activated")) {
    const connection = await made(bench);
    const ask = change(bench, connection, "activate", here);
    await dies(bench, death, ask, 500);
    const name = `a beginning after a death at ${death[0]}`;
    if (death[2]) await compare.same(name, 409, ask);
    else await settled(bench, name, connection, "activate", { body: here });
    await align(bench);
  }
  const [[, write]] = deaths("channels.connection.disconnected");
  const departed = await made(bench, ["activated"]);
  await leaves(bench, write, change(bench, departed, "disconnect"), 1);
  await align(bench);
  await settled(bench, "the end of a caller who left, again", departed, "disconnect", { events: 0 });

  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  const few = await paired(bench);
  await evidence(bench, few);
  await granted(bench, few);
  await settled(bench, "an end with one connection", few, "disconnect", { events: 2 });
  await settled(bench, "a beginning with one connection", await made(bench), "activate", { body: here });
  await bench.restart();
  await align(bench);
  await same(bench, "after every failure");
}

/** Many who end a connection, or have it sell, do so once. */
export async function races(bench: Bench) {
  await sync.seeded(bench);
  const { compare } = bench;
  for (let round = 0; round < 3; round += 1) {
    const ending = await paired(bench);
    await evidence(bench, ending);
    const ask = change(bench, ending, "disconnect");
    if (round === 0)
      for (const { status, text } of await Promise.all(
        times(() => ask).map((one) => compare.alone("one end many times here", "native", one)),
      ))
        compare.note("one end many times here", status === 200 ? null : text);
    else
      await crowd(
        bench,
        "one end many times",
        [200, 409, 500],
        times(() => ask),
        () => 2,
      );
    compare.note("the evidence after many", (await left(bench, ending)) === 0 ? null : "is there");
    compare.note("the pairing after many", (await pairing(bench, ending, "closed")) === 1 ? null : "is not closed");
    const beginning = await made(bench);
    const seen = await version(bench, beginning);
    const begins = times(() => change(bench, beginning, "activate", here));
    await crowd(bench, "one beginning many times", [200, 409, 500], begins, () => 1);
    compare.note(
      "one beginning many times",
      (await version(bench, beginning)) === seen + 1 ? null : "is not one event",
    );
    // Whoever comes first, one of both is the last thing that happened to it.
    const either = await made(bench);
    const both = times((n) => change(bench, either, n % 3 ? "activate" : "disconnect", n % 3 ? here : undefined));
    await Promise.all(both.map((one, n) => compare.alone("both", "native", one, n % 2 ? "back" : "front")));
    await compare.alone("the end after both", "native", change(bench, either, "disconnect"), "front", 200);
    const events = await version(bench, either);
    compare.note("both many times", events === 2 || events === 3 ? null : `is ${events} events`);
  }
  await everywhere(bench, "DELETE FROM channel_seller_market_evidence_pending_withdrawals");
}

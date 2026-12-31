import {
  createPostgresConfigurationEpochStore,
  createPostgresEventStore,
  type PgPoolClient,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { JsonObject } from "@chase-sets/primitives/json";
import { everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { streams } from "./channels-fixtures";
import { all, one } from "./channels-reads";
import { connections, named } from "./channels-words";
import { align, byOwner, context, count, crowd, dies, doors, everywhere, leaves, stored } from "./channels-writes";
import { strike, type Caught } from "./collections-failures";
import type { Answers, Ask, Door } from "./compare";
import { sides, type Side } from "./databases";
import * as held from "./identity-attempts";
import { expected } from "./payments-reads";
import { chained } from "./pricing-configuration";
import { deaths, times } from "./writes";

const { selling, ebay, setup, gone, resting, ofStranger } = connections;

/** Paused connections, by what is special about the places they sell from. */
const again = {
  whole: 41,
  placeless: 42,
  putAway: 43,
  renamed: 44,
  ofAnother: 45,
  ofNobody: 46,
  unread: 47,
  second: 48,
  marketed: 49,
} as const;
/** The seller's places of the same names, each with the version its last event has. */
export const places = { open: 41, putAway: 43, renamed: 44, ofAnother: 45, unread: 47 } as const;

export const stream = (connection: number) => `channels.connection-${named(connection)}`;
export const change = (
  { at }: Bench,
  connection: number | string,
  what: string,
  body?: string,
  caller: CallerName = "owner",
) => at(`${one(connection)}/${what}`, caller, { method: "POST", body });
const connect = ({ at }: Bench, body: unknown = { providerKey: "tcgplayer" }, caller: CallerName = "owner") =>
  at(all, caller, { method: "POST", body });
const versionOn = async ({ databases }: Bench, side: Side, connection: number) => {
  const { rows } = await databases.on(side, context).query<{
    version: string;
  }>("SELECT current_version AS version FROM event_store_streams WHERE stream_id = $1", [stream(connection)]);
  return Number(rows[0]?.version ?? 0);
};
export const version = (bench: Bench, connection: number) => versionOn(bench, "native", connection);

type Event = readonly [kind: string, payload: JsonObject];
export const tell = (pool: PgTransactionalPool, streamId: string, events: readonly Event[]) =>
  createPostgresEventStore({ pool }).appendToStream({
    streamId,
    expectedVersion: "no_stream",
    context: byOwner,
    events: events.map(([eventType, payload]) => ({ eventType, payload })),
  });

const place = (n: number, account: string, ...later: readonly string[]): readonly Event[] => {
  const said = {
    storageLocationId: id("loc", n),
    name: `Place ${n}`,
    description: null,
    shipFromCode: null,
    shipFromAddress: null,
  };
  return [
    ["inventory.storage-location.created", { ...said, accountId: account }],
    ...later.map((kind): Event => [`inventory.storage-location.${kind}`, said]),
  ];
};
const paused = (n: number, bindings: readonly (readonly [place: number, revision: number])[], providerKey: string) => {
  const connectionId = named(n);
  return [
    [
      "channels.connection.connected",
      {
        connectionId,
        accountId: accounts.owner,
        providerKey,
        environment: "sandbox",
        createdAt: "2026-12-01T10:00:00Z",
      },
    ],
    [
      "channels.connection.activated",
      {
        connectionId,
        credentialReference: null,
        bindings: bindings.map(([n, revision]) => ({ storageLocationId: id("loc", n), revision })),
      },
    ],
    ["channels.connection.paused", { connectionId }],
  ] satisfies readonly Event[];
};

/** Tells both sides of the places a seller has, and of the connections that sell from them. */
async function seeded(bench: Bench) {
  for (const side of sides) {
    const inventory = bench.databases.on(side, "inventory");
    for (const [n, events] of [
      [places.open, place(places.open, accounts.owner)],
      [places.putAway, place(places.putAway, accounts.owner, "archived")],
      [places.renamed, place(places.renamed, accounts.owner, "updated")],
      [places.ofAnother, place(places.ofAnother, accounts.stranger)],
      [places.unread, place(places.unread, accounts.owner, "moved")],
    ] as const)
      await tell(inventory, `inventory.storage-location-${id("loc", n)}`, events);
    const pool = bench.databases.on(side, context);
    for (const [n, bindings, provider] of [
      [again.whole, [[places.open, 1]], "tcgplayer"],
      [
        again.second,
        [
          [places.open, 1],
          [places.renamed, 2],
        ],
        "tcgplayer",
      ],
      [again.placeless, [], "tcgplayer"],
      [again.putAway, [[places.putAway, 2]], "tcgplayer"],
      [again.renamed, [[places.renamed, 1]], "tcgplayer"],
      [
        again.ofAnother,
        [
          [places.open, 1],
          [places.ofAnother, 1],
        ],
        "tcgplayer",
      ],
      [again.ofNobody, [[99, 0]], "tcgplayer"],
      [again.unread, [[places.unread, 2]], "tcgplayer"],
      [again.marketed, [[places.open, 1]], "card-market"],
    ] as const)
      await tell(pool, stream(n), paused(n, bindings, provider));
  }
  await align(bench);
}

type Told = Readonly<{ connectionId: string; status: string; allowedActions: readonly string[] }>;
/** Changes a connection both sides have, and says how many events that took. */
async function settled(
  bench: Bench,
  name: string,
  connection: number,
  what: "pause" | "resume",
  { door = "front", events = 1 }: Readonly<{ door?: Door; events?: 0 | 1 }> = {},
) {
  const before = await version(bench, connection);
  const { native } = await bench.compare.same(`${name}, ${door}`, 200, change(bench, connection, what), { door });
  const status = what === "pause" ? "paused" : "active";
  expected(bench, name, native, () => native.json<Told>().status, status);
  const after = await version(bench, connection);
  bench.compare.note(name, after - before === events ? null : `is ${after - before} events`);
}

/** Refuses a change for this reason, and stores nothing. */
async function refuses(bench: Bench, name: string, connection: number | string, code: string, status = 409) {
  for (const door of doors) {
    const ask = change(bench, connection, "resume");
    const { native } = await bench.compare.same(`${name}, ${door}`, status, ask, { door });
    const told = () => native.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code;
    expected(bench, name, native, told, code);
  }
}

const policies = "platform_policy_documents";
/** Has a policy of Channels in force, as somebody wrote it. */
export const inForce = (bench: Bench, key: string, value: unknown) =>
  everywhere(
    bench,
    `INSERT INTO ${policies} (document_id, policy_key, context_name, schema_summary, status, value, effective_from,
        created_at, updated_at)
      VALUES ($1, $1, 'channels', '', 'active', $2::jsonb, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z',
        '2026-11-01T00:00:00Z')
      ON CONFLICT (document_id) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );
export const withdrawn = (bench: Bench, key: string) =>
  everywhere(bench, `DELETE FROM ${policies} WHERE document_id = $1`, [key]);
export const imports = "channels.tcgplayer-staged-import";
/** For longer than the TypeScript API keeps a policy it has read. */
export const forgotten = () => new Promise((resolve) => setTimeout(resolve, 1_100));

/** A connection sells again once what it rests on is as it was. */
export async function resumes(bench: Bench) {
  const { compare, at } = bench;
  await seeded(bench);
  for (const [connection, door] of [
    [again.whole, "front"],
    [again.second, "back"],
  ] as const) {
    await settled(bench, "a connection that sells again", connection, "resume", { door });
    for (const twice of doors)
      await compare.same("one that sells already", 409, change(bench, connection, "resume"), { door: twice });
    await compare.same("the connection that sells again", 200, at(one(connection), "owner"));
    await settled(bench, "its pause", connection, "pause", { door: door === "front" ? "back" : "front" });
    await settled(bench, "its pause, again", connection, "pause", { door, events: 0 });
  }
  const before = await stored(bench);
  await refuses(bench, "one without a place", again.placeless, "invalid-request", 400);
  for (const [name, connection] of [
    ["one with a place that was put away", again.putAway],
    ["one with a place that was changed", again.renamed],
    ["one with a place of another account", again.ofAnother],
    ["one with a place nobody has", again.ofNobody],
    ["one with a place nobody can read", again.unread],
  ] as const)
    await refuses(bench, name, connection, "binding-not-current");
  await refuses(bench, "one to a channel nobody knows", again.marketed, "provider-setup-not-registered");
  await refuses(bench, "one that has a credential", resting, "credential-not-current");
  await refuses(bench, "one that never sold", setup, "invalid-transition");
  await refuses(bench, "one that sells", selling, "invalid-transition");
  await refuses(bench, "one that ended", gone, "connection-disconnected");
  await refuses(bench, "one of another account", ofStranger, "connection-not-found", 404);
  await refuses(bench, "nobody's", "nobody", "connection-not-found", 404);
  await refuses(bench, "a name that is too long", "a".repeat(129), "invalid-request", 400);
  for (const history of [streams.twice, streams.unknownKind, streams.another, streams.onAfterTheEnd])
    await refuses(bench, "a history nobody can read", history, "invalid-request", 400);
  await compare.same("one to eBay", 409, change(bench, ebay, "resume"), { relayed: true });
  for (const body of [" ", "{}", "null", "\ufeff\ufeff"])
    await compare.same(`one that says ${JSON.stringify(body)}`, 400, change(bench, again.whole, "resume", body));
  for (const value of [{}, { maxRowsPerBatch: 0 }, { maxRowsPerBatch: 500, more: 1 }, []]) {
    await inForce(bench, imports, value);
    await forgotten();
    await refuses(bench, "one without a policy", again.whole, "required-policy-incomplete");
  }
  compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
  await inForce(bench, imports, { maxRowsPerBatch: 1 });
  await forgotten();
  await settled(bench, "a connection with a policy", again.whole, "resume");
  await withdrawn(bench, imports);
  await forgotten();
  await settled(bench, "the pause of one without it", again.whole, "pause");
  await everyCaller(bench, "channels.manage", [
    ["POST", `${one("nobody")}/resume`, 404, { body: "" }],
    ["POST", `${one("nobody")}/resume`, 400],
  ]);
}

const closing = "channel_tcgplayer_seller_binding_accounts";
/** The account closes, on both sides, and is open again. */
export const closes = (bench: Bench, account: string) =>
  everywhere(
    bench,
    `INSERT INTO ${closing} (account_id, closed_at) VALUES ($1, now())
      ON CONFLICT (account_id) DO UPDATE SET closed_at = now()`,
    [account],
  );
export const reopens = (bench: Bench, account: string) =>
  everywhere(bench, `UPDATE ${closing} SET closed_at = NULL WHERE account_id = $1`, [account]);

/** A seller connects a channel, which each side gives a name of its own. */
export async function connects(bench: Bench) {
  const { compare, at } = bench;
  const made: Answers[] = [];
  for (const door of doors) {
    const before = await stored(bench);
    const answers = await compare.same(`a connection, ${door}`, 201, connect(bench), { door });
    made.push(answers);
    const { status, allowedActions } = answers.native.json<Told>();
    const right = status === "pending-setup" && allowedActions.join() === "disconnect";
    compare.note("a connection that is new", right ? null : `is ${status}`);
    compare.note("a connection that is new", (await stored(bench)) - before === 1 ? null : "is not one event");
  }
  for (const [n, answers] of made.entries()) {
    const of = (side: Side) => one(answers[side].json<Told>().connectionId);
    const door = doors[1 - n]!;
    await compare.same("a new connection, as it is read", 200, (side) => at(of(side), "owner"), { door });
    for (const what of ["pause", "resume"])
      await compare.same(
        `the ${what} of a new connection`,
        409,
        (side) => at(`${of(side)}/${what}`, "owner", { method: "POST" }),
        {
          door,
        },
      );
  }
  const before = await stored(bench);
  for (const [name, status, body] of [
    ["no body", 400, ""],
    ["no JSON", 400, "{"],
    ["null", 400, "null"],
    ["a list", 400, []],
    ["no channel", 400, {}],
    ["a channel that is none", 400, { providerKey: null }],
    ["a channel in capitals", 400, { providerKey: "TCGplayer" }],
    ["a long channel", 400, { providerKey: "a".repeat(200) }],
    ["a word more", 400, { providerKey: "tcgplayer", environment: "production" }],
    ["eBay", 400, { providerKey: "ebay" }],
    ["a channel nobody knows", 409, { providerKey: "card-market" }],
    ["a mark before it", 201, `\ufeff{"providerKey":"tcgplayer"}`],
  ] as const) {
    if (status === 201) compare.note("what was refused", (await stored(bench)) === before ? null : "was stored");
    for (const door of doors)
      await compare.same(`a connection with ${name}, ${door}`, status, connect(bench, body), { door });
  }
  await closes(bench, accounts.stranger);
  for (const door of doors)
    await compare.same(`a connection of an account that closed, ${door}`, 409, connect(bench, undefined, "stranger"), {
      door,
    });
  await reopens(bench, accounts.stranger);
  await everyCaller(bench, "channels.manage", [
    ["POST", all, 400],
    ["POST", all, 409, { body: { providerKey: "card-market" } }],
  ]);
}

const identities = "event_configuration_store_identity";
/** Marketplace puts listings on sale by these connections from now on, and is asked before one changes. */
export async function granted({ databases }: Bench, ...to: readonly number[]) {
  type Identity = Readonly<{ store_id: string; incarnation: string }>;
  for (const side of sides) {
    const [pool, marketplace] = [databases.on(side, context), databases.on(side, "marketplace")];
    const identity = async (of: PgTransactionalPool, name: string) => {
      await of.query(
        `INSERT INTO ${identities} (singleton, store_id, incarnation) VALUES (true, $1, gen_random_uuid()::text)
          ON CONFLICT DO NOTHING`,
        [name],
      );
      return (await of.query<Identity>(`SELECT store_id, incarnation FROM ${identities}`)).rows[0]!;
    };
    const { incarnation: sourceIncarnation } = await identity(pool, context);
    const { store_id: storeId, incarnation } = await identity(marketplace, "marketplace");
    const consumer = { storeId, incarnation };
    const epochs = createPostgresConfigurationEpochStore({
      pool,
      sourceIncarnation,
      consumers: [{ identity: consumer, pool: marketplace }],
      readCanonicalCreation: async () => ({ kind: "CREATED", sourceIncarnation, keyCreationEpoch: 0 }),
    });
    for (const connection of to) await epochs.registerConsumer(`connection/${named(connection)}`, consumer);
  }
}

const journal = "event_configuration_guard_history";
/** The kinds of the last records of a connection's journal on the native side, oldest first. */
const lastOf = async ({ databases }: Bench, connection: number) => {
  const { rows } = await databases.on("native", context).query<{
    kind: string;
  }>(`SELECT record->>'kind' AS kind FROM ${journal} WHERE role = 'source' AND key = $1 ORDER BY sequence DESC LIMIT 1`, [`connection/${named(connection)}`]);
  return rows[0]?.kind;
};

/** What was closed before connections changed, on both sides. A digest is of all before it. */
export async function journals(bench: Bench) {
  const { compare, databases } = bench;
  const both = [context, "marketplace"] as const;
  for (const of of both) {
    const on = (side: Side) => databases.on(side, of);
    const rows = await compare.rows(
      `the journals of ${of}`,
      on,
      `SELECT concat_ws(' ', role, key, sequence, record::text) AS row FROM ${journal} ORDER BY role, key, sequence`,
    );
    compare.note(`the journals of ${of} at all`, rows > 0 ? null : "none");
    await compare.rows(
      `who ${of} is`,
      on,
      `SELECT to_jsonb(row)::text AS row FROM ${identities} row ORDER BY store_id`,
    );
  }
  await chained(bench, sides, both);
}

/** A grant that rests on a connection has ended before the connection changes, or nothing changes. */
export async function grants(bench: Bench) {
  const { compare, databases } = bench;
  const { whole } = again;
  await granted(bench, whole, again.second);
  for (const door of doors) {
    const other = door === "front" ? "back" : "front";
    await settled(bench, "a connection Marketplace sells by", whole, "resume", { door });
    await granted(bench, whole);
    await settled(bench, "the pause of one Marketplace sells by", whole, "pause", { door });
    await settled(bench, "its pause, again", whole, "pause", { door: other, events: 0 });
    await granted(bench, whole);
  }
  await journals(bench);

  // Marketplace cannot say that it knows, so nothing changes, and what one host began the other goes on with.
  const elsewhere = async (sql: string) => {
    for (const side of sides) await databases.on(side, "marketplace").query(sql);
  };
  for (const [n, table] of [journal, identities].entries()) {
    const [here, there] = n ? (["back", "front"] as const) : doors;
    const what = n ? "pause" : "resume";
    const seen = await version(bench, whole);
    await elsewhere(`ALTER TABLE ${table} RENAME TO ${table}_away`);
    for (const door of [here, there]) {
      const { native } = await compare.same(`a ${what} without ${table}, ${door}`, 409, change(bench, whole, what), {
        door,
      });
      const told = () => native.json<Readonly<{ error: Readonly<{ code: string }> }>>().error.code;
      expected(bench, `a ${what} without ${table}`, native, told, "connection-change-pending");
    }
    await elsewhere(`ALTER TABLE ${table}_away RENAME TO ${table}`);
    compare.note(`a ${what} without ${table}`, (await version(bench, whole)) === seen ? null : "is stored");
    compare.note(`the journal without ${table}`, (await lastOf(bench, whole)) === "APPLIED" ? "is not closing" : null);
    await settled(bench, `a ${what} once there is ${table}`, whole, what, { door: there });
    compare.note(`the journal with ${table}`, (await lastOf(bench, whole)) === "APPLIED" ? null : "is still closing");
    await granted(bench, whole);
  }
  // One that does not answer is not waited for.
  await held.blocking(
    bench,
    (client) => client.query("LOCK TABLE event_configuration_journal_heads IN ACCESS EXCLUSIVE MODE"),
    () => compare.same("a resume while Marketplace does not answer", 409, change(bench, whole, "resume")),
    "marketplace",
  );
  await settled(bench, "a resume once Marketplace answers", whole, "resume", { door: "back" });
  await settled(bench, "the last pause", whole, "pause");
  await align(bench);
  await journals(bench);

  // What a connection rests on is held for a moment.
  await held.blocking(
    bench,
    (client: PgPoolClient) =>
      client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream(whole)]),
    async (release) => {
      const asked = compare.same("a resume that waits for a moment", 200, change(bench, whole, "resume"));
      await held.waiting(bench, context);
      await release();
      await asked;
    },
    context,
  );
  await settled(bench, "the pause after it", whole, "pause");
  for (const [n, what] of (["resumed", "paused"] as const).entries()) {
    const ask = change(bench, whole, n ? "pause" : "resume");
    for (const death of deaths(`channels.connection.${what}`)) {
      await dies(bench, death, ask, 500);
      // Where it is stored, there is nothing left to do.
      if (death[2]) await compare.same(`what was ${what} by a host that died`, n ? 200 : 409, ask);
    }
  }
  const [first] = deaths("channels.connection.resumed");
  await leaves(bench, first[1], change(bench, whole, "resume"), 1);
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" });
  await granted(bench, whole);
  await settled(bench, "a pause with one connection", whole, "pause");
  await settled(bench, "a resume with one connection", whole, "resume");
  await compare.same("a new one with one connection", 201, connect(bench));
  await bench.restart();
  await settled(bench, "a pause after it", whole, "pause", { door: "back" });
  await align(bench);
  await journals(bench);
}

const isTransition = (text: string) => text.includes('"invalid-transition"');
const recorded = (kind: string): Caught => ({
  table: journal,
  on: `AFTER INSERT ON ${journal} DEFERRABLE INITIALLY DEFERRED`,
  when: `NEW.record->>'kind' = '${kind}'`,
  kind: "CONSTRAINT",
});

/** The host dies at each step, and many ask at once, on the native side alone. */
export async function failures(bench: Bench) {
  const { compare } = bench;
  const { whole } = again;
  let isPaused = true;
  for (const [name, of, kind, isStored] of [
    ["before Marketplace knows", "marketplace", "CLOSED_THROUGH", false],
    ["as Marketplace knows", "marketplace", "CLOSED_THROUGH", true],
    ["before it is known that it knows", context, "RECEIPT", false],
    ["as it is known that it knows", context, "RECEIPT", true],
  ] as const)
    for (const door of doors) {
      await granted(bench, whole);
      const seen = await version(bench, whole);
      const ask = change(bench, whole, isPaused ? "resume" : "pause");
      await strike(bench, of, `${name}, ${door}`, ask, recorded(kind), isStored);
      compare.note(`what is stored ${name}`, (await version(bench, whole)) === seen ? null : "is an event");
      await compare.alone(`the change ${name}, again`, "native", ask, door, 200);
      compare.note(`the change ${name}`, (await version(bench, whole)) === seen + 1 ? null : "is not one event");
      isPaused = !isPaused;
    }
  // At this host alone, those that come too late leave nothing to do for the next change.
  for (let round = 0; round < 4; round += 1) {
    await granted(bench, whole);
    const seen = await version(bench, whole);
    const ask = change(bench, whole, isPaused ? "resume" : "pause");
    const answers = await Promise.all(times(() => ask).map((one) => compare.alone("one of many", "native", one)));
    for (const { status, text } of answers)
      compare.note("one change many times here", status === 200 || (isPaused && isTransition(text)) ? null : text);
    compare.note("one change many times here", answers.some(({ status }) => status === 200) ? null : "is not made");
    compare.note("one change many times here", (await version(bench, whole)) === seen + 1 ? null : "is not one event");
    const left = await lastOf(bench, whole);
    compare.note("the journal of many here", left === "APPLIED" ? null : `ends with ${left}`);
    isPaused = !isPaused;
  }
  for (let round = 0; round < 4; round += 1) {
    await granted(bench, whole);
    const seen = await version(bench, whole);
    const asks: readonly Ask[] = times(() => change(bench, whole, isPaused ? "resume" : "pause"));
    await crowd(bench, "one change many times", [200, 409, 500], asks, () => 1);
    compare.note("one change many times", (await version(bench, whole)) === seen + 1 ? null : "is not one event");
    isPaused = !isPaused;
    // The next change finishes what is left to do.
    if ((await lastOf(bench, whole)) === "APPLIED") continue;
    await compare.alone(
      "the change after many",
      "native",
      change(bench, whole, isPaused ? "resume" : "pause"),
      "front",
      200,
    );
    isPaused = !isPaused;
  }
  const kept = await count(bench, `SELECT count(*) FROM ${journal} WHERE role = 'source'`);
  compare.note("the journal of many", kept > 0 ? null : "is empty");
  await chained(bench, ["native"], [context, "marketplace"]);
}

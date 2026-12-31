import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createPostgresEventStore, type PgPoolClient } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, type Bench } from "./bench";
import { accounts, id, refusal, type CallerName } from "./callers";
import { holding, trap, until, type Caught } from "./collections-failures";
import { readable, send, type Answer, type Answers, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import * as fresh from "./freshness";
import { managingAgent, platformAgent } from "./identity-fixtures";
import { users } from "./identity-members";
import { publicHost } from "./hosts";

export const attempts = "/account-management/attempts";
const own = id("usr", 1);
const stream = `identity.user-${own}`;
/** A question that is whole. */
export const whole = `action=update-user&target=${own}`;

/** What the caller becomes here. None of it may be logged. */
export const names = ["Maren Holloway", "Maren Tidewell", 'Quoted \\"Maren', "Lost Maren"] as const;

/** One key for a word, the same in every run. */
export const keyOf = (word: string) =>
  `0f8fad5b-d9cb-4a3b-8c1d-${Buffer.from(word.padEnd(6, ".")).toString("hex").slice(-12)}`;

const person = (displayName: unknown, givenName: unknown = "Maren", familyName: unknown = "H") => ({
  displayName,
  givenName,
  familyName,
});

type Who = Readonly<{ caller?: CallerName; user?: string }>;

/** A change of a name with a key. */
const change = ({ at }: Bench, key: string, body: unknown, { caller = "owner", user = own }: Who = {}) =>
  at(`${users}/${user}`, caller, { method: "PUT", body, headers: { "Idempotency-Key": key } });

/** The question what came of one. */
export const look = ({ at }: Bench, key: string | null, query: string = whole, caller: CallerName = "owner") =>
  at(`${attempts}${query && `?${query}`}`, caller, key === null ? {} : { headers: { "Idempotency-Key": key } });

export type Told = Readonly<{
  outcome: string;
  code?: string;
  newlyCommitted?: boolean;
  current?: Readonly<{ version: number }>;
  destination?: string;
}>;

const afterWrite = /afterWrite=([^"\\]+)/u;
const written = (text: string) =>
  JSON.parse(decodeURIComponent(decodeURIComponent(afterWrite.exec(text)![1]!))) as Readonly<{ observedAtMs: number }>;

/** An answer with what its destination waits for in sight, and without the time that was asked at. */
const told = ({ text }: Answer) =>
  readable(text).replace(afterWrite, () => JSON.stringify({ ...written(text), observedAtMs: 0 }));

/**
 * What proves an event that says when it was made or what a program signs in with. Whether it is right shows when the
 * other host answers from it.
 */
const proof = ({ status, json }: Answer) => {
  if (status !== 200) return null;
  const { receipt } = json<{
    receipt?: Readonly<{ category: string; events: readonly Readonly<{ digest: string }>[] }>;
  }>();
  const isOwn = ["shipping-address-book", "consent", "api-key"].includes(receipt?.category ?? "");
  return isOwn ? receipt!.events.map(({ digest }) => digest) : null;
};

/** Asks both sides, and notes what the native one says of it when that is not `expected`. */
export const same = async (...asked: Parameters<typeof both>) => (await both(...asked)).native.json<Told>();

/** The same, for what each side said. */
export async function both(
  bench: Bench,
  name: string,
  status: number,
  ask: Ask | ((side: Side) => Ask),
  expected: Partial<Told> = {},
  door: "front" | "back" = "front",
  relayed = door === "back",
): Promise<Answers> {
  const { compare } = bench;
  const answers = await compare.same(name, status, ask, { door, relayed, told, hashOf: proof });
  const { native } = answers;
  const is = native.json<Told>();
  for (const [field, value] of Object.entries(expected)) {
    const found = is[field as keyof Told];
    compare.note(name, found === value ? null : `${field} is ${JSON.stringify(found)}`);
  }
  if (is.destination?.includes("afterWrite")) {
    const late = Math.abs(Date.now() - written(native.text).observedAtMs);
    compare.note(name, late < 30_000 ? null : `was observed ${late} ms away`);
  }
  return answers;
}

export const refusedFor = (code: string) => ({ outcome: "not-recorded", code });
export const invalid = refusedFor("validation-failed");
export const unknown = { outcome: "indeterminate", code: "INDETERMINATE" };
export const nothing = refusedFor("not-recorded");
export const isNew = { outcome: "committed", newlyCommitted: true };
export const isOld = { outcome: "committed", newlyCommitted: false };
export const conflict = (code: string) => ({ outcome: "conflict", code });

/** How many events the native side has. */
export const events = async (
  { databases }: Bench,
  side: Side = "native",
  context: PlatformApiContextName = "identity",
) =>
  Number(
    (await databases.on(side, context).query<{ count: string }>("SELECT count(*) FROM event_store_events")).rows[0]!
      .count,
  );

export async function refused(bench: Bench) {
  const { compare } = bench;
  const before = await events(bench);
  const key = keyOf("none");
  const good = person(names[0]);
  for (const [name, status, ask, expected] of [
    ["a body that is no JSON", 500, change(bench, key, "{"), {}],
    ["no body", 500, change(bench, key, ""), {}],
    ["no JSON and no key", 500, change(bench, "", "{"), {}],
    ["an empty key", 400, change(bench, "", good), refusedFor("interruption-safe-client-required")],
    ["a key of another kind", 400, change(bench, id("att", 1), good), refusedFor("interruption-safe-client-required")],
    ["a key of another version", 400, change(bench, key.replace("-4", "-7"), good), {}],
    ["null", 400, change(bench, key, "null"), invalid],
    ["a list", 400, change(bench, key, []), invalid],
    ["a text", 400, change(bench, key, '"x"'), invalid],
    ["a number for a name", 400, change(bench, key, person(7)), invalid],
    ["a field nobody knows", 400, change(bench, key, { ...good, status: "active" }), invalid],
    ["a name that is too long", 400, change(bench, key, person("x".repeat(1_001))), invalid],
    ["another's id that is too long", 400, change(bench, key, good, { user: `usr_${"1".repeat(97)}` }), invalid],
    ["the id of an account", 400, change(bench, key, good, { user: accounts.owner }), {}],
    ["a name that is empty", 400, change(bench, key, person("")), {}],
    ["a name of spaces", 400, change(bench, key, person(" \t\u00a0\ufeff")), {}],
    ["no name", 400, change(bench, key, {}), {}],
    ["somebody else", 403, change(bench, key, good, { user: id("usr", 3) }), refusedFor("authorization_forbidden")],
    ["somebody nobody is", 403, change(bench, key, good, { user: id("usr", 99) }), {}],
    // What the caller may change is their own, and this one's history does not begin.
    ["somebody else, by an administrator", 503, change(bench, key, good, { caller: "platform admin" }), unknown],
    [
      "an administrator's own name",
      503,
      change(bench, key, good, { caller: "platform admin", user: id("usr", 9) }),
      unknown,
    ],
  ] as const)
    await same(bench, `a change of ${name}`, status, ask, expected);
  for (const caller of ["owner", "platform admin"] as const)
    await same(bench, `what came of nothing, for the ${caller}`, 200, look(bench, key, whole, caller), nothing);
  const after = await events(bench);
  compare.note("refused changes", after === before ? null : `stored ${after - before}`);
}

export async function renamed(bench: Bench) {
  const { compare, at } = bench;
  const [first, second, third, fourth] = ["first", "second", "third", "fourth"].map(keyOf) as [
    string,
    string,
    string,
    string,
  ];
  const [one, other] = [person(` ${names[0]}\u00a0`), person(names[1])];
  const { current } = await same(bench, "a first change", 200, change(bench, first, one), isNew);
  const version = current!.version;
  for (const door of ["front", "back"] as const) {
    await same(bench, `the first again, ${door}`, 200, change(bench, first, one), isOld, door);
    await same(bench, `the first in capitals, ${door}`, 200, change(bench, first.toUpperCase(), one), isOld, door);
    const another = conflict("attempt-hash-conflict");
    await same(bench, `the first key for another name, ${door}`, 409, change(bench, first, other), another, door);
    const empty = change(bench, first, person(""));
    await same(bench, `the first key for no name, ${door}`, 409, empty, another, door);
    const elsewhere = change(bench, first, one, { user: id("usr", 3) });
    await same(bench, `the first key for somebody else, ${door}`, 403, elsewhere, {}, door);
    await same(bench, `what came of the first, ${door}`, 200, look(bench, first), isOld, door);
    const asked = look(bench, first, whole, managingAgent as CallerName);
    await same(bench, `what came of the first, to an agent, ${door}`, 200, asked, isOld, door);
    await same(bench, `what came of the first, to a stranger, ${door}`, 200, look(bench, first, whole, "stranger"));
  }

  const before = await events(bench);
  const quiet = await same(bench, "the name they have", 200, change(bench, second, person(names[0])), isNew);
  compare.note("the name they have", quiet.current!.version === version ? null : "is stored again");
  compare.note("the name they have", (await events(bench)) === before + 1 ? null : "has no receipt of its own");
  await same(bench, "the name they have, again", 200, change(bench, second, person(names[0])), isOld);

  // What one host stored, the other answers from.
  const { current: later } = await same(bench, "by the host behind", 200, change(bench, third, other), isNew, "back");
  compare.note("by the host behind", later!.version === version + 1 ? null : `is version ${later!.version}`);
  await same(bench, "by the host behind, again", 200, change(bench, third, other), isOld);
  await same(bench, "by the host behind, looked up", 200, look(bench, third), isOld);
  const since = await same(bench, "the first after another", 200, look(bench, first), isOld);
  compare.note("the first after another", since.current!.version === version + 1 ? null : "is told as it was");

  const odd = person(names[2], "\u00e9\u{1f0a1}\u2028<&>'", "\\ %25 \r\n\t");
  await same(bench, "an odd name", 200, change(bench, fourth, odd), isNew);
  await same(bench, "an odd name, again", 200, change(bench, fourth, odd), isOld, "back");
  const zero = keyOf("a zero");
  const unstorable = change(bench, zero, '{"displayName":"a\\u0000b"}');
  await same(bench, "a name that cannot be stored", 503, unstorable, unknown);
  await same(bench, "what came of a name that cannot be stored", 200, look(bench, zero), nothing);

  const theirs = { caller: "stranger", user: id("usr", 3) } as const;
  const stranger = await same(bench, "a stranger's name", 200, change(bench, first, one, theirs), isNew);
  compare.note("a stranger's name", stranger.current!.version === 5 ? null : `is ${stranger.current!.version}`);
  const position = Number(
    (
      await bench.databases
        .on("native", "identity")
        .query<{ last: string }>("SELECT max(global_position) AS last FROM event_store_events")
    ).rows[0]!.last,
  );
  const read = `${users}/${own}`;
  await compare.same("a new name before it is applied", 503, fresh.after(bench, read, { identity: position }));
  await bench.sync();
  const { native } = await compare.same("a new name", 200, fresh.after(bench, read, { identity: position }));
  const shown = native.json<Readonly<{ display_name: string }>>().display_name;
  compare.note("a new name", shown === names[2] ? null : "is not shown");
  await compare.same("a new name without a wait", 200, at(read, "owner"));
}

export async function looked(bench: Bench) {
  const { compare } = bench;
  const key = keyOf("first");
  for (const [query, expected] of [
    [whole, isOld],
    [`target=${own}&action=update-user`, isOld],
    [`action=update%2Duser&target=%75sr_${own.slice(4)}`, isOld],
    ["", nothing],
    ["action=update-user", nothing],
    [`target=${own}`, nothing],
    ["action=update-user&target=", nothing],
    ["action=&target=", nothing],
    [`action=Update-User&target=${own}`, nothing],
    [`action=toString&target=${own}`, nothing],
    [`${whole}&target=${own}`, nothing],
    [`${whole}&action=update-user`, nothing],
    [`${whole}&more=1`, nothing],
    [`${whole}&`, isOld],
    [`${whole}&more`, nothing],
    [`action=update-user&target=${accounts.owner}`, nothing],
    [`action=update-user&target=${own}+`, nothing],
    [`action=update-user&target=usr_${"1".repeat(97)}`, nothing],
    [`action=update-user&target=${id("usr", 3)}`, nothing],
    [`action=update-user&target=${id("usr", 99)}`, nothing],
  ] as const) {
    const title = `what came of ${query || "nothing"}`;
    await same(bench, title, 200, look(bench, key, query), expected);
  }
  for (const [name, other] of [
    ["no key", null],
    ["an empty key", ""],
    ["a key of another kind", id("att", 1)],
    ["a key nobody used", keyOf("unused")],
  ] as const)
    await same(bench, `what came of ${name}`, 200, look(bench, other), nothing);
  const { native } = await compare.same(
    "only the head",
    200,
    { ...look(bench, key), method: "HEAD" },
    {
      told: () => "",
    },
  );
  compare.note("only the head", native.text === "" ? null : "has a body");
}

export async function callers(bench: Bench) {
  const { compare, fixture } = bench;
  const mine = ["owner", "owner by bearer", "owner beside cookies nobody can decode", managingAgent];
  for (const [n, [name, caller]] of Object.entries(fixture.callers).entries()) {
    const key = keyOf(`who ${n}`);
    const who = { caller: name as CallerName };
    // The administrator's own history starts before they were made.
    const other = ["platform admin", platformAgent].includes(name) ? 503 : 403;
    const status = refusal(caller, "security.manage") ?? (mine.includes(name) ? 200 : other);
    await same(bench, `a change by ${name}`, status, change(bench, key, person(names[1], String(n)), who));
    await same(
      bench,
      `what came of it, to ${name}`,
      caller.may === null ? 401 : 200,
      look(bench, key, whole, who.caller),
      {
        ...(status === 200 ? isOld : caller.may === null ? {} : nothing),
      },
    );
  }
  // Those with a history of their own, and one without any.
  for (const [n, caller] of [
    [4, "recovery"],
    [7, "manager"],
    [8, "fulfillment member"],
  ] as const) {
    const refusedBy = refusal(fixture.callers[caller], "security.manage");
    const status = refusedBy ?? (n === 7 ? 200 : 409);
    const ask = change(bench, keyOf(`own ${n}`), person(names[1]), { caller, user: id("usr", n) });
    await same(bench, `their own name, by the ${caller}`, status, ask, {
      ...(status === 409 ? conflict("owner-state-conflict") : {}),
    });
  }
  compare.note("somebody whom nobody made", refusal(fixture.callers.recovery, "security.manage") && "may not try");
}

/**
 * Breaks what a change stored, on both sides, while `during` runs: its receipt, the name before which that is, or the
 * event that so many were stored after.
 */
export async function broken(
  { databases }: Bench,
  what: "receipt" | "name" | number,
  column: "payload" | "event_type" | "performed_by_user_id" | "tenant_id",
  value: string,
  during: () => Promise<void>,
) {
  const type = column === "payload" ? "jsonb" : "text";
  const back: (() => Promise<unknown>)[] = [];
  for (const side of sides) {
    const db = databases.on(side, "identity");
    const { rows } = await db.query<{ event_id: string; was: string }>(
      `SELECT event_id, ${column}::text AS was FROM event_store_events ORDER BY global_position DESC LIMIT 1 OFFSET $1`,
      [typeof what === "number" ? what : what === "receipt" ? 1 : 0],
    );
    const { event_id, was } = rows[0]!;
    await db.query(`UPDATE event_store_events SET ${column} = ${value} WHERE event_id = $1`, [event_id]);
    back.push(() =>
      db.query(`UPDATE event_store_events SET ${column} = $2::text::${type} WHERE event_id = $1`, [event_id, was]),
    );
  }
  await during();
  for (const restore of back) await restore();
}

export async function damaged(bench: Bench) {
  const key = keyOf("broken");
  const body = person(names[0], "Broken");
  await same(bench, "a change before the damage", 200, change(bench, key, body), isNew);
  const both = async (name: string, status: number, expected: Partial<Told>) => {
    for (const door of ["front", "back"] as const) {
      await same(bench, `a change with ${name}, ${door}`, status, change(bench, key, body), expected, door);
      await same(bench, `what came of it with ${name}, ${door}`, 200, look(bench, key), expected, door);
    }
  };
  for (const [name, what, column, value] of [
    ["a receipt that says more", "receipt", "payload", "payload || '{\"more\": 1}'"],
    ["a receipt of another version", "receipt", "payload", "jsonb_set(payload, '{committedVersion}', '1')"],
    ["a receipt of another result", "receipt", "payload", "jsonb_set(payload, '{result,status}', '\"suspended\"')"],
    ["a receipt of another kind", "receipt", "event_type", "'identity.user.suspended'"],
    ["a receipt somebody else made", "receipt", "performed_by_user_id", `'${id("usr", 3)}'`],
    ["a receipt of another tenant", "receipt", "tenant_id", "'tnt_other'"],
    ["a name that is not the one proven", "name", "payload", 'payload || \'{"givenName": "Other"}\''],
    ["an event that is not the one proven", "name", "event_type", "'identity.user.suspended'"],
    ["an event nobody knows", "name", "event_type", "'identity.user.renamed'"],
    ["an event of another tenant", "name", "tenant_id", "'tnt_other'"],
  ] as const)
    await broken(bench, what, column, value, () => both(name, 503, unknown));
  await both("nothing broken", 200, isOld);

  const move = async (n: number) => {
    for (const side of sides)
      await bench.databases
        .on(side, "identity")
        .query("UPDATE event_store_streams SET current_version = current_version + $1 WHERE stream_id = $2", [
          n,
          stream,
        ]);
  };
  for (const [name, by] of [
    ["a history that is shorter than its head says", 1],
    ["a history that is longer than its head says", -1],
  ] as const) {
    await move(by);
    await both(name, 503, unknown);
    await same(bench, `a new change with ${name}`, 503, change(bench, keyOf("later"), body), unknown);
    await move(-by);
  }
  await both("everything as it was", 200, isOld);
}

/** Holds something on both sides, in a transaction each, until `during` lets it go. */
export async function blocking<T>(
  { databases }: Bench,
  hold: (client: PgPoolClient, side: Side) => Promise<unknown>,
  during: (release: () => Promise<void>) => Promise<T>,
  context: PlatformApiContextName = "identity",
): Promise<T> {
  const clients = await Promise.all(sides.map((side) => databases.on(side, context).connect()));
  try {
    for (const [index, client] of clients.entries()) {
      await client.query("BEGIN");
      await hold(client, sides[index]!);
    }
    return await during(async () => {
      for (const client of clients) await client.query("COMMIT");
    });
  } finally {
    for (const client of clients) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
}

/** Until somebody waits for a lock on each side. */
export const waiting = ({ databases }: Bench, context: PlatformApiContextName = "identity") =>
  until("the wait of both sides", async () => {
    const all = await Promise.all(
      sides.map(async (side) => {
        const { rows } = await databases.on(side, context).query<{
          waits: boolean;
        }>("SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waits");
        return rows[0]?.waits === true;
      }),
    );
    return all.every(Boolean);
  });

/**
 * Gives the next event the same position on both sides. The TypeScript API takes one for its receipt
 * before it finds the name held, and the native host finds that out first; one that nobody uses means nothing.
 */
export async function align({ databases }: Bench, context: PlatformApiContextName = "identity") {
  const next = await Promise.all(
    sides.map(async (side) => {
      const sql = "SELECT nextval('event_store_events_global_position_seq')::text AS next";
      return Number((await databases.on(side, context).query<{ next: string }>(sql)).rows[0]!.next);
    }),
  );
  for (const side of sides)
    await databases
      .on(side, context)
      .query("SELECT setval('event_store_events_global_position_seq', $1)", [Math.max(...next)]);
}

export async function heldUp(bench: Bench) {
  const { databases } = bench;
  const body = person(names[1], "Held");
  const start = await same(bench, "a change before the wait", 200, change(bench, keyOf("before"), body), isNew);
  const version = start.current!.version;
  const row = (client: PgPoolClient) =>
    client.query("SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE", [stream]);

  const long = change(bench, keyOf("long"), person(names[1], "Long"));
  const overtaken = conflict("owner-version-conflict");
  const kept = await blocking(bench, row, () => same(bench, "a name that is held for long", 409, long, overtaken));
  const isAsItWas = kept.current?.version === version;
  bench.compare.note("a name that is held for long", isAsItWas ? null : `is ${JSON.stringify(kept.current)}`);
  await same(bench, "what came of a name that is held for long", 200, look(bench, keyOf("long")), nothing);
  await align(bench);

  const table = (client: PgPoolClient) => client.query("LOCK TABLE event_store_streams IN ACCESS EXCLUSIVE MODE");
  await blocking(bench, table, async () => {
    await same(bench, "a change while everything is held", 503, long, unknown);
    await same(bench, "what came of a change while everything is held", 200, look(bench, keyOf("before")), unknown);
  });

  await blocking(bench, row, async (release) => {
    const asked = same(bench, "a name that is held for a moment", 200, long, isNew);
    await waiting(bench);
    await release();
    await asked;
  });

  const context = {
    tenantId: "tnt_identity",
    audit: { performedByUserId: own, forAccountId: accounts.owner },
  } as unknown as EventStoreContext;
  const another = (client: PgPoolClient, side: Side) =>
    createPostgresEventStore({ pool: databases.on(side, "identity") }).appendToStreamsInTransaction(client, [
      {
        streamId: stream,
        expectedVersion: version + 1,
        context,
        events: [{ eventType: "identity.user.profile-updated", payload: person(names[3]) as Record<string, string> }],
      },
    ]);
  const late = change(bench, keyOf("late"), person(names[1], "Late"));
  await blocking(bench, another, async (release) => {
    const asked = same(bench, "a name somebody else changes first", 409, late, overtaken);
    await waiting(bench);
    await release();
    const now = (await asked).current?.version;
    bench.compare.note("a name somebody else changes first", now === version + 2 ? null : `is version ${now}`);
  });
  await align(bench);
  await same(bench, "a name somebody else changed first, again", 200, late, isNew);
}

export const inserted = (event: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${event}'`,
});
export const receipt = "identity.account-management-mutation-attempt.committed";
const rename = "identity.user.profile-updated";
/** The commit itself, once all is written, the last event of it included. */
export const committing = (last: string): Caught => ({
  ...inserted(last),
  kind: "CONSTRAINT",
  on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
});

/** The host dies at `write`, before or while a change is committed, and the change is asked for again. */
export async function struck(
  bench: Bench,
  word: string,
  write: Caught,
  isStored: boolean,
  { key, ask, query }: Readonly<{ key: string; ask: Ask; query: string }>,
) {
  const { compare, databases } = bench;
  const native = databases.on("native", "identity");
  const undo = [await trap(native, !isStored, write)];
  if (!isStored) undo.push(await trap(databases.on("typescript", "identity"), true, write));
  await compare.alone(`the change on the other side, ${word}`, "typescript", ask, "front", isStored ? 200 : 503);
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, ask).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    compare.note(`the caller of the host that died, ${word}`, await answer);
  });
  await until("the end of the write", async () => {
    const busy = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return busy.rows[0]?.busy === false;
  });
  for (const drop of undo) await drop();
  await bench.restart();
  await same(bench, `what came of it after ${word}`, 200, look(bench, key, query), isStored ? isOld : nothing);
  await same(bench, `the change after ${word}`, 200, ask, isStored ? isOld : isNew);
  await same(bench, `the change after ${word}, once more`, 200, ask, isOld, "back");
}

/** The host dies before or while a change is committed, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, databases } = bench;
  const native = databases.on("native", "identity");
  for (const [word, write, isStored] of [
    ["rcpt", inserted(receipt), false],
    ["name", inserted(rename), false],
    ["commit", committing(rename), true],
  ] as const) {
    const key = keyOf(word);
    const ask = change(bench, key, person(names[0], `Crash ${word}`));
    await struck(bench, word, write, isStored, { key, ask, query: whole });
  }

  const key = keyOf("left");
  const ask = change(bench, key, person(names[0], "Left"));
  const before = await events(bench);
  const undo = await trap(native, false, inserted(rename));
  await holding(native, async (caught) => {
    const { path, headers, body } = ask;
    const text = JSON.stringify(body);
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      method: "PUT",
      path,
      headers: {
        ...headers,
        host: publicHost,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      },
    });
    left.on("error", () => {});
    left.end(text);
    await caught();
    left.destroy();
    // Long enough for the host to see it.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  await until("the change of a caller who left", async () => (await events(bench)) === before + 2);
  await undo();
  await compare.alone("the same change on the other side", "typescript", ask, "front", 200);
  await same(bench, "the change of a caller who left, looked up", 200, look(bench, key), isOld);
  await same(bench, "the change of a caller who left, again", 200, ask, isOld);
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function races(bench: Bench) {
  const { compare, databases } = bench;
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);
  const crowd = async (name: string, asks: readonly Ask[]) => {
    const before = await events(bench);
    // The TypeScript API says so when another is stored between its two reads of a history.
    const answers = await atOnce(bench, name, [200, 409, 503], asks);
    must(
      `${name}: unknown to the native host`,
      answers.filter(({ status }, n) => status === 503 && n % 2 === 0).length,
      0,
    );
    const committed = answers.filter(({ status }) => status === 200).map((answer) => answer.json<Told>());
    const made = committed.filter(({ newlyCommitted }) => newlyCommitted).length;
    must(`${name}: events`, (await events(bench)) - before, 2 * made);
    return made;
  };
  for (let n = 0; n < 3; n += 1) {
    const key = randomUUID();
    const one = change(bench, key, person(names[0], `Once ${n}`));
    must(
      "one key many times",
      await crowd(
        "one key many times",
        Array.from({ length: crowded }, () => one),
      ),
      1,
    );
    const { newlyCommitted } = (await compare.alone("one key, after all", "native", one, "front", 200)).json<Told>();
    compare.note("one key, after all", newlyCommitted === false ? null : "is new");
  }
  const many = Array.from({ length: crowded }, (_, n) => change(bench, randomUUID(), person(names[1], `At once ${n}`)));
  const made = await crowd("many keys for one name", many);
  compare.note("many keys for one name", made > 0 ? null : "nobody was first");
  for (const ask of many) await compare.alone("many keys, after all", "native", ask, "front", 200);
  const gaps = await databases.on("native", "identity").query<{ count: string }>(
    `SELECT count(*) FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
        HAVING max(stream_version) <> count(*)
          OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
  );
  must("gaps in a stream", Number(gaps.rows[0]!.count), 0);

  // Half a character is no JSON to the native host, and to PostgreSQL behind the other.
  const half = change(bench, randomUUID(), '{"displayName":"\\ud800"}');
  await compare.alone("a name of half a character", "typescript", half, "front", 503);
  await compare.alone("a name of half a character", "native", half, "front", 500);
}

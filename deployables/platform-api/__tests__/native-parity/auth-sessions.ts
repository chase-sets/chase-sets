import { module as authModule } from "@chase-sets/auth";
import { administers, manages, mover, session, spare, store, type Spare } from "./auth-fixtures";
import { all, of } from "./auth-reads";
import { atOnce, everyCaller, type Bench } from "./bench";
import { accounts, id, type CallerName } from "./callers";
import { strike, trap, until, type Caught } from "./collections-failures";
import type { Ask, Door } from "./compare";
import { sides } from "./databases";

type Told = Readonly<{ id: string; version: number; status: string }>;
type By = CallerName | Readonly<{ headers: Readonly<Record<string, string>> }>;

const doors = ["front", "back"] as const satisfies readonly Door[];
const revoked = "auth.session.revoked";
const switched = "auth.session.account-switched";

const post = ({ at }: Bench, path: string, by: By, body: unknown = {}) =>
  typeof by === "string"
    ? at(path, by, { method: "POST", body })
    : at(path, "nobody", { method: "POST", body, headers: by.headers });
const revoke = (bench: Bench, one: string, by: By = spare.witness) => post(bench, `${of(one)}/revoke`, by);
const move = (bench: Bench, one: string, body: unknown, by: By = spare.witness) =>
  post(bench, `${of(one)}/switch-account`, by, body);
const signOut = (bench: Bench, by: By) => post(bench, "/sign-out", by);
const to = (accountId: unknown) => ({ accountId });

/** Both answer 200, with this version and status. */
async function told(bench: Bench, name: string, ask: Ask, version: number, status: string, door: Door = "front") {
  const answers = await bench.compare.same(name, 200, ask, { door });
  const is = answers.native.json<Told>();
  bench.compare.note(name, is.version === version && is.status === status ? null : `is ${is.version} ${is.status}`);
}

async function refused(bench: Bench, name: string, status: number, code: string, ask: Ask, door: Door = "front") {
  const { native } = await bench.compare.same(name, status, ask, { door });
  bench.compare.note(name, native.text.includes(`"code":"${code}"`) ? null : `is ${native.text.slice(0, 200)}`);
}

/** How many events of a sign-in the native side has. */
async function events({ databases }: Bench, one: string, type?: string) {
  const sql = "SELECT count(*) FROM event_store_events WHERE stream_id = $1 AND ($2::text IS NULL OR event_type = $2)";
  const { rows } = await databases
    .on("native", "auth")
    .query<{ count: string }>(sql, [`auth.session-${one}`, type ?? null]);
  return Number(rows[0]!.count);
}

/** A sign-in of theirs lets nobody in any more, whoever ended it and whoever is asked. */
async function shut(bench: Bench, name: Spare) {
  const { headers } = spare[name];
  for (const door of doors) {
    await bench.compare.same(`${name} is over, ${door}`, 401, bench.at(all, "nobody", { headers }), { door });
    await bench.compare.same(`${name} signs out again, ${door}`, 401, signOut(bench, { headers }), { door });
  }
}

export async function changers(bench: Bench) {
  const { compare } = bench;
  // The sign-ins that began in their streams alone.
  await bench.sync();
  await everyCaller(bench, "security.manage", [
    ["POST", `${of(session.nobodys)}/revoke`, 404],
    ["POST", `${of(session.nobodys)}/switch-account`, 404],
  ]);
  const one = spare["ended by an administrator"].sessionId;
  const agent = { headers: manages };
  for (const [name, by] of [
    ["a stranger", "stranger"],
    ["the owner of the same account", "owner"],
    ["an agent of a colleague's", agent],
    ["an administrator's agent", { headers: administers }],
  ] as const) {
    await refused(bench, `ending another's by ${name}`, 403, "authorization_forbidden", revoke(bench, one, by));
    // Whose it is comes before what is asked.
    await refused(bench, `moving another's by ${name}`, 403, "authorization_forbidden", move(bench, one, "{", by));
  }
  // The route turns away who may manage no sign-ins before it looks whose this one is.
  for (const [name, ask] of [
    ["ending", revoke(bench, one, "manager")],
    ["moving", move(bench, one, "{", "manager")],
  ] as const) {
    const { native } = await compare.same(`${name} another's by a colleague`, 403, ask);
    compare.note(`${name} by a colleague`, native.text === '{"error":"Forbidden."}' ? null : "is another refusal");
  }
  await told(
    bench,
    "moving another's by an administrator",
    move(bench, one, to(accounts.stranger), "platform admin"),
    2,
    "active",
  );
  await told(bench, "ending another's by an administrator", revoke(bench, one, "platform admin"), 3, "revoked");
  await shut(bench, "ended by an administrator");

  await compare.same("one that never began, ended", 500, revoke(bench, session.current, "owner"));
  await compare.same("one that never began, moved", 500, move(bench, session.current, to(accounts.owner), "owner"));
  await compare.same("one that never began, by an agent", 500, revoke(bench, session.current, agent));
  await compare.same("nobody signs out", 401, signOut(bench, "nobody"));
  for (const by of ["checkout guest", "agent", "agent that sells"] as const)
    await compare.same(`${by} signs out`, 500, signOut(bench, by));
}

export async function moved(bench: Bench) {
  const { compare } = bench;
  const one = spare.moved.sessionId;
  const body = (sent: unknown, by?: By) => move(bench, one, sent, by);
  const bad = async (when: string, status?: 409) => {
    for (const [name, sent] of [
      ["no JSON", "{"],
      ["nothing", ""],
      ["null", "null"],
    ] as const)
      await compare.same(`moved by ${name} ${when}`, 500, body(sent));
    for (const [name, sent] of [
      ["no account", {}],
      ["an empty account", to("")],
      ["a null account", to(null)],
      ["a number", to(7)],
      ["a list", to([accounts.stranger])],
      ["a text", '"x"'],
      ["a list of its own", [accounts.stranger]],
    ] as const)
      await refused(
        bench,
        `moved to ${name} ${when}`,
        status ?? 400,
        status ? "session_not_active" : "validation_failed",
        body(sent),
      );
  };
  await bad("while it lasts");
  for (const account of [
    accounts.platform,
    "acc",
    ` ${accounts.stranger}`,
    "x".repeat(70_000),
    "\u0000",
    "\ud83d\ude00",
  ])
    await refused(bench, "moved where it may not go", 400, "session_account_unavailable", body(to(account)));
  await refused(bench, "moved to where it is", 409, "session_account_current", body(to(accounts.owner)));
  const before = await events(bench, one);
  compare.note("moves that are refused", before === 1 ? null : `stored ${before - 1}`);

  const more = { ...to(accounts.stranger), id: "x", why: null };
  await told(bench, "moved", body(more), 2, "active");
  for (const door of doors) {
    const again = body(to(accounts.stranger));
    await refused(bench, `moved there again, ${door}`, 409, "session_account_current", again, door);
  }
  await told(bench, "moved by the other host", body(to(accounts.recovery)), 3, "active", "back");
  await told(bench, "moved back", body(to(accounts.owner)), 4, "active");
  await told(bench, "ended after it was moved", revoke(bench, one), 5, "revoked");
  for (const door of doors) await told(bench, `ended twice, ${door}`, revoke(bench, one), 5, "revoked", door);
  await bad("once it is over", 409);
  await refused(bench, "moved once it is over", 409, "session_not_active", body(to(accounts.stranger)));
  await shut(bench, "moved");

  // One Auth has recorded the end of.
  const over = spare.over.sessionId;
  for (const side of sides)
    await authModule.createServices(bench.databases.on(side, "auth"), {}).sessions.commandHandler({
      streamId: `auth.session-${over}`,
      command: { type: "ExpireSession" },
      context: {
        tenantId: "tnt_identity",
        audit: { performedByUserId: id("usr", mover), forAccountId: accounts.owner },
      } as never,
    });
  await refused(bench, "ending one that ran out", 409, "session_not_active", revoke(bench, over));
  await refused(bench, "moving one that ran out", 409, "session_not_active", move(bench, over, to(accounts.stranger)));
  await shut(bench, "over");
}

/** What a sign-in may do goes by the account it is in now, whichever host moved it. */
export async function carried(bench: Bench) {
  const { compare, at } = bench;
  const away = spare["moves away"];
  const list = (headers: Readonly<Record<string, string>>) => at(all, "nobody", { headers });
  await compare.same("before it moves", 200, list(away.headers));
  await told(bench, "moves itself", move(bench, away.sessionId, to(accounts.stranger), away), 2, "active");
  for (const door of doors) await compare.same(`where it may do less, ${door}`, 403, list(away.headers), { door });
  await compare.same("wants to move back", 403, move(bench, away.sessionId, to(accounts.owner), away));
  await compare.same("wants to end itself by name", 403, revoke(bench, away.sessionId, away));
  await told(bench, "signs out where it is", signOut(bench, away), 3, "revoked");
  await shut(bench, "moves away");

  const strands = spare.strands;
  await told(
    bench,
    "moves where they are nobody",
    move(bench, strands.sessionId, to(accounts.recovery), strands),
    2,
    "active",
  );
  for (const door of doors) await compare.same(`where they are nobody, ${door}`, 401, list(strands.headers), { door });
  await compare.same("signs out where they are nobody", 401, signOut(bench, strands));
  await told(bench, "is fetched back", move(bench, strands.sessionId, to(accounts.owner), spare.witness), 3, "active");
  await compare.same("once it is back", 200, list(strands.headers));

  // Either host lets nobody in with what the other one ended.
  await told(bench, "signs out", signOut(bench, spare.left), 2, "revoked");
  await shut(bench, "left");
  await told(bench, "signs out at the other host", signOut(bench, spare["left behind"]), 2, "revoked", "back");
  await shut(bench, "left behind");
}

/** Marketplace was given a grant that rests on this sign-in. */
async function relied({ databases }: Bench, one: string) {
  const identity = store("marketplace");
  for (const side of sides) {
    const consumers = [{ identity, pool: databases.on(side, "marketplace") }];
    const services = authModule.createServices(databases.on(side, "auth"), { sessionConsumers: consumers });
    const source = await services.sessionEpochs!.source();
    await source.registerConsumer(`session/${one}`, identity);
  }
}

/** Marketplace is without one of its tables while `during` runs. */
async function without({ databases }: Bench, table: string, during: () => Promise<unknown>) {
  const rename = async (from: string, name: string) => {
    for (const side of sides) await databases.on(side, "marketplace").query(`ALTER TABLE ${from} RENAME TO ${name}`);
  };
  await rename(table, `${table}_away`);
  await during();
  await rename(`${table}_away`, table);
}

export async function relying(bench: Bench) {
  const { compare } = bench;
  const one = spare["relied on"].sessionId;
  await relied(bench, one);
  await told(bench, "one others rely on, moved", move(bench, one, to(accounts.stranger)), 2, "active");
  for (const [table, ask, version, status] of [
    ["event_configuration_guard_history", move(bench, one, to(accounts.owner)), 3, "active"],
    ["event_configuration_store_identity", revoke(bench, one), 4, "revoked"],
  ] as const) {
    await without(bench, table, async () => {
      for (const door of doors) await refused(bench, `a change without ${table}, ${door}`, 409, "conflict", ask, door);
    });
    const stored = await events(bench, one);
    compare.note(`a change without ${table}`, stored === version - 1 ? null : `left ${stored} events`);
    await told(bench, `a change with ${table} again`, ask, version, status, version === 3 ? "back" : "front");
  }
  await shut(bench, "relied on");

  // It stays as it is, and so do its grants, until they are closed.
  const other = spare["relied on and moved"];
  await relied(bench, other.sessionId);
  await without(bench, "event_configuration_journal_heads", async () => {
    await refused(bench, "signing out while others rely on it", 409, "conflict", signOut(bench, other));
    await compare.same("who could not sign out", 200, bench.at(all, "nobody", { headers: other.headers }));
  });
  await told(bench, "signing out at last", signOut(bench, other), 2, "revoked");
  await shut(bench, "relied on and moved");
}

export async function stalled(bench: Bench) {
  const { sessionId } = spare.held;
  const clients = await Promise.all(sides.map((side) => bench.databases.on(side, "auth").connect()));
  try {
    for (const client of clients) {
      await client.query("BEGIN");
      const lock = "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
      await client.query(lock, [`session/${sessionId}`]);
    }
    await refused(bench, "ending one that is held for long", 409, "conflict", revoke(bench, sessionId));
    const asked = told(bench, "ending one that is held for a moment", revoke(bench, sessionId), 2, "revoked");
    await until("the wait of both sides", async () => {
      const waits =
        "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS waits";
      const found = await Promise.all(clients.map((client) => client.query<{ waits: boolean }>(waits)));
      return found.every(({ rows }) => rows[0]?.waits === true);
    });
    for (const client of clients) await client.query("COMMIT");
    await asked;

    // The same where the events themselves are held.
    const { sessionId: other } = spare["held at its events"];
    for (const client of clients) {
      await client.query("BEGIN");
      const row = "SELECT FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
      await client.query(row, [`auth.session-${other}`]);
    }
    // Both say that somebody else was first, each in its own words.
    await bench.compare.same("ending one whose events are held for long", 409, revoke(bench, other), {
      told: ({ text }) => text.replace(/(?<="code":"conflict","message":)"[^"]+"/u, "null"),
    });
    for (const client of clients) await client.query("COMMIT");
    await told(bench, "ending one whose events were held", revoke(bench, other), 2, "revoked");
  } finally {
    for (const client of clients) {
      await client.query("ROLLBACK");
      client.release();
    }
  }
}

const inserted = (type: string): Caught => ({
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: `NEW.event_type = '${type}'`,
});
/** The commit itself, once all is written. */
const committing = (type: string): Caught => ({
  ...inserted(type),
  kind: "CONSTRAINT",
  on: "AFTER INSERT ON event_store_events DEFERRABLE INITIALLY DEFERRED",
});

/** The host dies before or while a change is stored, and whoever got no answer asks again. */
export async function lost(bench: Bench) {
  const { compare, databases } = bench;
  const journal = {
    table: "event_configuration_guard_history",
    on: "BEFORE INSERT ON event_configuration_guard_history",
    when: `NEW.key = 'session/${spare["crash journal"].sessionId}'`,
  };
  for (const [name, write, isStored] of [
    ["crash journal", journal, false],
    ["crash event", inserted(revoked), false],
    ["crash commit", committing(revoked), true],
    ["crash move", committing(switched), true],
  ] as const) {
    const { sessionId, headers } = spare[name];
    const moves = name === "crash move";
    const ask = moves ? move(bench, sessionId, to(accounts.stranger)) : signOut(bench, { headers });
    const undo = isStored ? undefined : await trap(databases.on("typescript", "auth"), true, write);
    await compare.alone(`${name} on the other side`, "typescript", ask, "front", isStored ? 200 : 500);
    await undo?.();
    await strike(bench, "auth", name, ask, write, isStored);
    if (moves) {
      await refused(bench, "a move that was lost, again", 409, "session_account_current", ask);
      await told(bench, "the end of what moved", revoke(bench, sessionId), 3, "revoked");
    } else {
      // Whoever signed out is signed out, and one that is over can be ended again.
      if (isStored) await compare.same(`${name}, again`, 401, ask);
      else await told(bench, `${name}, again`, ask, 2, "revoked");
      await told(bench, `${name}, by its name`, revoke(bench, sessionId), 2, "revoked", "back");
    }
    await shut(bench, name);
  }
}

const crowded = 12;

/** Many at once, half of them at either host. Only what must hold afterwards is looked at. */
export async function rush(bench: Bench) {
  const { compare } = bench;
  const many = (ask: (n: number) => Ask) => Array.from({ length: crowded }, (_, n) => ask(n));
  const least = (name: string, found: number, wanted: number) =>
    compare.note(name, found === wanted ? null : `is ${found}, not ${wanted}`);

  const ends = spare["race of ends"].sessionId;
  const ended = await atOnce(
    bench,
    "many ends",
    [200, 409],
    many(() => revoke(bench, ends)),
  );
  compare.note("many ends", ended.some(({ status }) => status === 200) ? null : "none came through");
  least("the ends of one", await events(bench, ends, revoked), 1);

  const moves = spare["race of moves"].sessionId;
  const places = [accounts.stranger, accounts.recovery];
  const went = await atOnce(
    bench,
    "many moves",
    [200, 409],
    many((n) => move(bench, moves, to(places[(n >> 1) % 2]))),
  );
  const count = went.filter(({ status }) => status === 200).length;
  compare.note("many moves", count > 0 ? null : "none came through");
  least("the moves that were told", await events(bench, moves, switched), count);

  // Whatever comes first, nothing follows the end.
  const { sessionId, headers } = spare["race of both"];
  const both = many((n) => (n % 4 < 2 ? move(bench, sessionId, to(accounts.stranger)) : revoke(bench, sessionId)));
  await atOnce(bench, "moves and ends", [200, 409], both);
  await compare.alone("the end after all", "native", revoke(bench, sessionId), "front", 200);
  const { rows } = await bench.databases.on("native", "auth").query<{
    event_type: string;
  }>("SELECT event_type FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version", [`auth.session-${sessionId}`]);
  const types = rows.map(({ event_type }) => event_type);
  compare.note("the last of all", types.indexOf(revoked) === types.length - 1 ? null : `are ${types.join(", ")}`);
  for (const door of doors)
    await compare.alone(`one that lost the race, ${door}`, "native", bench.at(all, "nobody", { headers }), door, 401);
}

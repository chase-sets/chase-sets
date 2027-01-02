import { request as httpRequest } from "node:http";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { PlatformApiContextName } from "../../src/config";
import { atOnce, type Bench } from "./bench";
import { accounts } from "./callers";
import { addition, callersTrace, newList } from "./collections-additions";
import { lists, plain } from "./collections-fixtures";
import { guestHeader, intentOf, keep } from "./collections-guests";
import { send, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";

const lock = [25_511, 1] as const;

const intentWrites = "BEFORE UPDATE ON collections_anonymous_saved_list_intents";
/** The write that remembers which version of the list a claim adds its line to. */
const remembered = {
  table: "collections_anonymous_saved_list_intents",
  on: intentWrites,
  when: "NEW.claimed_expected_version IS DISTINCT FROM OLD.claimed_expected_version",
};
/** The write that stores the line. */
const added = {
  table: "event_store_events",
  on: "BEFORE INSERT ON event_store_events",
  when: "NEW.event_type = 'collections.saved-list.line-added'",
};
/** The last write of a claim. */
const claimed = {
  table: "collections_anonymous_saved_list_intents",
  on: intentWrites,
  when: "NEW.status = 'claimed'",
};

/** What a trap catches: the writes of a table that a trigger declared like this sees. */
export type Caught = Readonly<{ table: string; on: string; when: string; kind?: "CONSTRAINT" }>;

/** Lets one write, unless told otherwise the last of a claim, wait until it is told to go on, or fail. */
export async function trap(pool: PgTransactionalPool, fails: boolean | "the connection", write: Caught = claimed) {
  const ends = fails === "the connection";
  await pool.query(`
    CREATE OR REPLACE FUNCTION parity_trap() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock(${lock.join(", ")});
      ${ends ? "PERFORM pg_terminate_backend(pg_backend_pid());" : fails ? "RAISE EXCEPTION 'the parity test broke this write';" : ""}
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS parity_trap ON ${write.table};
    CREATE ${write.kind ?? ""} TRIGGER parity_trap ${write.on}
      FOR EACH ROW WHEN (${write.when}) EXECUTE FUNCTION parity_trap()`);
  return () => pool.query(`DROP TRIGGER parity_trap ON ${write.table}`);
}

export async function until(what: string, done: () => Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Holds the lock while `during` runs, and passes it what waits until a write to this database is caught in the trap. */
export async function holding(pool: PgTransactionalPool, during: (caught: () => Promise<void>) => Promise<void>) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1, $2)", [...lock]);
    await during(() =>
      until("the write that waits", async () => {
        const waiting = await client.query<{ waiting: boolean }>(
          `SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND objid = $2 AND NOT granted
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting`,
          [...lock],
        );
        return waiting.rows[0]?.waiting === true;
      }),
    );
  } finally {
    await client.query("SELECT pg_advisory_unlock($1, $2)", [...lock]);
    client.release();
  }
}

/** Kills the host at a write, which is lost or, once it is done with, stored. */
export async function strike(
  bench: Bench,
  context: PlatformApiContextName,
  name: string,
  ask: Ask,
  write: Caught,
  isStored: boolean,
) {
  const native = bench.databases.on("native", context);
  const undo = await trap(native, !isStored, write);
  await holding(native, async (caught) => {
    const answer = send(bench.native().port, ask).then(
      ({ status }) => `answered ${status}`,
      () => null,
    );
    await caught();
    await bench.native().stop("SIGKILL");
    bench.compare.note(`the caller of the host that died, ${name}`, await answer);
  }).catch(async (error: unknown) => {
    // Whoever asks next is not to be caught in it.
    await undo();
    throw error;
  });
  await until("the end of the write", async () => {
    const busy = await native.query<{ busy: boolean }>(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native' AND datname = current_database() AND state <> 'idle') AS busy",
    );
    return busy.rows[0]?.busy === false;
  });
  await undo();
  await bench.restart();
}

/** The host dies before the line or between the line and the claim, and a caller leaves before the answer. */
export async function failures(bench: Bench) {
  const { compare, at, databases } = bench;
  const guest = "anon_meets_a_crash";
  const native = databases.on("native", "collections");
  const claim =
    (intent: (side: Side) => string, destination: unknown) =>
    (side: Side): Ask =>
      at(`/account/saved-list-intents/${intent(side)}/claim`, "owner", {
        method: "POST",
        headers: { [guestHeader]: guest },
        body: { destination, trackedQuantity: 2, sourceSurface: "search" },
      });
  const statusOf = async (side: Side, intentId: string) =>
    (
      await databases.on(side, "collections").query<{
        status: string;
      }>("SELECT status FROM collections_anonymous_saved_list_intents WHERE intent_id = $1", [intentId])
    ).rows[0]?.status;

  for (const [n, door, write] of [
    [25, "front", claimed],
    [26, "back", claimed],
    [34, "front", remembered],
    [35, "front", added],
  ] as const) {
    const intent = intentOf(
      await compare.same(`kept before crash ${n}`, 201, keep(bench, guest, { product: plain(n) })),
    );
    const ask = claim(intent, newList(n, `Crash ${n}`));
    const undo = [await trap(databases.on("typescript", "collections"), true, write), await trap(native, true, write)];
    await compare.alone(`the claim that broke on the other side, ${n}`, "typescript", ask("typescript"));
    await holding(native, async (caught) => {
      const answer = send(bench.native().port, ask("native")).then(
        ({ status }) => `answered ${status}`,
        () => null,
      );
      await caught();
      await bench.native().stop("SIGKILL");
      compare.note(`the caller of the host that died, ${n}`, await answer);
    });
    await until("the end of the broken write", async () => {
      // A pooler keeps its own connection when the host is gone.
      const busy = await native.query<{ busy: boolean }>(
        `SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'platform_api_native'
           AND datname = current_database() AND state <> 'idle') AS busy`,
      );
      return busy.rows[0]?.busy === false;
    });
    for (const drop of undo) await drop();
    for (const side of sides) {
      const status = await statusOf(side, intent(side));
      compare.note(`the claim of ${side} after crash ${n}`, status === "claiming" ? null : `is ${status}`);
    }
    await bench.restart();
    await compare.same(`the claim taken up after crash ${n}`, 200, ask, { door });
    await compare.same(`the claim taken up after crash ${n}, again`, 200, ask);
  }

  const intent = intentOf(await compare.same("kept by who leaves", 201, keep(bench, guest, { product: plain(27) })));
  const ask = claim(intent, { kind: "existing", listId: lists.empty });
  const undo = await trap(native, false);
  await holding(native, async (caught) => {
    const { path, headers, body } = ask("native");
    const text = JSON.stringify(body);
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      method: "POST",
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
  await until("the claim of a caller who left", async () => (await statusOf("native", intent("native"))) === "claimed");
  await undo();
  await compare.alone("the same claim on the other side", "typescript", ask("typescript"), "front", 200);
  await compare.same("the claim of a caller who left, again", 200, ask);
}

/**
 * Callers who ask for a slow read and leave. The database works on each statement until it is done, so
 * the read keeps its connection until then, and the host never has more at work than its pool allows.
 */
export async function readersWhoLeave(bench: Bench) {
  const { compare, at, databases } = bench;
  const native = databases.on("native", "collections");
  const most = 2;
  const pool = { DATABASE_POOL_MAX: String(most), DATABASE_POOL_CONNECTION_TIMEOUT_MS: "5000" };
  const recent = at("/account/lists/recent", "owner");
  const atWork = async () => {
    const { rows } = await native.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE usename = 'platform_api_native' AND datname = current_database() AND state = 'active'`,
    );
    return rows[0]?.count ?? 0;
  };
  /** Asks, leaves before the answer, and returns once the host has had the time to see it. */
  const askAndLeave = async () => {
    const left = httpRequest({
      host: "127.0.0.1",
      port: bench.native().port,
      agent: false,
      path: recent.path,
      headers: { ...recent.headers, host: publicHost },
    });
    left.on("error", () => {});
    left.end();
    await new Promise((resolve) => setTimeout(resolve, 300));
    left.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  /** Keeps every read of the lists waiting while `during` runs. */
  const blocked = async (during: () => Promise<void>) => {
    const client = await native.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "LOCK TABLE collections_saved_list_summaries, collections_saved_list_lines, collections_saved_list_picker",
      );
      await during();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  await bench.restart(pool);
  await blocked(async () => {
    for (let caller = 0; caller < 3 * most; caller += 1) await askAndLeave();
    const count = await atWork();
    compare.note("reads at work for callers who left", count >= 1 && count <= most ? null : `${count} of ${most}`);
  });
  await compare.same("a read after the callers who left", 200, recent);
  await until("the end of the reads of callers who left", async () => (await atWork()) === 0);

  // A host that is told to stop does not wait for them.
  await blocked(async () => {
    await askAndLeave();
    compare.note("a read at work when the host is told to stop", (await atWork()) === 1 ? null : "none");
    const told = performance.now();
    await bench.native().stop("SIGTERM");
    const ms = Math.round(performance.now() - told);
    compare.note("the stop of a host that a caller left", ms < 5_000 ? null : `took ${ms} ms`);
  });
  await bench.restart();
}

/**
 * Looking up who asks takes a connection too. One caller has the only one, waiting for a table, and the next
 * is told to come again. The TypeScript API answers 500 there.
 */
export async function callersWithoutAConnection(bench: Bench) {
  const { compare, at, databases } = bench;
  const recent = at("/account/lists/recent", "owner");
  await bench.restart({ DATABASE_POOL_MAX: "1", DATABASE_POOL_CONNECTION_TIMEOUT_MS: "1000" });
  const client = await databases.on("native", "auth").connect();
  let first: ReturnType<typeof compare.alone> | undefined;
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE auth_identity_users, auth_identity_memberships, auth_identity_accounts");
    first = compare.alone("a caller who has the only connection", "native", recent, "front", 200);
    await until("the first caller's statement", async () => {
      const { rows } = await client.query<{ waits: boolean }>(
        "SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND relation = 'auth_identity_users'::regclass OR NOT granted AND relation = 'auth_identity_memberships'::regclass OR NOT granted AND relation = 'auth_identity_accounts'::regclass) AS waits",
      );
      return rows[0]?.waits === true;
    });
    const next = await compare.alone("a caller without a connection", "native", recent, "front", 503);
    const after = next.headers["retry-after"];
    compare.note("when to come again", after === "5" ? null : String(after));
  } finally {
    await client.query("ROLLBACK");
    client.release();
    await first;
  }
  compare.note(
    "why it was busy",
    bench.native().log().includes("platform-api.native.no-connection") ? null : "not logged",
  );
  await bench.restart();
}

/** What the native host leaves to the TypeScript API. */
export async function relayed(bench: Bench) {
  const { compare, at } = bench;
  const relay = { relayed: true };
  for (const [name, status, ask] of [
    ["another context", 401, { path: "/api/identity/account" }],
    ["no such path", 404, { path: "/api/nothing" }],
    ["no such path of Collections", 404, at("/nothing", "owner")],
    ["no such path without a session", 401, at("/nothing", "nobody")],
    ["a method the path does not have", 404, at("/saved-lists", "owner", { method: "POST", body: {} })],
    ["a method nobody has", 404, at("/account/list-additions", "owner", { method: "DELETE" })],
    ["a list with an escape in its id", 200, at(`/saved-lists/${lists.binder.replaceAll("_", "%5F")}`, "owner")],
    ["a path with a slash at its end", 404, at("/saved-lists/", "owner")],
    ["a path with two slashes", 404, at("//saved-lists", "owner")],
  ] as const satisfies readonly (readonly [string, number, Ask])[])
    await compare.same(`relayed: ${name}`, status, ask, relay);

  await compare.same(
    "a write from the same site",
    400,
    at("/account/list-additions", "owner", {
      method: "POST",
      body: addition({ sourceSurface: "nowhere" }),
      headers: { "sec-fetch-site": "same-origin" },
    }),
  );
  await compare.same(
    "called by its address",
    200,
    at("/account/lists/recent", "owner", { headers: { host: "127.0.0.1" } }),
  );

  // Handing one route back is a setting. What it wrote stays, whoever answers.
  const before = addition({ product: plain(28) });
  await compare.same(
    "before it was handed back",
    200,
    at("/account/list-additions", "owner", { method: "POST", body: before }),
  );
  await bench.restart({ PLATFORM_API_NATIVE_EXCEPT: "POST /api/collections/account/list-additions" });
  await compare.same(
    "handed back",
    200,
    at("/account/list-additions", "owner", { method: "POST", body: before }),
    relay,
  );
  await compare.same(
    "handed back, a new one",
    200,
    at("/account/list-additions", "owner", { method: "POST", body: addition({ product: plain(29) }) }),
    relay,
  );
  await compare.same("not handed back", 200, at("/account/lists/recent", "owner"));

  // An event stores the ids of its trace whether or not the trace is among those that are kept.
  await bench.restart({ OTEL_TRACES_SAMPLER: "always_off" });
  await compare.same(
    "a request that is not sampled",
    200,
    at("/account/list-additions", "owner", { method: "POST", body: addition({ product: plain(30) }) }),
  );
  await bench.restart();
}

const tables = {
  "events by position": "SELECT to_jsonb(row)::text AS row FROM event_store_events row ORDER BY global_position",
  "events of a caller's trace": `SELECT concat_ws(' ', event_type, trace_state) AS row FROM event_store_events
    WHERE trace_id = '${callersTrace}' ORDER BY global_position`,
  streams: "SELECT to_jsonb(row)::text AS row FROM event_store_streams row ORDER BY stream_id",
  intents:
    "SELECT to_jsonb(row)::text AS row FROM collections_anonymous_saved_list_intents row ORDER BY created_at, catalog_catalog_item_id, intent_id",
  operations:
    "SELECT to_jsonb(row)::text AS row FROM collections_saved_list_operations row ORDER BY created_at, operation_id",
  activation: "SELECT to_jsonb(row)::text AS row FROM collections_anonymous_owner_activation row",
  summaries: "SELECT to_jsonb(row)::text AS row FROM collections_saved_list_summaries row ORDER BY list_id",
  lines: "SELECT to_jsonb(row)::text AS row FROM collections_saved_list_lines row ORDER BY list_id, position",
  picker: "SELECT to_jsonb(row)::text AS row FROM collections_saved_list_picker row ORDER BY list_id",
  "valued lists": "SELECT to_jsonb(row)::text AS row FROM collections_saved_list_valuation_lists row ORDER BY list_id",
  "valued lines":
    "SELECT to_jsonb(row)::text AS row FROM collections_saved_list_valuation_lines row ORDER BY list_id, line_id",
} as const;

/** Everything stored on both sides, and nothing private in what the native host tells others. */
export async function stored({ compare, databases, fixture, hosts, sync }: Bench) {
  await sync();
  for (const [name, sql] of Object.entries(tables)) {
    const rows = await compare.rows(name, (side) => databases.on(side, "collections"), sql);
    compare.note(`${name} at all`, rows > 0 ? null : "none");
  }
  for (const [name, text, told] of [
    ["the logs", hosts.logs(), "HTTP request completed."],
    ["what was exported", hosts.exported(), "/api/collections/saved-lists/{listId}"],
  ] as const) {
    compare.note(name, text.includes(told) ? null : `do not hold ${told}`);
    for (const secret of [...fixture.secrets, "anon_", "New list", "From a guest"])
      compare.note(name, text.includes(secret) ? `hold ${secret.slice(0, 12)}` : null);
  }
}

const crowded = 12;

/** Many at once. Only what must hold afterwards is compared. */
export async function races(bench: Bench) {
  const { compare, at, databases } = bench;
  const native = databases.on("native", "collections");
  const crowd = async (name: string, allowed: readonly number[], asks: readonly Ask[]) => {
    const answers = await atOnce(bench, name, allowed, asks);
    return (status: number) => answers.filter((answer) => answer.status === status).length;
  };
  const same = (ask: Ask) => Array.from({ length: crowded }, () => ask);
  const count = async (sql: string, values: readonly unknown[]) =>
    Number(
      (await native.query<{ count: string }>(`SELECT count(*)::text AS count ${sql}`, [...values])).rows[0]?.count,
    );
  const lines = (lineId: string) =>
    count(
      "FROM event_store_events WHERE event_type = 'collections.saved-list.line-added' AND payload->>'lineId' = $1",
      [lineId],
    );
  const must = (name: string, found: number, expected: number) =>
    compare.note(name, found === expected ? null : `${found}, not ${expected}`);

  const add = (body: unknown) => at("/account/list-additions", "owner", { method: "POST", body });
  const one = addition({ destination: newList(70), product: plain(30) });
  const again = await crowd("one request many times", [200, 400], same(add(one)));
  must("one request many times: lines", await lines(one.lineId), 1);
  must(
    "one request many times: lists",
    await count(
      "FROM event_store_events WHERE event_type = 'collections.saved-list.created' AND payload->>'listId' = $1",
      [newList(70).listId],
    ),
    1,
  );
  compare.note("one request many times: answers", again(200) > 0 ? null : "nobody was answered");
  await compare.alone("one request, after all", "native", add(one), "front", 200);

  const others = Array.from({ length: crowded }, (_, n) =>
    addition({ destination: { kind: "existing", listId: newList(70).listId }, product: plain(n + 1) }),
  );
  const written = await crowd("many lines for one list", [200, 400], others.map(add));
  let stored = 0;
  for (const { lineId } of others) stored += await lines(lineId);
  must("many lines for one list: lines", stored, written(200));

  const guest = "anon_is_in_a_hurry";
  const keepOne = await compare.alone(
    "kept to claim at once",
    "native",
    keep(bench, guest, { product: plain(31) }),
    "front",
    201,
  );
  const { intent } = keepOne.json<Readonly<{ intent: Readonly<{ intentId: string; lineId: string }> }>>();
  const claim = at(`/account/saved-list-intents/${intent.intentId}/claim`, "owner", {
    method: "POST",
    headers: { [guestHeader]: guest },
    body: { destination: { kind: "existing", listId: lists.empty }, trackedQuantity: 1, sourceSurface: "search" },
  });
  await crowd("one claim many times", [200, 400, 409], same(claim));
  await compare.alone("one claim, after all", "native", claim, "front", 200);
  must("one claim many times: lines", await lines(intent.lineId), 1);

  const operation = (path: string, body: unknown) =>
    at(`/account/list-operations${path}`, "stranger", { method: "POST", body });
  const draft = (quantity: number) => ({ product: plain(32), trackedQuantity: quantity, sourceSurface: "search" });
  const prepared = await compare.alone("prepared to apply at once", "native", operation("", draft(1)), "front", 201);
  const { operationId, lineId } = {
    ...prepared.json<Readonly<{ operationId: string }>>(),
    lineId: (
      await native.query<{ line_id: string }>(
        "SELECT line_id FROM collections_saved_list_operations WHERE operation_id = $1",
        [prepared.json<Readonly<{ operationId: string }>>().operationId],
      )
    ).rows[0]!.line_id,
  };
  const destination = { kind: "existing", listId: lists.stranger };
  const confirmed = await crowd(
    "one confirmation many times",
    [200, 409],
    same(operation(`/${operationId}/confirm`, { revision: 0, destination })),
  );
  must("one confirmation many times: answers", confirmed(200), 1);
  const begun = await crowd(
    "one sending many times",
    [200, 409],
    same(operation(`/${operationId}/begin-send`, { revision: 1 })),
  );
  must("one sending many times: answers", begun(200), 1);
  const applied = await crowd(
    "one application many times",
    [200],
    same(operation(`/${operationId}/apply`, { revision: 2 })),
  );
  must("one application many times: answers", applied(200), crowded);
  must("one application many times: lines", await lines(lineId), 1);

  for (let waiting = 1; waiting <= 95; waiting += 1)
    await compare.alone(
      `operation ${waiting}`,
      "native",
      operation("", draft(waiting)),
      waiting % 2 ? "front" : "back",
      201,
    );
  const last = await crowd(
    "the last places",
    [201, 409],
    Array.from({ length: crowded }, (_, n) => operation("", draft(n + 1))),
  );
  must("the last places: answers", last(201), 5);
  must(
    "the last places: operations",
    await count("FROM collections_saved_list_operations WHERE account_id = $1 AND status = 'prepared'", [
      accounts.stranger,
    ]),
    100,
  );

  must(
    "gaps in a stream",
    await count(
      `FROM (SELECT stream_id FROM event_store_events GROUP BY stream_id
          HAVING max(stream_version) <> count(*)
            OR max(stream_version) <> (SELECT current_version FROM event_store_streams s WHERE s.stream_id = event_store_events.stream_id)) AS gaps`,
      [],
    ),
    0,
  );
  await bench.sync();
}

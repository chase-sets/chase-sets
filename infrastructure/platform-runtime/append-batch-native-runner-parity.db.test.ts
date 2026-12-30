import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { AppendToStreamInput, StoredEvent } from "@chase-sets/event-core/storage";
import {
  createPgClient,
  createPostgresEventStore,
  DEFAULT_EVENT_STORE_WAKE_NOTIFICATION_CHANNEL as channel,
  eventCorePostgresSchemaSql,
  EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY as appendLock,
  withPgTransaction,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { platformControlPlaneSchemaSql } from "./control-plane";

/** One event store the native runner appends to, and one for `event-store.ts`. */
const name = "append_batch_runner_parity";
const roles = ["batch_target_writer", "batch_lease_writer"] as const;
const schemas = ["batch_native", "batch_control", "batch_incumbent"] as const;

type Batch = Readonly<{
  trace?: Readonly<{ traceId: string; spanId?: string }>;
  /** What every event keeps, in place of the ids and times below. */
  metadata?: JsonObject;
  appends: readonly Readonly<{
    stream: string;
    loaded: number;
    /** One for each event. A time needs them. */
    ids?: readonly string[];
    occurred?: string;
    events: readonly Readonly<{ kind: string; payload: JsonObject }>[];
  }>[];
}>;

function configuration() {
  const url = process.env.APPEND_BATCH_RUNNER_URL,
    marker = process.env.APPEND_BATCH_RUNNER_MARKER,
    binary = process.env.APPEND_BATCH_RUNNER_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.APPEND_BATCH_RUNNER_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((v) => v === undefined)) return undefined;
  const u =
    url &&
    /^postgresql:\/\/append_batch_runner_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/append_batch_runner_parity$/u.test(
      url,
    )
      ? URL.parse(url)
      : null;
  if (
    !u ||
    u.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid append batch runner fixture");
  return { url: u, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: string): PgTransactionalPool {
  const connect = async () => {
    const client = await raw.connect();
    try {
      await client.query("SELECT set_config('search_path', $1, false)", [schema + ", pg_catalog"]);
      return client;
    } catch (error) {
      client.release(error);
      throw error;
    }
  };
  return {
    connect,
    async query<Row>(sql: string, values?: readonly unknown[]) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
  };
}

const item = (id: string, loaded: number, count = 1, more: object = {}) => ({
  stream: `fixture.item-${id}`,
  loaded,
  events: Array.from({ length: count }, (_, at) => ({
    kind: `fixture.item.${at % 2 ? "moved" : "named"}`,
    payload: { item: id, name: 'é "\u2028', order: at + 0.1, tags: [null, true, -0, 1e21] } as JsonObject,
  })),
  ...more,
});

const fixture = configuration();
describe.skipIf(!fixture)("the native runner appends a batch as event-store.ts does", () => {
  let sides: Awaited<ReturnType<typeof open>>;
  beforeAll(async () => {
    sides = await open(fixture!);
  }, 60_000);
  afterAll(() => sides?.close());

  /** The same batches on two copies of one store, and what they leave there. */
  const both = async (batches: readonly Batch[], seed: readonly string[] = []) => {
    await sides.clear();
    for (const db of [sides.native, sides.incumbent])
      for (const stream of seed)
        await db.query(`INSERT INTO event_store_streams VALUES ('fixture.item-${stream}', 0, now())`);
    const typescript: string[] = [];
    const before = sides.heard.length;
    for (const batch of batches)
      typescript.push(
        await sides.typescript(batch).then(
          () => "appended",
          () => "refused",
        ),
      );
    const theirs = await sides.left(sides.incumbent, before);
    const middle = sides.heard.length;
    const native = await sides.run(batches);
    const ours = await sides.left(sides.native, middle);
    expect({ ...ours, positions: [] }).toEqual({ ...theirs, positions: [] });
    // A refused batch can use positions up, and which ones is chance.
    if (!typescript.includes("refused")) {
      const all = ours.events.map((_, at) => at + 1);
      expect([ours.positions, theirs.positions]).toEqual([all, all]);
    }
    expect(native.map((ended) => (ended === "appended" ? ended : "refused"))).toEqual(typescript);
    return { native, ...ours };
  };

  it("several streams, new and old ones, with one event and with several", async () => {
    const left = await both(
      [
        { appends: [item("b", 0, 3), item("a", 0), item("c", 0, 2)] },
        { appends: [item("d", 0), item("c", 2), item("a", 1, 4)], trace: { traceId: "t1", spanId: "s1" } },
        { appends: [item("a", 5)] },
      ],
      ["a", "c"],
    );
    expect(left.native).toEqual(["appended", "appended", "appended"]);
    expect(left.events.map(({ stream_id, stream_version }) => `${stream_id}@${stream_version}`)).toEqual(
      ["b@1", "b@2", "b@3", "a@1", "c@1", "c@2", "d@1", "c@3", "a@2", "a@3", "a@4", "a@5", "a@6"].map(
        (at) => "fixture.item-" + at,
      ),
    );
    expect(left.notices).toHaveLength(7);
  });

  it("events with ids, times and metadata of their command's", async () => {
    const occurred = "2025-03-04T05:06:07.089Z";
    const left = await both([
      {
        appends: [
          item("a", 0, 2),
          item("b", 0, 2, { ids: ["evt_one", "evt_two"], occurred }),
          item("c", 0, 1, { ids: ["evt_three"] }),
          item("d", 0),
        ],
      },
      { appends: [item("a", 2, 2), item("d", 1)], metadata: { source: { at: 0.1 } } },
    ]);
    expect(left.native).toEqual(["appended", "appended"]);
    expect(left.events.map(({ occurred_at }) => occurred_at).filter(Boolean)).toHaveLength(2);
  });

  it("more events, and larger ones, than one statement takes", async () => {
    const large = (id: string) => ({
      ...item(id, 0),
      events: [{ kind: "fixture.item.named", payload: { text: "x".repeat(60_000) } }],
    });
    const many = Array.from({ length: 700 }, (_, at) => item("m" + at, 0, 1 + (at % 3)));
    const left = await both([{ appends: [...many, ...Array.from({ length: 40 }, (_, at) => large("l" + at))] }]);
    expect(left.native).toEqual(["appended"]);
    expect(left.events).toHaveLength(1_399 + 40);
  });

  it("leaves nothing of a batch of which one part is refused", async () => {
    const refused = { kind: "fixture.item.named", payload: { text: "\u0000" } };
    const timed = { ids: ["evt_timed"], occurred: "never" };
    const left = await both([
      { appends: [item("a", 0, 2)] },
      // The stream has moved.
      { appends: [item("b", 0), item("a", 1), item("c", 0)] },
      // The database refuses an event.
      { appends: [item("b", 0), { ...item("d", 0), events: [refused] }, item("c", 0)] },
      // It refuses the time one names.
      { appends: [item("b", 0), item("e", 0, 1, timed), item("c", 0)] },
      // Another event has the id.
      { appends: [item("f", 0, 1, { ids: ["evt_same"] })] },
      { appends: [item("b", 0), item("g", 0, 1, { ids: ["evt_same"] })] },
    ]);
    expect(left.native).toEqual([
      "appended",
      "err(database)",
      "err(handler)",
      "err(database)",
      "appended",
      "err(handler)",
    ]);
    expect(left.events).toHaveLength(3);
    expect(left.streams.map(({ stream_id }) => stream_id)).toEqual(["fixture.item-a", "fixture.item-f"]);
  });

  it("refuses a stream that is named twice, before it asks the database", async () => {
    await sides.clear();
    expect(await sides.run([{ appends: [item("a", 0), item("b", 0), item("a", 1)] }])).toEqual(["err(state)"]);
    expect((await sides.left(sides.native, sides.heard.length)).streams).toEqual([]);
  });

  it("locks the streams one by one in the order given, and lets others append while it waits", async () => {
    // "z" and "a" are there, "n" and "b" are not.
    for (const at of [0, 1, 2, 3]) {
      await sides.clear();
      for (const stream of ["z", "a"])
        await sides.native.query(`INSERT INTO event_store_streams VALUES ('fixture.item-${stream}', 0, now())`);
      const order = ["z", "n", "a", "b"];
      const other = await sides.native.connect();
      let running: Promise<string[]> | undefined;
      try {
        await other.query("BEGIN");
        await other.query(
          `INSERT INTO event_store_streams VALUES ('fixture.item-${order[at]}', 0, now()) ON CONFLICT DO NOTHING`,
        );
        await other.query(`SELECT FROM event_store_streams WHERE stream_id = 'fixture.item-${order[at]}' FOR UPDATE`);
        running = sides.run([{ appends: order.map((id) => item(id, 0)) }]);
        await sides.waiting();
        for (const [place, id] of order.entries()) {
          if (place === at) continue;
          const isHeld = await sides.held(id);
          expect([order[at], id, isHeld]).toEqual([order[at], id, place < at]);
        }
        const { rows } = await sides.native.query<{ locks: string }>(
          "SELECT count(*) AS locks FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        );
        expect(rows).toEqual([{ locks: "0" }]);
        await other.query("COMMIT");
        expect(await running).toEqual(["appended"]);
      } finally {
        // Whatever failed above, nothing of it is left for the next case.
        await other.query("ROLLBACK");
        other.release();
        await running?.catch(() => undefined);
      }
    }
  });

  it("leaves nothing of a batch for whose stream it waited and that moved meanwhile", async () => {
    await sides.clear();
    const store = createPostgresEventStore({ pool: sides.native });
    await store.appendToStream(inputOf(item("b", 0)));
    const other = await sides.native.connect();
    let running: Promise<string[]> | undefined;
    try {
      await other.query("BEGIN");
      await store.appendToStreamsInTransaction(other, [inputOf(item("b", 1))]);
      running = sides.run([{ appends: [item("a", 0), item("b", 1), item("c", 0)] }]);
      await sides.waiting();
      await other.query("COMMIT");
      expect(await running).toEqual(["err(database)"]);
    } finally {
      await other.query("ROLLBACK");
      other.release();
      await running?.catch(() => undefined);
    }
    const left = await sides.left(sides.native, sides.heard.length);
    expect(left.events.map(({ stream_id, stream_version }) => `${stream_id}@${stream_version}`)).toEqual([
      "fixture.item-b@1",
      "fixture.item-b@2",
    ]);
    expect(left.streams.map(({ stream_id }) => stream_id)).toEqual(["fixture.item-b"]);
  });

  it("appends beside event-store.ts and its readers over the same streams", async () => {
    await sides.clear();
    const rounds = 60;
    const store = createPostgresEventStore({ pool: sides.native });
    /** In the order both are given: two streams they share, a new one of each round, one that is there. */
    const streams = (round: number) => ["shared-z", "round-" + round, "shared-a"];
    const versions = async (round: number) => {
      const found = await sides.native.query<{ stream_id: string; current_version: string }>(
        "SELECT stream_id, current_version FROM event_store_streams",
      );
      const at = new Map(found.rows.map((row) => [row.stream_id, Number(row.current_version)]));
      return streams(round).map((id) => item(id, at.get("fixture.item-" + id) ?? 0));
    };
    const batches: Batch[] = [];
    for (let round = 0; round < rounds; round++) batches.push({ appends: await versions(round) });
    const refusals: unknown[] = [];
    let isOver = false;
    const beside = (async () => {
      for (let round = 0; !isOver; round = (round + 1) % rounds) {
        const appends = await versions(round);
        await store.appendToStreams!(appends.map((append) => ({ ...inputOf(append), expectedVersion: "any" }))).catch(
          (error: unknown) => refusals.push(error),
        );
        const [one] = appends;
        await store
          .appendToStream({ ...inputOf(one!), expectedVersion: "any" })
          .catch((error: unknown) => refusals.push(error));
      }
    })();
    // A reader waits for the appends under way, and those that come later wait for it.
    const reading = (async () => {
      while (!isOver) await store.readAll({ limit: 1 }).catch((error: unknown) => refusals.push(error));
    })();
    // Whether a stream moved first is chance; that nobody waits for ever is not.
    const ended = await sides.run(batches).finally(() => {
      isOver = true;
    });
    await Promise.all([beside, reading]);
    expect(refusals).toEqual([]);
    expect(ended).toHaveLength(rounds);
    const { rows } = await sides.native.query<{ deadlocks: string }>(
      "SELECT pg_stat_clear_snapshot(), deadlocks FROM pg_stat_database WHERE datname = current_database()",
    );
    expect(Number(rows[0]!.deadlocks)).toBe(0);
  });
});

const inputOf = ({ stream, loaded, ids, occurred, events }: Batch["appends"][number], batch?: Batch) =>
  ({
    streamId: stream,
    expectedVersion: loaded,
    context: {
      tenantId: "tnt_fixture",
      audit: { performedByUserId: "usr_fixture", forAccountId: "acc_fixture" },
      ...(batch?.trace ? { trace: batch.trace } : {}),
    } as AppendToStreamInput["context"],
    events: events.map(({ kind, payload }, at) => ({
      eventType: kind,
      payload,
      ...(ids ? { eventId: ids[at] as StoredEvent["eventId"] } : {}),
      ...(occurred ? { occurredAt: occurred as StoredEvent["occurredAt"] } : {}),
      ...(batch?.metadata ? { metadata: batch.metadata } : {}),
    })),
  }) as AppendToStreamInput;

async function open({ url, marker, binary, major }: NonNullable<ReturnType<typeof configuration>>) {
  const closing: (() => Promise<unknown>)[] = [];
  const close = async () => {
    for (const end of closing.splice(0).reverse()) await end();
  };
  try {
    const pools = createMultiContextTestPools({ admin: url.href });
    closing.push(() => closeMultiContextTestPools(pools));
    const passwords = roles.map(() => randomBytes(32).toString("hex"));
    await withPgTransaction(pools.admin, async (db) => {
      expect(
        (
          await db.query(
            `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
          AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
          AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
          AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
          FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
            [name, "append-batch-runner-parity:" + marker, roles, major],
          )
        ).rows,
      ).toEqual([{ fresh: true }]);
      for (const schema of schemas) await db.query("CREATE SCHEMA " + schema);
      for (const [i, role] of roles.entries()) {
        await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
        await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${schemas[i]},pg_catalog`);
        await db.query(`GRANT USAGE ON SCHEMA ${schemas[i]} TO ${role}`);
      }
    });
    const [native, control, incumbent] = schemas.map((schema) => schemaPool(pools.admin, schema)) as [
      PgTransactionalPool,
      PgTransactionalPool,
      PgTransactionalPool,
    ];
    for (const db of [native, incumbent]) await db.query(eventCorePostgresSchemaSql);
    await control.query(platformControlPlaneSchemaSql);
    await native.query(`GRANT SELECT, INSERT, UPDATE ON event_store_streams TO batch_target_writer;
      GRANT SELECT, INSERT ON event_store_events TO batch_target_writer;
      GRANT USAGE ON SEQUENCE event_store_events_global_position_seq TO batch_target_writer;`);
    await control.query(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON platform_control_leases, platform_control_lease_fencing_tokens, platform_scheduled_runners TO batch_lease_writer",
    );

    const heard: string[] = [];
    const listener = createPgClient(url.href);
    listener.on("notification", ({ payload }) => heard.push(payload ?? ""));
    await listener.connect();
    closing.push(() => listener.end());
    await listener.query(`LISTEN ${channel}`);

    const dir = await mkdtemp(join(tmpdir(), "append-batch-runner-"));
    closing.push(() => rm(dir, { recursive: true, force: true }));
    const certificates = await createCertificates(dir);
    // The file the managed client trusts under RUNNER_TEMP in CI mode.
    const authority = join(dir, "digitalocean-managed-postgres-ca.pem");
    await copyFile(certificates.caA, authority);
    const proxy = await startTlsProxy(certificates.serverA, { host: "127.0.0.1", port: Number(url.port) });
    closing.push(proxy.close);
    const [target, lease] = roles.map((role, i) => {
      const u = new URL(url);
      u.username = role;
      u.password = passwords[i]!;
      u.hostname = "localhost";
      u.port = String(proxy.port);
      u.search = String(
        new URLSearchParams({ sslmode: "verify-full", uselibpqcompat: "true", sslrootcert: authority }),
      );
      return u.href;
    });

    const store = createPostgresEventStore({ pool: incumbent, wakeNotifications: { enabled: true } });
    return {
      native,
      incumbent,
      heard,
      close,
      typescript: (batch: Batch) =>
        withPgTransaction(incumbent, (client) =>
          store.appendToStreamsInTransaction(
            client,
            batch.appends.map((append) => inputOf(append, batch)),
          ),
        ),
      clear: async () => {
        for (const db of [native, incumbent])
          await db.query("TRUNCATE event_store_events, event_store_streams RESTART IDENTITY CASCADE");
      },
      /** How the native runner says that each batch ended. */
      run: async (batches: readonly Batch[]) => {
        const proc = spawn(binary, [], {
          env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
          stdio: ["pipe", "pipe", "ignore"],
          timeout: 90_000,
          windowsHide: true,
        });
        let result = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => void (result += chunk));
        const done = new Promise<boolean>((resolve) => {
          proc.once("error", () => resolve(false));
          proc.once("close", (code) => resolve(code === 0));
        });
        proc.stdin.on("error", () => proc.kill());
        proc.stdin.end(JSON.stringify({ target, control: lease, marker, batches }));
        if (!(await done)) throw new Error("append batch runner exited without receipt");
        const ended = JSON.parse(result) as string[] | null;
        if (ended?.length !== batches.length) throw new Error("invalid runner receipt");
        return ended;
      },
      /** Until a statement waits for a lock. */
      waiting: () =>
        vi.waitFor(async () => {
          const { rows } = await pools.admin.query(
            "SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          expect(rows).toHaveLength(1);
        }, 20_000),
      /** Whether another transaction has the stream's head, or is about to give it its first. */
      held: async (id: string) => {
        const client = await native.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL lock_timeout = '100ms'");
          await client.query(
            `INSERT INTO event_store_streams VALUES ('fixture.item-${id}', 0, now()) ON CONFLICT DO NOTHING`,
          );
          await client.query(`SELECT FROM event_store_streams WHERE stream_id = 'fixture.item-${id}' FOR UPDATE`);
          return false;
        } catch (error) {
          if ((error as { code?: string }).code !== "55P03") throw error;
          return true;
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      },
      /** The rows, and the notices heard since, with each generated id, time and position by its place. */
      left: async (db: PgTransactionalPool, since: number) => {
        // Notices arrive in the order of their commits, so none is missing once this one is here.
        const end = randomBytes(8).toString("hex");
        await db.query("SELECT pg_notify($1, $2)", [channel, end]);
        await vi.waitFor(() => expect(heard.at(-1)).toBe(end), 5_000);
        await delay(0);
        const events = await db.query<{ row: Record<string, unknown> }>(
          `SELECT to_jsonb(e) - 'occurred_at' - 'recorded_at' || jsonb_build_object('occurred_at', CASE WHEN occurred_at <> recorded_at THEN occurred_at END) AS row
            FROM event_store_events e ORDER BY global_position`,
        );
        const streams = await db.query<{ stream_id: string }>(
          `SELECT stream_id, current_version, updated_at = (SELECT recorded_at FROM event_store_events e
              WHERE e.stream_id = s.stream_id AND stream_version = current_version) AS moved
            FROM event_store_streams s ORDER BY stream_id COLLATE "C"`,
        );
        const ids = new Map<string, string>();
        const text = JSON.stringify({
          events: events.rows.map(({ row }) => row),
          streams: streams.rows,
          notices: heard.slice(since, -1).map((notice) => JSON.parse(notice) as JsonObject),
        })
          .replace(/evt_[0-9A-HJKMNP-TV-Z]{26}/gu, (id) => {
            ids.set(id, ids.get(id) ?? `<event ${ids.size + 1}>`);
            return ids.get(id)!;
          })
          .replace(/("emittedAt":")[^"]*/gu, "$1<time>");
        const left = JSON.parse(text) as {
          events: { stream_id: string; stream_version: number; occurred_at: string | null; global_position: number }[];
          streams: { stream_id: string }[];
          notices: { payload: { firstGlobalPosition: string; lastGlobalPosition: string } }[];
        };
        const positions = left.events.map((event) => event.global_position);
        const place = (position: string | number) => positions.indexOf(Number(position)) + 1;
        return {
          positions,
          streams: left.streams,
          events: left.events.map((event) => ({ ...event, global_position: place(event.global_position) })),
          notices: left.notices.map(({ payload, ...notice }) => ({
            ...notice,
            payload: {
              ...payload,
              firstGlobalPosition: place(payload.firstGlobalPosition),
              lastGlobalPosition: place(payload.lastGlobalPosition),
            },
          })),
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

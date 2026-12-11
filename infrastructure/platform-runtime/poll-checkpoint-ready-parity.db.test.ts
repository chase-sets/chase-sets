import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import {
  createPgPool,
  type PgPoolClient,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { describe, expect, it } from "vitest";
import { parseWorkSignalEnvelope } from "./work-signal-composite";
import { createPostgresWorkSignalStore, platformWorkSignalStoreSchemaSql } from "./work-signal-store";

// This test owns only its fresh schema in a launcher-marked disposable database.
// The child receives no connection information. Each statement and binding is
// verified before the test executes it on the already-bound writer session.
const binary = process.env.WORKER_CHECKPOINT_READY_PARITY_BINARY;
const key = "identity-founders-cohort-projection:identity:v1";
const source = "identity";
const target = "identity";
const projection = "identity-founders-cohort-projection";
const position = "9007199254740993";
const higher = "9007199254740997";
const clock = 1796119200123;
const channel = "platform_projection_checkpoint_readiness";
const fixtureCommitGate = [20_261_201, 17] as const;
const digests = {
  upsert: "df458c65619bce95aea4fd0fe2c12ba6f1231e5a27828af3c4083359a30cfd27",
  satisfy: "87089a399c6e4694fb11a2240dcd599eff58f7accb4aae0caa41eff35d5e46cd",
  notify: "f7599bbef8c317c1ab1a61b2bcba3c5b03855b8a536bcdf369332c567b29d92c",
} as const;

type ReadyRow = {
  checkpoint_key: string;
  source_context_name: string;
  target_context_name: string;
  projection_name: string;
  ready_position: string;
  ready_cursor: string | null;
  correlation_id: string | null;
};
type Frame = { kind?: unknown; statement?: unknown; params?: unknown };
type Scenario = "advance" | "older" | "rollback";

function fixedSql(frame: Frame, kind: keyof typeof digests): string {
  if (
    frame.kind !== kind ||
    typeof frame.statement !== "string" ||
    createHash("sha256").update(frame.statement).digest("hex") !== digests[kind]
  ) {
    throw new Error("Checkpoint parity refused a statement outside its fixed sequence.");
  }
  return frame.statement;
}

async function snapshot(client: PgQueryable) {
  const ready = await client.query(`SELECT checkpoint_key, source_context_name, target_context_name, projection_name,
       ready_position::text, ready_cursor, schema_version, payload_version, correlation_id, metadata, recorded_at, expires_at
     FROM platform_projection_checkpoint_readiness ORDER BY checkpoint_key, source_context_name`);
  const waiters = await client.query<{ waiter_id: string; satisfied: boolean; previously_satisfied: boolean }>(
    `SELECT waiter_id, satisfied_at IS NOT NULL AS satisfied,
         (satisfied_at IS NOT NULL AND satisfied_at = '2025-01-01T00:00:00Z'::timestamptz) AS previously_satisfied
       FROM platform_projection_checkpoint_waiters ORDER BY waiter_id`,
  );
  return { ready: ready.rows, waiters: waiters.rows };
}

async function seed(writer: PgPoolClient, scenario: Scenario) {
  await writer.query("TRUNCATE platform_projection_checkpoint_readiness, platform_projection_checkpoint_waiters");
  if (scenario === "older") {
    await writer.query(
      `INSERT INTO platform_projection_checkpoint_readiness
         (checkpoint_key, source_context_name, target_context_name, projection_name, ready_position, ready_cursor,
          schema_version, payload_version, correlation_id, metadata, recorded_at, expires_at)
       VALUES ($1, $2, $3, $4, $5::bigint, 'higher-cursor', 2, 3, 'existing-correlation', '{"prior":true}', $6, $7)`,
      [key, source, target, projection, higher, "2026-12-01T09:59:00.000Z", "2026-12-01T12:00:00.000Z"],
    );
  }
  await writer.query(
    `INSERT INTO platform_projection_checkpoint_waiters
       (waiter_id, checkpoint_key, source_context_name, target_context_name, projection_name, required_position,
        origin, expires_at, satisfied_at)
     VALUES
       ('at', $1, $2, $3, $4, $5::bigint, 'api-wait', now() + interval '1 hour', NULL),
       ('ahead', $1, $2, $3, $4, $6::bigint, 'api-wait', now() + interval '1 hour', NULL),
       ('expired', $1, $2, $3, $4, $5::bigint, 'api-wait', now() - interval '1 hour', NULL),
       ('other-key', 'unrelated-checkpoint', $2, $3, $4, $5::bigint, 'api-wait', now() + interval '1 hour', NULL),
       ('other-source', $1, 'unrelated-source', $3, $4, $5::bigint, 'api-wait', now() + interval '1 hour', NULL),
       ('already', $1, $2, $3, $4, $5::bigint, 'api-wait', now() + interval '1 hour', '2025-01-01T00:00:00Z')`,
    [key, source, target, projection, position, higher],
  );
}

async function runRust(
  executable: string,
  writer: PgPoolClient,
  scenario: Scenario,
  beforeCommit: () => Promise<void>,
  commit: () => Promise<unknown> = () => writer.query("COMMIT"),
) {
  const child = spawn(executable, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 15_000 });
  const exited = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => {
    child.kill();
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const frames = output[Symbol.asyncIterator]();
  const next = async (): Promise<Frame> => {
    const frame = await frames.next();
    if (frame.done || frame.value.length > 16_384) throw new Error("Missing or oversized checkpoint parity frame.");
    return JSON.parse(frame.value) as Frame;
  };
  const reply = (value: Record<string, unknown>) => {
    child.stdin.write(`${JSON.stringify(value)}\n`);
  };
  const ok = { kind: "ok" };
  let begun = false;
  try {
    expect(await next()).toEqual({ kind: "begin" });
    await writer.query("BEGIN");
    begun = true;
    reply(ok);

    const upsert = await next();
    const upsertSql = fixedSql(upsert, "upsert");
    const metadata = '{"recordedBy":"projection-poll"}';
    expect(upsert.params).toEqual([
      key,
      source,
      target,
      projection,
      position,
      null,
      1,
      1,
      null,
      metadata,
      clock,
      clock + 600_000,
    ]);
    const { rows } = await writer.query<ReadyRow>(upsertSql, [
      key,
      source,
      target,
      projection,
      position,
      null,
      1,
      1,
      null,
      metadata,
      new Date(clock).toISOString(),
      new Date(clock + 600_000).toISOString(),
    ]);
    const [row] = rows;
    if (rows.length !== 1 || !row) throw new Error("Expected one row from the disposable readiness upsert.");
    reply({
      kind: "row",
      value: {
        key: row.checkpoint_key,
        source: row.source_context_name,
        target: row.target_context_name,
        projection: row.projection_name,
        position: row.ready_position,
        cursor: row.ready_cursor,
        correlationId: row.correlation_id,
      },
    });

    const satisfy = await next();
    const satisfySql = fixedSql(satisfy, "satisfy");
    expect(satisfy.params).toEqual([key, source, position]);
    expect((await writer.query(satisfySql, [key, source, position])).rowCount).toBe(1);
    reply(ok);
    const notify = await next();
    const notifySql = fixedSql(notify, "notify");
    const notice = Array.isArray(notify.params) ? notify.params[1] : undefined;
    if (typeof notice !== "string") throw new Error("Missing Rust notification payload.");
    expect(notify.params).toEqual([channel, notice]);
    expect(JSON.parse(notice)).toEqual({
      schemaVersion: 1,
      payloadVersion: 1,
      kind: "projection.checkpoint-ready",
      source: "platform-runtime.work-signal-store",
      emittedAt: new Date(clock).toISOString(),
      ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
      payload: {
        checkpointKey: key,
        sourceContextName: source,
        targetContextName: target,
        projectionName: projection,
        readyPosition: row.ready_position,
        readyCursor: row.ready_cursor,
      },
    });
    await writer.query(notifySql, [channel, notice]);
    reply(ok);

    expect(await next()).toEqual({ kind: "commit" });
    await beforeCommit();
    if (scenario === "rollback") {
      // Run after pg_notify, so the real COMMIT refusal must discard the queued message as well as both writes.
      await writer.query("INSERT INTO fixture_deferred_child VALUES (1)");
      await expect(writer.query("COMMIT")).rejects.toMatchObject({ code: "23503" });
      reply({ kind: "commit-refused" });
      expect(await next()).toEqual({ kind: "rollback" });
      await writer.query("ROLLBACK");
      begun = false;
      reply(ok);
      expect(await next()).toEqual({ kind: "result", outcome: "commit-refused" });
    } else {
      await commit();
      begun = false;
      reply(ok);
      expect(await next()).toEqual({ kind: "result", outcome: "committed", position: row.ready_position });
    }
    child.stdin.end();
    expect((await frames.next()).done).toBe(true);
    expect(await exited).toBe(true);
  } finally {
    output.close();
    child.stdin.destroy();
    child.kill();
    try {
      if (begun) await writer.query("ROLLBACK");
    } finally {
      await exited;
    }
  }
}

async function commitWhileResetClears(writer: PgPoolClient, resetter: PgPoolClient, clear: () => Promise<void>) {
  const backend = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
  const pid = backend.rows[0]?.pid;
  if (!pid) throw new Error("Missing the disposable checkpoint writer backend.");
  await writer.query("INSERT INTO fixture_checkpoint_commit_barrier DEFAULT VALUES");
  await resetter.query("SELECT pg_advisory_lock($1::integer, $2::integer)", fixtureCommitGate);
  const committed = Promise.resolve().then(() => writer.query("COMMIT"));
  // Attach immediately; the writer might refuse while the observer checks the gate.
  void committed.catch(() => {});
  try {
    const deadline = performance.now() + 1_500;
    for (;;) {
      const waiting = await resetter.query(
        `SELECT pid FROM pg_stat_activity
         WHERE pid = $1 AND state = 'active' AND query = 'COMMIT'
           AND wait_event_type = 'Lock' AND wait_event = 'advisory'
           AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        [pid],
      );
      if (waiting.rows.length === 1) break;
      if (performance.now() >= deadline) throw new Error("The writer never entered the disposable COMMIT gate.");
      await delay(10);
    }
    await clear();
  } finally {
    try {
      const unlocked = await resetter.query<{ unlocked: boolean }>(
        "SELECT pg_advisory_unlock($1::integer, $2::integer) AS unlocked",
        fixtureCommitGate,
      );
      expect(unlocked.rows).toEqual([{ unlocked: true }]);
    } finally {
      await committed;
    }
  }
}

function incumbentOn(writer: PgPoolClient, beforeCommit: () => Promise<void>, scenario: Scenario) {
  const bound: PgTransactionalPool = {
    query: (sql, parameters) => writer.query(sql, parameters),
    connect: async () => ({
      query: async <Row = Record<string, unknown>>(sql: string, parameters?: readonly unknown[]) => {
        if (sql === "COMMIT") {
          await beforeCommit();
          if (scenario === "rollback") await writer.query("INSERT INTO fixture_deferred_child VALUES (1)");
        }
        return writer.query<Row>(sql, parameters);
      },
      release: () => {},
    }),
  };
  return createPostgresWorkSignalStore(bound, { now: () => new Date(clock) });
}

type Notice = { channel: string; payload?: string };
type NoticeClient = PgPoolClient & {
  on(event: "notification", handler: (notice: Notice) => void): void;
  off(event: "notification", handler: (notice: Notice) => void): void;
};

describe.skipIf(binary === undefined)("Rust polling checkpoint readiness against disposable PostgreSQL", () => {
  it("matches incumbent readiness and exposes the reset race while a Rust commit is in flight", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Checkpoint parity requires an absolute binary path.");
    const token = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 2,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    let writer: PgPoolClient | undefined;
    let observer: NoticeClient | undefined;
    let created = false;
    const received: string[] = [];
    const receive = (message: Notice) => {
      if (message.channel === channel) received.push(message.payload ?? "");
    };
    try {
      writer = await pool.connect();
      observer = (await pool.connect()) as NoticeClient;
      const primary = writer;
      const listener = observer;
      await assertDisposableWorkerParityDatabase(primary, token);
      await assertDisposableWorkerParityDatabase(listener, token);
      await primary.query("CREATE SCHEMA poll_checkpoint_ready_parity");
      created = true;
      for (const connection of [primary, listener]) {
        await connection.query("SET search_path TO poll_checkpoint_ready_parity, pg_catalog");
      }
      await primary.query(platformWorkSignalStoreSchemaSql);
      await primary.query("CREATE TABLE fixture_deferred_parent (id integer PRIMARY KEY)");
      await primary.query(`CREATE TABLE fixture_deferred_child (id integer REFERENCES fixture_deferred_parent(id)
                            DEFERRABLE INITIALLY DEFERRED)`);
      listener.on("notification", receive);
      await listener.query("LISTEN platform_projection_checkpoint_readiness");

      let barriers = 0;
      const drain = async () => {
        // A later notification from the same writer is an ordering barrier, not a sleep-based negative assertion.
        const sentinel = `checkpoint-parity-barrier-${++barriers}`;
        await primary.query("SELECT pg_notify($1, $2)", [channel, sentinel]);
        for (let i = 0; i < 100 && !received.includes(sentinel); i++) await delay(20);
        const messages = received.splice(0);
        expect(messages.pop()).toBe(sentinel);
        return messages.map((message) => {
          const envelope = parseWorkSignalEnvelope(message);
          if (!envelope) throw new Error("Observed an invalid readiness envelope.");
          const { emittedAt, ...comparable } = envelope;
          expect(Number.isFinite(Date.parse(emittedAt))).toBe(true);
          return comparable;
        });
      };

      for (const scenario of ["advance", "older", "rollback"] as const) {
        const exercise = async (implementation: "incumbent" | "rust") => {
          await seed(primary, scenario);
          const before = await snapshot(listener);
          const beforeCommit = async () => {
            expect(await snapshot(listener)).toEqual(before);
            expect(received).toEqual([]);
          };
          if (implementation === "rust") {
            await runRust(binary, primary, scenario, beforeCommit);
          } else {
            const incumbent = incumbentOn(primary, beforeCommit, scenario);
            const record = incumbent.recordCheckpointReady({
              checkpointKey: key,
              sourceContextName: source,
              targetContextName: target,
              projectionName: projection,
              readyPosition: BigInt(position),
              metadata: { recordedBy: "projection-poll" },
            });
            if (scenario === "rollback") await expect(record).rejects.toMatchObject({ code: "23503" });
            else expect((await record).readyPosition.toString()).toBe(scenario === "older" ? higher : position);
          }
          const rows = await snapshot(listener);
          const notifications = await drain();
          if (scenario === "rollback") {
            expect(rows).toEqual(before);
            expect(notifications).toEqual([]);
          } else {
            expect(rows.waiters.filter((row) => row.satisfied).map((row) => row.waiter_id)).toEqual(["already", "at"]);
            expect(rows.waiters.filter((row) => row.previously_satisfied).map((row) => row.waiter_id)).toEqual([
              "already",
            ]);
            const readyPosition = scenario === "older" ? higher : position;
            const older = scenario === "older";
            expect(rows.ready).toMatchObject([
              {
                ready_position: readyPosition,
                ready_cursor: older ? "higher-cursor" : null,
                schema_version: older ? 2 : 1,
                payload_version: older ? 3 : 1,
                correlation_id: older ? "existing-correlation" : null,
                metadata: older ? { prior: true, recordedBy: "projection-poll" } : { recordedBy: "projection-poll" },
                recorded_at: new Date(clock),
                expires_at: older ? new Date("2026-12-01T12:00:00.000Z") : new Date(clock + 600_000),
              },
            ]);
            expect(notifications).toMatchObject([{ kind: "projection.checkpoint-ready", payload: { readyPosition } }]);
          }
          return { rows, notifications };
        };
        const incumbent = await exercise("incumbent");
        expect(await exercise("rust")).toEqual(incumbent);
      }

      // Characterization, not cutover approval. A reset can see no matching
      // row while the writer's INSERT is invisible in its in-flight COMMIT.
      await primary.query("CREATE TABLE fixture_checkpoint_commit_barrier (id integer DEFAULT 1)");
      await primary.query(`CREATE FUNCTION fixture_pause_checkpoint_commit() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(${fixtureCommitGate[0]}, ${fixtureCommitGate[1]});
          RETURN NEW;
        END;
        $$`);
      await primary.query(`CREATE CONSTRAINT TRIGGER fixture_checkpoint_commit_gate
        AFTER INSERT ON fixture_checkpoint_commit_barrier DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fixture_pause_checkpoint_commit()`);
      await seed(primary, "advance");
      const empty = await snapshot(listener);
      expect(empty.ready).toEqual([]);
      const reset = createPostgresWorkSignalStore(listener);
      const clear = () => reset.clearCheckpointReadiness({ checkpointKeys: [key] });
      await runRust(
        binary,
        primary,
        "advance",
        async () => {
          expect(await snapshot(listener)).toEqual(empty);
        },
        () =>
          commitWhileResetClears(primary, listener, async () => {
            expect(await clear()).toBe(0);
            expect(await snapshot(listener)).toEqual(empty);
            expect(received).toEqual([]);
          }),
      );
      const afterCommit = await snapshot(listener);
      expect(afterCommit.ready).toMatchObject([{ checkpoint_key: key, ready_position: position }]);
      expect(afterCommit.waiters.filter((row) => row.satisfied).map((row) => row.waiter_id)).toEqual(["already", "at"]);
      expect(await drain()).toMatchObject([
        { kind: "projection.checkpoint-ready", payload: { checkpointKey: key, readyPosition: position } },
      ]);

      // Positive control: the same clear takes effect once the writer drains.
      expect(await clear()).toBe(1);
      expect(await snapshot(listener)).toEqual({ ready: [], waiters: afterCommit.waiters });
      expect(await drain()).toEqual([]);
    } finally {
      try {
        observer?.off("notification", receive);
        if (created && writer) await writer.query("DROP SCHEMA poll_checkpoint_ready_parity CASCADE");
      } finally {
        observer?.release();
        writer?.release();
        await (pool as typeof pool & { end: () => Promise<void> }).end();
      }
    }
  }, 60_000);
});

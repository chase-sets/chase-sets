import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createPgPool, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { describe, expect, it } from "vitest";
import { createPostgresDurableJobStore, durableJobSchemaSql } from "./durable-job-store";
import { parseWorkSignalEnvelope } from "./work-signal-composite";

const binary = process.env.WORKER_JOB_PROGRESS_PARITY_BINARY;
const jobs = "discovery_google_shopping_sync_jobs";
const events = "discovery_google_shopping_sync_job_events";
const tables = { jobsTable: jobs, eventsTable: events, notifyChannel: events };
const claim = { jobId: "parity-job", claimOwnerId: "parity-owner", claimTtlMs: 60_000 };
const progress = { completed: 7 };
const retained = { retained: true };
const createdAt = "2026-12-02T10:00:00.000Z";
const startedAt = "2026-12-02T10:01:00.123Z";
const digests = {
  update: "c1796b6794a4031c53d833a8bc9c136f793319880a6e37bef821a528ec2a8b29",
  append: "fedec120e96a6fb1fd7a35f5b92d7831617d96c68282973346cb00f3b23c7a08",
  notify: "f7599bbef8c317c1ab1a61b2bcba3c5b03855b8a536bcdf369332c567b29d92c",
} as const;

type Frame = { kind?: unknown; statement?: unknown; params?: unknown };
type Scenario = "omit" | "clear" | "expired" | "successor" | "rollback";
type Notice = { channel: string; payload?: string };
type Listener = PgPoolClient & {
  on(event: "notification", handle: (notice: Notice) => void): void;
  off(event: "notification", handle: (notice: Notice) => void): void;
};

const stale = (scenario: Scenario) => scenario === "expired" || scenario === "successor";
const expectedSnapshot = (scenario: Scenario, updatedAt: string) => ({
  jobId: claim.jobId,
  jobKind: "full-sync",
  status: "running",
  progress,
  result: scenario === "clear" ? null : retained,
  errorMessage: null,
  createdAt,
  startedAt,
  completedAt: null,
  updatedAt,
});

function fixedSql(frame: Frame, kind: keyof typeof digests): string {
  if (
    frame.kind !== kind ||
    Object.keys(frame).length !== 3 ||
    typeof frame.statement !== "string" ||
    createHash("sha256").update(frame.statement).digest("hex") !== digests[kind]
  ) {
    throw new Error("Durable job parity refused a statement outside the pinned fixture.");
  }
  return frame.statement;
}

async function runRust(
  executable: string,
  writer: PgPoolClient,
  scenario: Scenario,
  beforeCommit: () => Promise<void>,
) {
  const child = spawn(executable, [scenario === "clear" ? "clear" : "omit"], {
    env: {},
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 12_000,
  });
  const exit = new Promise<boolean>((resolve) => {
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
    if (frame.done || frame.value.length > 8192) throw new Error("Missing or oversized progress parity frame.");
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

    const update = await next();
    const bindings = [
      claim.jobId,
      claim.claimOwnerId,
      JSON.stringify(progress),
      scenario === "clear" ? "null" : null,
      "60000",
    ];
    const updateSql = fixedSql(update, "update");
    expect(update.params).toEqual(bindings);
    const rows = await writer.query<{
      job_id: string;
      job_kind: string;
      status: string;
      progress: unknown;
      result: unknown;
      error_message: string | null;
      created_at: Date;
      started_at: Date | null;
      completed_at: Date | null;
      updated_at: Date;
    }>(updateSql, bindings);
    if (stale(scenario)) {
      expect(rows.rows).toEqual([]);
      reply({ kind: "no-row" });
    } else {
      const [row] = rows.rows;
      if (rows.rows.length !== 1 || !row || row.job_id !== claim.jobId) throw new Error("Missing fixture job row.");
      const value = {
        job_kind: row.job_kind,
        status: row.status,
        progress: row.progress,
        result: row.result,
        error_message: row.error_message,
        created_at: row.created_at.toISOString(),
        started_at: row.started_at?.toISOString() ?? null,
        completed_at: row.completed_at?.toISOString() ?? null,
        updated_at: row.updated_at.toISOString(),
      };
      reply({ kind: "row", jobId: row.job_id, value });

      const append = await next();
      const appendSql = fixedSql(append, "append");
      // Rust's JSON map order is different from JS's; compare the exact
      // fields and use the received encoding only after checking all of them.
      const snapshot = Array.isArray(append.params) ? append.params[1] : undefined;
      if (typeof snapshot !== "string") throw new Error("Missing fixture status snapshot.");
      expect(append.params).toEqual([claim.jobId, snapshot]);
      expect(JSON.parse(snapshot)).toEqual(expectedSnapshot(scenario, value.updated_at));
      const appended = await writer.query<{ sequence: number }>(appendSql, [claim.jobId, snapshot]);
      expect(appended.rows).toEqual([{ sequence: 4 }]);
      reply({ kind: "sequence", sequence: 4 });
      const notify = await next();
      const notifySql = fixedSql(notify, "notify");
      const wire = JSON.stringify({
        schemaVersion: 1,
        payloadVersion: 1,
        kind: "durable-job.event",
        source: "durable-job-store",
        emittedAt: "1970-01-01T00:00:00.000Z",
        payload: { jobId: claim.jobId, sequence: 4 },
      });
      expect(notify.params).toEqual([events, wire]);
      await writer.query(notifySql, [events, wire]);
      reply(ok);
    }

    expect(await next()).toEqual({ kind: "commit" });
    await beforeCommit();
    if (scenario === "rollback") {
      await writer.query("INSERT INTO fixture_child VALUES (1)");
      await expect(writer.query("COMMIT")).rejects.toMatchObject({ code: "23503" });
      reply({ kind: "commit-refused" });
      expect(await next()).toEqual({ kind: "rollback" });
      await writer.query("ROLLBACK");
      reply(ok);
    } else {
      const committed = await writer.query("COMMIT");
      if (!("command" in committed) || committed.command !== "COMMIT") {
        throw new Error("PostgreSQL did not acknowledge fixture COMMIT.");
      }
      reply(ok);
    }
    begun = false;
    expect(await next()).toEqual({
      kind: "result",
      outcome: scenario === "rollback" ? "commit-refused" : stale(scenario) ? "claim-refused" : "committed",
    });
    child.stdin.end();
    expect((await frames.next()).done).toBe(true);
    expect(await exit).toBe(true);
  } finally {
    output.close();
    child.stdin.destroy();
    child.kill();
    try {
      if (begun) await writer.query("ROLLBACK");
    } finally {
      await exit;
    }
  }
}

function incumbentOn(writer: PgPoolClient, scenario: Scenario, beforeCommit: () => Promise<void>) {
  const bound: PgTransactionalPool = {
    query: writer.query.bind(writer),
    connect: async () => ({
      query: async <Row = Record<string, unknown>>(sql: string, parameters?: readonly unknown[]) => {
        if (sql === "COMMIT") {
          await beforeCommit();
          if (scenario === "rollback") await writer.query("INSERT INTO fixture_child VALUES (1)");
        }
        return writer.query<Row>(sql, parameters);
      },
      release: () => {},
    }),
  };
  const store = createPostgresDurableJobStore(bound, tables);
  return store.updateProgress({ ...claim, progress, ...(scenario === "clear" ? { result: null } : {}) });
}

async function capture(connection: PgPoolClient) {
  const job = await connection.query<Record<string, unknown> & { updated_at: Date }>(
    `SELECT status, claim_owner_id, progress, result, result IS NULL AS result_sql_null, updated_at,
            claimed_until > updated_at + interval '45 seconds' AS renewed
       FROM discovery_google_shopping_sync_jobs WHERE job_id = $1`,
    [claim.jobId],
  );
  const status = await connection.query<{ sequence: number; event_name: string; snapshot: Record<string, unknown> }>(
    `SELECT sequence, event_name, snapshot FROM discovery_google_shopping_sync_job_events
       WHERE job_id = $1 ORDER BY sequence`,
    [claim.jobId],
  );
  return {
    jobs: job.rows.map(({ updated_at: _, ...row }) => row),
    times: job.rows.map(({ updated_at }) => updated_at.toISOString()),
    status: status.rows,
  };
}

describe.skipIf(binary === undefined)("Rust durable job progress against disposable PostgreSQL", () => {
  it("matches incumbent writes, fences stale claims and suppresses rolled-back events and wakes", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Job parity requires an absolute binary path.");
    const token = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 2,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    let writer: PgPoolClient | undefined;
    let listener: Listener | undefined;
    let created = false;
    const received: string[] = [];
    const receive = (notice: Notice) => {
      if (notice.channel === events) received.push(notice.payload ?? "");
    };
    try {
      const primary = (writer = await pool.connect());
      const observer = (listener = (await pool.connect()) as Listener);
      await assertDisposableWorkerParityDatabase(primary, token);
      await assertDisposableWorkerParityDatabase(observer, token);
      await primary.query("CREATE SCHEMA durable_job_progress_parity");
      created = true;
      for (const connection of [primary, observer]) {
        await connection.query("SET search_path TO durable_job_progress_parity, pg_catalog");
      }
      await primary.query(durableJobSchemaSql(tables));
      await primary.query("CREATE TABLE fixture_parent (id integer PRIMARY KEY)");
      await primary.query(
        "CREATE TABLE fixture_child (id integer REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED)",
      );
      observer.on("notification", receive);
      await observer.query("LISTEN discovery_google_shopping_sync_job_events");
      let barrier = 0;
      const notifications = async () => {
        const sentinel = `durable-job-progress-barrier-${++barrier}`;
        await primary.query("SELECT pg_notify($1, $2)", [events, sentinel]);
        for (let i = 0; i < 100 && !received.includes(sentinel); i++) await delay(20);
        const messages = received.splice(0);
        expect(messages.pop()).toBe(sentinel);
        return messages.map((message) => {
          const parsed = parseWorkSignalEnvelope(message);
          if (!parsed) throw new Error("Observed an invalid durable job notice.");
          const { emittedAt, ...envelope } = parsed;
          expect(Number.isFinite(Date.parse(emittedAt))).toBe(true);
          return envelope;
        });
      };

      for (const scenario of ["omit", "clear", "expired", "successor", "rollback"] as const) {
        const exercise = async (implementation: "incumbent" | "rust") => {
          await primary.query(
            "TRUNCATE discovery_google_shopping_sync_job_events, discovery_google_shopping_sync_jobs",
          );
          await primary.query(
            `INSERT INTO discovery_google_shopping_sync_jobs
               (job_id, job_kind, status, progress, result, claim_owner_id, claimed_until,
                created_at, started_at, updated_at, payload, event_context)
             VALUES ($1, 'full-sync', 'running', '{"completed":1}', $2::jsonb, $3,
                     now() + ($4::text || ' seconds')::interval, $5, $6, now(),
                     '{"internalPayload":"must-not-publish"}', '{"internalContext":"must-not-publish"}')`,
            [
              claim.jobId,
              JSON.stringify(retained),
              scenario === "successor" ? "successor" : claim.claimOwnerId,
              scenario === "expired" ? -30 : 30,
              createdAt,
              startedAt,
            ],
          );
          await primary.query(
            `INSERT INTO discovery_google_shopping_sync_job_events (job_id, sequence, event_name, snapshot, created_at)
             VALUES ($1, 3, 'status', '{"seeded":true}', now())`,
            [claim.jobId],
          );
          const before = await capture(observer);
          const beforeCommit = async () => {
            expect(await capture(observer)).toEqual(before);
            expect(received).toEqual([]);
          };
          if (implementation === "rust") await runRust(binary, primary, scenario, beforeCommit);
          else {
            const incumbent = incumbentOn(primary, scenario, beforeCommit);
            if (scenario === "rollback") await expect(incumbent).rejects.toMatchObject({ code: "23503" });
            else expect(await incumbent).toBe(!stale(scenario));
          }
          const after = await capture(observer);
          const notices = await notifications();
          if (stale(scenario) || scenario === "rollback") {
            expect(after).toEqual(before);
            expect(notices).toEqual([]);
          } else {
            expect(after.jobs).toEqual([
              {
                status: "running",
                claim_owner_id: claim.claimOwnerId,
                progress,
                result: scenario === "clear" ? null : retained,
                result_sql_null: false,
                renewed: true,
              },
            ]);
            const [updatedAt] = after.times;
            if (after.times.length !== 1 || !updatedAt) throw new Error("Missing fixture job timestamp.");
            expect(after.status).toEqual([
              ...before.status,
              { sequence: 4, event_name: "status", snapshot: expectedSnapshot(scenario, updatedAt) },
            ]);
            expect(notices).toEqual([
              {
                schemaVersion: 1,
                payloadVersion: 1,
                kind: "durable-job.event",
                source: "durable-job-store",
                payload: { jobId: claim.jobId, sequence: 4 },
              },
            ]);
          }
          // Separate fixture passes get different database times. Check each
          // persisted timestamp above before removing it for the parity comparison.
          const status = after.status.map(({ snapshot, ...event }) => {
            const { updatedAt: _, ...fields } = snapshot;
            return { ...event, snapshot: fields };
          });
          return { jobs: after.jobs, status, notices };
        };
        const incumbent = await exercise("incumbent");
        expect(await exercise("rust")).toEqual(incumbent);
      }
    } finally {
      try {
        listener?.off("notification", receive);
        if (created) await writer?.query("DROP SCHEMA durable_job_progress_parity CASCADE");
      } finally {
        listener?.release();
        writer?.release();
        await (pool as typeof pool & { end: () => Promise<void> }).end();
      }
    }
  }, 30_000);
});

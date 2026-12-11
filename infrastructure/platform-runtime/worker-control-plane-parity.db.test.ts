import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createPgPool, type PgPoolClient } from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { describe, expect, it } from "vitest";
import { bootstrapPlatformControlPlane, createPostgresPlatformControlPlane } from "./control-plane";
import { createEventConsumerAdmission, type EventConsumerAdmissionDecision } from "./worker-event-capability";

// Set to the absolute path of the worker_control_plane_db_parity example
// only for an admitted run with an empty, disposable loopback database.
// The run receipt must identify the source revision and binary digest, and
// show the DB case passing (not skipped).
const parityBinary = process.env.WORKER_CONTROL_PLANE_PARITY_BINARY;
const statementDigests = {
  heartbeat: "e58c4382f29de0e8ec5cbd27c350b794216bc6a7c4792889f6c824019e56d451",
  admission: "883974e850b2a42e7317cf8efae3ce1218ab3052ccae09c0b7d9f9620ff4771b",
  "lease-acquire": "22a6556b7de348d545e4fb4849a9dff7be61d901ffaac694ed6d5068fd4598f9",
  "lease-renew": "b6f525f3887e4c3b260b9b67b9906b8f16e5e7e4d9ba5bfbcd60cf0027329af7",
  "lease-release": "4edf184bd0d3ce20daa7c5f70c6454be5905617252e66c8fa8bf52b382648639",
  "runner-status": "07f361d61a1b2876ddb35847ef27a2f05b34308167b121a1bfcff7b24d0e64d5",
} as const;
const metadata = { consumedEventTypes: ["legacy.event", "new.event"], fixture: true };

type Command = Exclude<keyof typeof statementDigests, "runner-status"> | "closed";
type Frame = { kind?: unknown; statement?: unknown; params?: unknown; value?: unknown };
type LeaseSessionProbe = (hooks: {
  duringWork: (token: string) => Promise<void>;
  duringDrain: () => Promise<void>;
}) => Promise<void>;

async function withRust<T>(
  binary: string,
  client: PgPoolClient,
  test: (run: (command: Command) => Promise<unknown>, leaseSession: LeaseSessionProbe) => Promise<T>,
): Promise<T> {
  const child = spawn(binary, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 30_000 });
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
    if (frame.done || frame.value.length > 16_384) throw new Error("Missing or oversized worker parity frame.");
    return JSON.parse(frame.value) as Frame;
  };
  let leaseToken: string | undefined;
  const queryFrame = async (
    command: keyof typeof statementDigests,
    expectedRows?: number,
    statusProcessed?: 0 | 7 | 11,
  ) => {
    const { kind, statement, params } = await next();
    if (
      kind !== "query" ||
      typeof statement !== "string" ||
      createHash("sha256").update(statement).digest("hex") !== statementDigests[command]
    ) {
      throw new Error("Worker parity refused an unreviewed statement.");
    }
    let reply: Record<string, unknown>;
    if (command === "heartbeat") {
      const encodedMetadata = JSON.stringify(metadata);
      expect(params).toEqual(["candidate", "platform-worker", encodedMetadata]);
      const write = await client.query(statement, ["candidate", "platform-worker", encodedMetadata]);
      expect(write.rowCount).toBe(1);
      reply = { kind: "written" };
    } else if (command === "admission") {
      expect(params).toEqual(["platform-worker"]);
      const { rows } = await client.query<{
        snapshot_at: Date;
        quiesced_at: Date | null;
        workers: unknown;
        lease_owner_ids: unknown;
      }>(statement, ["platform-worker"]);
      const row = rows[0];
      if (rows.length !== 1 || !row) throw new Error("Expected exactly one disposable cohort row.");
      reply = {
        kind: "snapshot",
        snapshotAtMs: row.snapshot_at.getTime(),
        quiescedAtMs: row.quiesced_at?.getTime() ?? null,
        workers: row.workers,
        leaseOwnerIds: row.lease_owner_ids,
      };
    } else if (command === "lease-acquire") {
      expect(params).toEqual(["parity-lease", "rust-worker", "30000", "{}"]);
      const claim = await client.query<{
        lease_name: string;
        owner_id: string;
        fencing_token: string;
        expires_at: Date;
      }>(statement, ["parity-lease", "rust-worker", "30000", "{}"]);
      const row = claim.rows[0];
      if (claim.rows.length > 1 || (row && !/^[1-9][0-9]{0,18}$/.test(row.fencing_token))) {
        throw new Error("Expected a disposable lease row with a positive bigint token, or no row.");
      }
      leaseToken = row?.fencing_token;
      reply = {
        kind: "lease",
        value: row
          ? {
              leaseName: row.lease_name,
              ownerId: row.owner_id,
              fencingToken: row.fencing_token,
              expiresAtMs: row.expires_at.getTime(),
            }
          : null,
      };
    } else {
      if (!leaseToken) throw new Error("No database receipt to bind renewal or release.");
      const fence = ["parity-lease", "rust-worker", leaseToken];
      if (command === "runner-status") {
        if (statusProcessed === undefined || expectedRows !== (statusProcessed === 11 ? 0 : 1)) {
          throw new Error("Expected a fixed runner status case.");
        }
        const bindings = [
          "parity-runner",
          "projection-group",
          fence[1],
          leaseToken,
          "running",
          statusProcessed,
          null,
        ];
        expect(params).toEqual(bindings);
        const status = await client.query(statement, bindings);
        expect(status.rowCount).toBe(expectedRows);
        reply = { kind: "runner-status", rows: status.rowCount };
      } else if (command === "lease-renew") {
        expect(params).toEqual([...fence, "30000"]);
        const renewed = await client.query(statement, [...fence, "30000"]);
        if (expectedRows !== undefined) expect(renewed.rowCount).toBe(expectedRows);
        reply = { kind: "renewed", rows: renewed.rowCount ?? 0 };
      } else {
        expect(params).toEqual(fence);
        const released = await client.query(statement, fence);
        if (expectedRows !== undefined) expect(released.rowCount).toBe(expectedRows);
        leaseToken = undefined;
        reply = { kind: "written" };
      }
    }
    child.stdin.write(`${JSON.stringify(reply)}\n`);
  };
  const run = async (command: Command) => {
    child.stdin.write(`${command}\n`);
    if (command !== "closed") await queryFrame(command);
    const result = await next();
    expect(result.kind).toBe("result");
    return result.value;
  };
  const leaseSession: LeaseSessionProbe = async ({ duringWork, duringDrain }) => {
    child.stdin.write("lease-session-renewal-loss\n");
    await queryFrame("lease-acquire");
    await queryFrame("runner-status", 1, 0);
    await queryFrame("runner-status", 1, 7);
    const working = await next();
    if (!leaseToken || working.kind !== "work-pending" || working.value !== leaseToken) {
      throw new Error("Expected work to begin under the exact Rust fence.");
    }
    await duringWork(leaseToken);
    await queryFrame("runner-status", 0, 11);
    expect(await next()).toEqual({ kind: "status-fenced" });
    await queryFrame("lease-renew", 0);
    expect(await next()).toEqual({ kind: "drain-pending" });
    await duringDrain();
    await queryFrame("lease-release", 0);
    expect(await next()).toEqual({ kind: "result", value: "renewal-lost" });
  };
  try {
    const result = await test(run, leaseSession);
    child.stdin.end();
    expect((await frames.next()).done).toBe(true);
    expect(await exited).toBe(true);
    return result;
  } finally {
    output.close();
    child.stdin.destroy();
    child.kill();
    await exited;
  }
}

describe.skipIf(parityBinary === undefined)("native worker control plane against disposable Postgres", () => {
  it("keeps admission closed until quiesce and a live capable cohort, then recloses on a returning old worker", async () => {
    if (!parityBinary || !isAbsolute(parityBinary)) throw new Error("Worker parity requires an absolute binary path.");
    const binary = parityBinary;
    const databaseToken = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 1,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 3_000,
    });
    try {
      const client = await pool.connect();
      let begun = false;
      try {
        await assertDisposableWorkerParityDatabase(client, databaseToken);
        await client.query("BEGIN");
        begun = true;
        // Refuse a pre-existing schema and put no persistent schema on the search path.
        await client.query("CREATE SCHEMA worker_control_plane_parity");
        await client.query("SET LOCAL search_path TO worker_control_plane_parity, pg_catalog");
        await client.query("SET LOCAL TIME ZONE 'UTC'");
        await bootstrapPlatformControlPlane(client);
        await withRust(binary, client, async (runRust) => {
          const requirement = { anchorEventType: "legacy.event", requiredEventTypes: ["new.event"] };
          const incumbent = createEventConsumerAdmission({ open: true, db: client, requirement });
          const closed = await createEventConsumerAdmission({ open: false, db: client, requirement }).check();
          expect(closed).toEqual({ admitted: false, reason: "switch_closed" });
          expect(await runRust("closed")).toEqual(closed);
          const check = async (expected: EventConsumerAdmissionDecision) => {
            const decision = await incumbent.check();
            expect(decision).toEqual(expected);
            expect(await runRust("admission")).toEqual(decision);
          };

          await check({ admitted: false, reason: "workers_not_quiesced", workerIds: [] });
          await client.query(`INSERT INTO platform_worker_quiesces (worker_kind, quiesced_at)
                            VALUES ('platform-worker', now() - interval '2 minutes')`);
          await check({ admitted: false, reason: "no_capable_worker", workerIds: [] });
          await client.query(`INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, started_at, heartbeat_at)
                            VALUES ('retired', 'platform-worker', now() - interval '5 minutes', now() - interval '4 minutes'),
                                   ('candidate', 'platform-worker', now() - interval '90 seconds', now() - interval '9 seconds'),
                                   ('unrelated', 'other-worker', now(), now())`);
          await client.query(`INSERT INTO platform_control_leases
                              (lease_name, owner_id, fencing_token, expires_at, acquired_at, renewed_at)
                            VALUES ('retired-lease', 'retired', 1, now() + interval '1 minute', now(), now())`);
          await check({ admitted: false, reason: "retired_worker_holds_lease", workerIds: ["retired"] });

          expect(await runRust("heartbeat")).toBeNull();
          const { rows } =
            await client.query(`SELECT metadata, started_at = now() - interval '90 seconds' AS retained_start,
                                                   heartbeat_at = now() AS renewed
                                              FROM platform_worker_heartbeats WHERE worker_id = 'candidate'`);
          expect(rows).toEqual([{ metadata, retained_start: true, renewed: true }]);
          await check({ admitted: false, reason: "retired_worker_holds_lease", workerIds: ["retired"] });
          await client.query(
            `UPDATE platform_control_leases SET expires_at = now() WHERE lease_name = 'retired-lease'`,
          );
          await check({ admitted: true });

          // These heartbeat times are after quiesce, so this tests liveness, not retirement.
          await client.query(`UPDATE platform_worker_heartbeats SET heartbeat_at = now() - interval '60 seconds'
                            WHERE worker_id = 'candidate'`);
          await check({ admitted: true });
          await client.query(`UPDATE platform_worker_heartbeats SET heartbeat_at = now() - interval '61 seconds'
                            WHERE worker_id = 'candidate'`);
          await check({ admitted: false, reason: "no_capable_worker", workerIds: [] });
          expect(await runRust("heartbeat")).toBeNull();
          await check({ admitted: true });

          await client.query(`UPDATE platform_worker_heartbeats SET heartbeat_at = now() WHERE worker_id = 'retired'`);
          await check({ admitted: false, reason: "worker_without_capability", workerIds: ["retired"] });
        });
      } finally {
        try {
          if (begun) await client.query("ROLLBACK");
        } finally {
          client.release();
        }
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);

  it("fences leases and runner status across mixed-runtime takeover", async () => {
    if (!parityBinary || !isAbsolute(parityBinary)) throw new Error("Worker parity requires an absolute binary path.");
    const binary = parityBinary;
    const databaseToken = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const pool = createPgPool(disposableWorkerParityUrl(process.env.TEST_DATABASE_URL), {
      max: 2,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 8_000,
    });
    try {
      const primary = await pool.connect();
      let createdSchema = false;
      try {
        await assertDisposableWorkerParityDatabase(primary, databaseToken);
        const secondary = await pool.connect();
        try {
          await assertDisposableWorkerParityDatabase(secondary, databaseToken);
          await primary.query("CREATE SCHEMA worker_lease_fence_parity");
          createdSchema = true;
          await primary.query("SET search_path TO worker_lease_fence_parity, pg_catalog");
          await secondary.query("SET search_path TO worker_lease_fence_parity, pg_catalog");
          await bootstrapPlatformControlPlane(primary);
          const incumbent = createPostgresPlatformControlPlane({
            query: (statement, params) => secondary.query(statement, params),
            connect: async () => {
              throw new Error("The incumbent lease operations must use the bound session.");
            },
          });
          const primaryPid = (await primary.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
          const secondaryPid = (await secondary.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
          if (!primaryPid || !secondaryPid || primaryPid === secondaryPid) {
            throw new Error("Expected two distinct disposable PostgreSQL backends.");
          }
          const claim = (ownerId: string) =>
            incumbent.acquireLease({ leaseName: "parity-lease", ownerId, ttlMs: 30_000 });
          await withRust(binary, primary, async (rust, probeLeaseSession) => {
            const old = await claim("incumbent");
            if (!old) throw new Error("Expected the incumbent's initial lease.");
            expect(await rust("lease-acquire")).toBeNull();
            const expire = () =>
              primary.query(`UPDATE platform_control_leases SET expires_at = now() - interval '1 second'
                             WHERE lease_name = 'parity-lease'`);
            expect((await expire()).rowCount).toBe(1);
            await primary.query("BEGIN");
            type Contender = { value: Awaited<ReturnType<typeof claim>> } | { error: unknown };
            let nextToken: string;
            let waiting: Promise<Contender> | undefined;
            let contender: Contender | undefined;
            let committed = false;
            try {
              const token = await rust("lease-acquire");
              if (typeof token !== "string") throw new Error("Expected the Rust contender to acquire.");
              nextToken = token;
              expect(BigInt(nextToken)).toBeGreaterThan(BigInt(old.fencingToken));
              waiting = claim("contender").then(
                (value) => ({ value }),
                (error: unknown) => ({ error }),
              );
              let observed = false;
              for (let attempt = 0; attempt < 40; attempt++) {
                const blockers = await primary.query<{ blocked: boolean }>(
                  "SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked",
                  [primaryPid, secondaryPid],
                );
                if (blockers.rows[0]?.blocked) {
                  observed = true;
                  break;
                }
                await delay(50);
              }
              expect(observed, "The incumbent contender must wait on the uncommitted Rust acquisition").toBe(true);
              await primary.query("COMMIT");
              committed = true;
            } finally {
              if (!committed) await primary.query("ROLLBACK");
              contender = await waiting;
            }
            if (!contender) throw new Error("Missing the observed incumbent contender's receipt.");
            if ("error" in contender) throw contender.error;
            expect(contender.value).toBeNull();

            expect(await incumbent.renewLease(old, 30_000)).toBe(false);
            await incumbent.releaseLease(old);
            expect(await rust("lease-renew")).toBe(true);
            expect((await expire()).rowCount).toBe(1);
            expect(await rust("lease-renew")).toBe(false);
            const winner = await claim("incumbent-again");
            if (!winner) throw new Error("Expected a TypeScript takeover after Rust's expiry.");
            expect(BigInt(winner.fencingToken)).toBeGreaterThan(BigInt(nextToken));
            expect(await rust("lease-renew")).toBe(false);
            expect(await rust("lease-release")).toBeNull();
            expect(await incumbent.renewLease(winner, 30_000)).toBe(true);
            await incumbent.releaseLease(winner);
            const afterRelease = await rust("lease-acquire");
            if (typeof afterRelease !== "string") throw new Error("Expected Rust acquisition after incumbent release.");
            expect(BigInt(afterRelease)).toBeGreaterThan(BigInt(winner.fencingToken));
            expect(await rust("lease-release")).toBeNull();
            const last = await claim("after-rust-release");
            if (!last) throw new Error("Expected the lease to be available after the valid Rust release.");
            expect(BigInt(last.fencingToken)).toBeGreaterThan(BigInt(afterRelease));
            await incumbent.releaseLease(last);

            // Now drive the actual Rust lease-session loop, not just its individual
            // SQL operations. A takeover reusing the owner ID leaves the
            // fencing token as the only difference between leases.
            let successor: Awaited<ReturnType<typeof claim>> = null;
            let successorStatus: Awaited<ReturnType<typeof incumbent.listRunnerStatuses>> | undefined;
            const requireSuccessor = () => {
              if (!successor) throw new Error("Missing the TypeScript successor.");
              return successor;
            };
            await probeLeaseSession({
              duringWork: async (token) => {
                expect(BigInt(token)).toBeGreaterThan(BigInt(last.fencingToken));
                const [running, ...extraStatuses] = await incumbent.listRunnerStatuses();
                expect(extraStatuses).toHaveLength(0);
                expect(running).toMatchObject({
                  runner_name: "parity-runner",
                  runner_kind: "projection-group",
                  owner_id: "rust-worker",
                  fencing_token: token,
                  state: "running",
                  last_processed: 7,
                  last_error: null,
                });
                const expired = await primary.query(
                  `UPDATE platform_control_leases SET expires_at = now() - interval '1 second'
                   WHERE lease_name = 'parity-lease' AND owner_id = 'rust-worker' AND fencing_token = $1::bigint`,
                  [token],
                );
                expect(expired.rowCount).toBe(1);
                successor = await claim("rust-worker");
                if (!successor) throw new Error("Expected takeover of the expired Rust session.");
                expect(BigInt(successor.fencingToken)).toBeGreaterThan(BigInt(token));
                await incumbent.recordRunnerStatus({
                  runnerName: "parity-runner",
                  runnerKind: "projection-group",
                  ownerId: "rust-worker",
                  fencingToken: successor.fencingToken,
                  state: "degraded",
                  lastProcessed: 3,
                  lastError: "incumbent status fixture",
                });
                successorStatus = await incumbent.listRunnerStatuses();
                expect(successorStatus).toHaveLength(1);
                expect(successorStatus[0]).toMatchObject({
                  fencing_token: successor.fencingToken,
                  owner_id: "rust-worker",
                  state: "degraded",
                  last_processed: 3,
                  last_error: "incumbent status fixture",
                });
              },
              duringDrain: async () => {
                expect(await incumbent.listRunnerStatuses()).toEqual(successorStatus);
                expect(await incumbent.renewLease(requireSuccessor(), 30_000)).toBe(true);
              },
            });
            expect(await incumbent.renewLease(requireSuccessor(), 30_000)).toBe(true);
            expect(await incumbent.listRunnerStatuses()).toEqual(successorStatus);
            await incumbent.releaseLease(requireSuccessor());
          });
        } finally {
          secondary.release();
        }
      } finally {
        try {
          if (createdSchema) await primary.query("DROP SCHEMA worker_lease_fence_parity CASCADE");
        } finally {
          primary.release();
        }
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);
});

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createCertificates, startTlsProxy } from "@chase-sets/event-core-postgres/managed-postgres-tls.test-support";
import { expect, it } from "vitest";
import { createPostgresPlatformControlPlane, platformControlPlaneSchemaSql } from "./control-plane";
import { durableJobSchemaSql } from "./durable-job-store";
import { createPostgresDurableJobWorkUnitStore, durableJobWorkUnitSchemaSql } from "./durable-job-work-units";
import { attributeProjectionHotLag } from "./projection-hot-lag-evidence";
import { createPostgresWorkSignalStore } from "./work-signal-store";

const name = "worker_front_parity";
/** Each role has the schema of its name. */
const roles = ["front_control", "front_work"] as const;
/** In the order in which the TypeScript worker tells them. */
const workflows = [
  ["catalog.source-observation-bulk-review", "catalog_source_observation_bulk_review"],
  ["catalog.source-observation-integration", "catalog_source_observation_integration"],
  ["catalog.authoring-bulk", "catalog_authoring_bulk"],
  ["inventory.import-batch", "inventory_import_batch"],
  ["pricing.recommendations", "pricing_recommendation"],
  ["settlement.payout-reconciliation", "settlement_payout_reconciliation"],
] as const;
const tablesOf = (stem: string) => ({
  jobsTable: `${stem}_jobs`,
  eventsTable: `${stem}_job_events`,
  workUnitsTable: `${stem}_work_units`,
});

/** What the host would say of its own work. */
const said = {
  runtimeProfile: "production",
  workerKind: "platform-worker",
  loop: { state: "running" },
  loops: [{ name: "wakes", state: "running", activeRunnerCount: 1, maxConcurrentRunners: 4 }],
  capacity: { totalRunners: 12 },
  databasePoolPressure: { counterAvailability: { status: "available" }, pools: [] },
  projectionWakeControls: { schedulerEnabled: true, hotLaneReservedRunnerSlots: 1 },
  projectionWakeRelay: { enabled: false },
};
const heartbeat = { consumedEventTypes: ["legacy.event", "new.event"], loopState: "running", share: 0.1 };

function configuration() {
  const url = process.env.WORKER_FRONT_URL,
    marker = process.env.WORKER_FRONT_MARKER,
    binary = process.env.WORKER_FRONT_BINARY,
    // Staging runs PostgreSQL 18 and production 16; the fixture asserts the one it is given.
    major = process.env.WORKER_FRONT_PG_MAJOR ?? "18";
  if ([url, marker, binary].every((value) => value === undefined)) return undefined;
  const at =
    url && /^postgresql:\/\/worker_front_parity:[0-9a-f]{64}@127\.0\.0\.1:[1-9]\d{0,4}\/worker_front_parity$/u.test(url)
      ? URL.parse(url)
      : null;
  if (
    !at ||
    at.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !binary ||
    !["16", "18"].includes(major) ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary)
  )
    throw new Error("invalid worker front fixture");
  return { url: at, marker, binary, major: Number(major) };
}

function schemaPool(raw: PgTransactionalPool, schema: (typeof roles)[number]): PgTransactionalPool {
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

async function setup(raw: PgTransactionalPool, marker: string, major: number) {
  const passwords = roles.map(() => randomBytes(32).toString("hex"));
  await withPgTransaction(raw, async (db) => {
    const { rows } = await db.query(
      `SELECT current_database()=$1 AND current_user=current_database() AND session_user=current_user AND d.datdba=r.oid AND r.rolsuper
        AND shobj_description(d.oid,'pg_database')=$2 AND current_setting('server_version_num')::int / 10000=$4
        AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname=ANY($3::text[]))
        AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('public','information_schema')) AS fresh
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user WHERE d.datname=current_database()`,
      [name, "worker-front-parity:" + marker, roles, major],
    );
    expect(rows).toEqual([{ fresh: true }]);
    for (const [i, role] of roles.entries()) {
      await db.query(`CREATE SCHEMA ${role}`);
      await db.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[i]}'`);
      await db.query(`ALTER ROLE ${role} IN DATABASE ${name} SET search_path TO ${role},pg_catalog`);
      await db.query(`GRANT USAGE ON SCHEMA ${role} TO ${role}`);
    }
  });
  const control = schemaPool(raw, "front_control");
  const work = schemaPool(raw, "front_work");
  await control.query(platformControlPlaneSchemaSql);
  await control.query(`GRANT SELECT ON platform_runner_statuses, platform_control_leases,
      platform_projection_status_snapshots, platform_projection_wake_intents TO front_control;
    GRANT SELECT, INSERT, UPDATE ON platform_worker_heartbeats TO front_control`);
  for (const [, stem] of workflows) {
    const tables = tablesOf(stem);
    await work.query(durableJobSchemaSql(tables));
    await work.query(durableJobWorkUnitSchemaSql(tables));
    await work.query(`GRANT SELECT ON ${tables.workUnitsTable} TO front_work`);
  }
  return { control, work, passwords };
}

/** Rows of every kind that the status tells apart, with more than a hundred workers long gone. */
async function fill(control: PgTransactionalPool, work: PgTransactionalPool) {
  await control.query(`
    INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, metadata, started_at, heartbeat_at)
      SELECT 'gone-' || lpad(n::text, 3, '0'), 'platform-worker', jsonb_build_object('n', n, 'part', n / 8.0),
        now() - interval '2 days', now() - interval '20 minutes' - (n / 2) * interval '1 minute'
      FROM generate_series(1, 130) AS n;
    INSERT INTO platform_worker_heartbeats (worker_id, worker_kind, metadata, started_at, heartbeat_at) VALUES
      ('active', 'platform-worker', '{"consumedEventTypes":["legacy.event"],"nested":{"at":null}}', now() - interval '1 hour', now() - interval '2 seconds'),
      ('stale', 'platform-worker', '{}', now() - interval '1 hour', now() - interval '5 minutes'),
      ('forgotten', 'platform-worker', '{}', now() - interval '20 days', now() - interval '8 days'),
      ('ahead', 'other-worker', '{}', now(), now() + interval '1 hour');
    INSERT INTO platform_runner_statuses (runner_name, runner_kind, owner_id, fencing_token, state, last_processed, last_error, last_ran_at, updated_at) VALUES
      ('job:a', 'scheduled-job', 'active', 9007199254740993, 'completed', 3, NULL, now() - interval '1.234567 seconds', now()),
      ('job:B', 'scheduled-job', NULL, NULL, 'failed', 0, 'It “failed”.', NULL, now()),
      ('projection-group:catalog.x', 'projection-group', 'stale', 4, 'degraded', 0, 'late', now(), now());
    INSERT INTO platform_control_leases (lease_name, owner_id, fencing_token, expires_at, metadata, acquired_at, renewed_at) VALUES
      ('native-job:a', 'active', 9007199254740993, now() + interval '30 seconds', '{"a":[1,2.50]}', now(), now()),
      ('projection-group:catalog.x', 'stale', 4, now() - interval '1 minute', '{}', now() - interval '1 hour', now() - interval '2 minutes');
    INSERT INTO platform_projection_status_snapshots (projection_key, target_context_name, projection_name, runner_name, owner_id, fencing_token, status, updated_at) VALUES
      ('pricing:p', 'pricing', 'p', 'projection-group:pricing.p', 'active', 2, '{"state":"caught-up","blockedStreamCount":0,"lag":0}', now()),
      ('catalog:x', 'catalog', 'x', 'projection-group:catalog.x', 'stale', NULL, '{"state":"degraded","blockedStreamCount":2,"poisonEventCount":1}', now() - interval '3 minutes')`);
  await control.query(`
    INSERT INTO platform_projection_wake_intents (wake_intent_id, coalescing_key, source_context_name, target_context_name,
        projection_name, checkpoint_key, required_position, priority_lane, origin, state, claimed_until, next_eligible_at, attempt_count, created_at, expires_at)
      SELECT 'wake-' || n, 'key-' || n, 'catalog', (ARRAY['pricing', 'discovery'])[1 + n % 2], 'p' || n % 3, 'p' || n % 3 || ':catalog:v1', n,
        (ARRAY['hot', 'standard', 'bulk'])[1 + n % 3], (ARRAY['relay', 'api-wait', 'reconciliation', 'operator'])[1 + n % 4],
        (ARRAY['queued', 'claimed', 'completed', 'failed', 'expired'])[1 + n % 5],
        CASE WHEN n % 5 = 1 THEN now() + (n - 20) * interval '1 minute' END, now(), n % 7,
        now() - n * interval '1.5 seconds', now() + interval '1 hour'
      FROM generate_series(1, 40) AS n`);
  for (const [i, [, stem]] of workflows.entries()) {
    const { jobsTable, workUnitsTable } = tablesOf(stem);
    // The last one keeps no parts at all.
    const parts = i === workflows.length - 1 ? 0 : 9 + i;
    await work.query(
      `INSERT INTO ${jobsTable} (job_id, job_kind, status, created_at, updated_at) VALUES ('job', 'kind', 'running', now(), now())`,
    );
    await work.query(`INSERT INTO ${workUnitsTable} (job_id, unit_id, state, claimed_until, created_at, updated_at)
      SELECT 'job', 'unit-' || n, (ARRAY['queued', 'running', 'completed', 'failed', 'skipped'])[1 + n % 5],
        CASE WHEN n % 5 = 1 THEN now() + (n - 5) * interval '1 hour' END, now(), now()
      FROM generate_series(1, ${parts}) AS n`);
  }
}

/** What the TypeScript worker reads for the same routes. */
function incumbent(control: PgTransactionalPool, work: PgTransactionalPool) {
  const plane = createPostgresPlatformControlPlane(control);
  const signals = createPostgresWorkSignalStore(control);
  const stores = workflows.map(([workflowName, stem]) => ({
    workflowName,
    store: createPostgresDurableJobWorkUnitStore(work, tablesOf(stem), { workflowName }),
  }));
  return {
    beat: (workerId: string) => plane.heartbeatWorker({ workerId, workerKind: said.workerKind, metadata: heartbeat }),
    snapshots: () => plane.listProjectionStatusSnapshots(),
    status: async () => ({
      status: "ok",
      ...said,
      durableWorkflows: await Promise.all(
        stores.map(async ({ workflowName, store }) => ({ workflowName, summary: await store.summarize() })),
      ),
      projectionWakeIntents: await signals.summarizeProjectionWakeIntents(),
      projectionWakeIntentBreakdown: await signals.summarizeProjectionWakeIntentBreakdown(),
      workers: await plane.listWorkerHeartbeats(),
      runners: await plane.listRunnerStatuses(),
      leases: await plane.listLeases(),
    }),
  };
}

/** As it arrives at whoever asks. */
const sent = (value: unknown) => JSON.parse(JSON.stringify(value)) as Record<string, unknown>;

/** Without the native worker's own row, which it goes on renewing. */
const others = (status: Record<string, unknown>) => ({
  ...status,
  workers: (status.workers as { worker_id: string }[]).filter((worker) => worker.worker_id !== "native"),
});

/** Without the moment of the question, and ages rounded to what the two questions are apart. */
function atOneMoment(evidence: Record<string, unknown>) {
  const { checkedAt, ...rest } = evidence;
  expect(Math.abs(Date.now() - Date.parse(String(checkedAt)))).toBeLessThan(60_000);
  return JSON.parse(
    JSON.stringify(rest, (key, value: unknown) =>
      key.endsWith("AgeMs") && typeof value === "number" ? Math.round(value / 120_000) : value,
    ),
  ) as unknown;
}

/** The file the managed client trusts under RUNNER_TEMP in CI mode. */
const fixtureCaPath = (dir: string) => join(dir, "digitalocean-managed-postgres-ca.pem");

async function withFront(
  config: NonNullable<ReturnType<typeof configuration>>,
  passwords: readonly string[],
  work: (front: {
    ask: (path: string) => Promise<Response>;
    /** Gives it one step and waits until it has said so. */
    step: (step: "reached" | "stop" | "drained") => Promise<void>;
    said: () => Promise<Record<string, unknown>>;
    ended: Promise<unknown>;
  }) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "worker-front-"));
  try {
    const cert = await createCertificates(dir);
    await copyFile(cert.caA, fixtureCaPath(dir));
    const proxy = await startTlsProxy(cert.serverA, { host: "127.0.0.1", port: Number(config.url.port) });
    const [control, units] = roles.map((role, i) => {
      const at = new URL(config.url);
      at.username = role;
      at.password = passwords[i]!;
      at.hostname = "localhost";
      at.port = String(proxy.port);
      at.search = new URLSearchParams({
        sslmode: "verify-full",
        uselibpqcompat: "true",
        sslrootcert: fixtureCaPath(dir),
      }).toString();
      return at.href;
    });
    const front = spawn(config.binary, [], {
      env: { GITHUB_ACTIONS: "true", RUNNER_TEMP: dir, SystemRoot: process.env.SystemRoot },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 60_000,
      windowsHide: true,
    });
    try {
      const ended = once(front, "close");
      const lines = createInterface({ input: front.stdout })[Symbol.asyncIterator]();
      const next = async () => {
        const line = await lines.next();
        if (line.done) throw new Error("the front ended without a word");
        return JSON.parse(line.value) as Record<string, unknown>;
      };
      const tell = (line: string) => void front.stdin.write(line + "\n");
      front.stdin.on("error", () => front.kill());
      tell(
        JSON.stringify({
          control,
          work: units,
          workerId: "native",
          workerKind: said.workerKind,
          status: said,
          heartbeat,
        }),
      );
      const { port } = await next();
      await work({
        ask: (path) => fetch(`http://127.0.0.1:${String(port)}${path}`),
        step: async (step) => {
          tell(step);
          expect(await next()).toEqual({ did: step });
        },
        said: next,
        ended,
      });
    } finally {
      front.kill("SIGKILL");
      await proxy.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const config = configuration();
it.skipIf(!config)(
  "shows what the TypeScript worker shows of the same databases, and stops as it does",
  async () => {
    if (!config) throw new Error("missing worker front fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const { control, work, passwords } = await setup(pools.admin, config.marker, config.major);
      await fill(control, work);
      const typescript = incumbent(control, work);
      const rowOf = async (worker: string) => {
        const { rows } = await control.query<{ kind: string; metadata: unknown; started: string; renewed: string }>(
          `SELECT worker_kind AS kind, metadata, started_at::text AS started, heartbeat_at::text AS renewed
             FROM platform_worker_heartbeats WHERE worker_id = $1`,
          [worker],
        );
        return rows[0]!;
      };

      await withFront(config, passwords, async ({ ask, step, said: next, ended }) => {
        // Its heartbeat is there before it answers, and is the row the TypeScript worker writes.
        await typescript.beat("typescript");
        const first = await rowOf("native");
        const { kind, metadata } = await rowOf("typescript");
        expect([first.kind, first.metadata]).toEqual([kind, metadata]);

        const starting = await ask("/health/ready");
        expect([starting.status, await starting.json()]).toEqual([
          503,
          {
            status: "degraded",
            checks: [
              {
                name: "native-host.databases",
                status: "degraded",
                message: "The native host's schedule has not started.",
              },
            ],
          },
        ]);
        await step("reached");
        for (const path of ["/health/live", "/health/ready"]) {
          const told = await ask(path);
          expect([path, told.status, await told.json()]).toEqual([path, 200, { status: "ok" }]);
        }

        const told = await ask("/internal/workers/status");
        expect([told.status, told.headers.get("content-type")]).toEqual([200, "application/json"]);
        const native = (await told.json()) as Record<string, unknown>;
        const expected = sent(await typescript.status());
        expect(others(native)).toEqual(others(expected));
        // Those of ten minutes, the hundred newest of the others and nobody of more than a week ago.
        const workers = (expected.workers as { worker_id: string }[]).map((worker) => worker.worker_id);
        expect(workers).toHaveLength(105);
        expect(workers).not.toContain("forgotten");
        expect((expected.durableWorkflows as unknown[]).length).toBe(6);

        const evidence = await ask("/internal/workers/hot-lag-evidence");
        expect(evidence.status).toBe(200);
        expect(atOneMoment((await evidence.json()) as Record<string, unknown>)).toEqual(
          atOneMoment(
            sent(
              attributeProjectionHotLag({
                workerStatus: sent(await typescript.status()),
                projectionStatus: sent(await typescript.snapshots()),
              }),
            ),
          ),
        );

        // The heartbeat goes on, and the worker is still the one that started.
        let later = await rowOf("native");
        for (let i = 0; i < 50 && later.renewed === first.renewed; i++) {
          await delay(100);
          later = await rowOf("native");
        }
        expect(later.renewed).not.toBe(first.renewed);
        expect(later.started).toBe(first.started);

        // While its work ends it is alive and not ready, and no heartbeat follows.
        await step("stop");
        expect(await next()).toEqual({ drains: 0 });
        const draining = await ask("/health/ready");
        expect([draining.status, await draining.json()]).toEqual([
          503,
          {
            status: "degraded",
            checks: [{ name: "process.draining", status: "degraded", message: "Process is draining for shutdown." }],
          },
        ]);
        expect((await ask("/health/live")).status).toBe(200);
        await delay(200);
        const last = await rowOf("native");
        await delay(1_500);
        expect(await rowOf("native")).toEqual(last);

        await step("drained");
        expect(await next()).toEqual({ stopped: 0 });
        expect(await ended).toEqual([0, null]);
        await expect(ask("/health/live")).rejects.toThrow();
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  90_000,
);

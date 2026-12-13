import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  composeModuleSchemaSql,
  createSubscriptionRunner,
  resetProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestDatabaseUrls,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  assertDisposableWorkerParityDatabase,
  disposableWorkerParityToken,
  disposableWorkerParityUrl,
} from "@chase-sets/event-core-postgres/worker-parity-db.test-support";
import { module as identityModule } from "@chase-sets/identity";
import { describe, expect, it } from "vitest";

const context = "identity";
const projection = "identity-founders-cohort-projection";
const checkpoint = "identity-founders-cohort-projection:identity:v1";
const event = "identity.founders-cohort.founder-number-claimed";
const stream = "identity.founders-cohort-global";

type Generation = Readonly<{
  projection_revision: number;
  active_generation: string;
  rebuilding_generation: string | null;
  state: string;
}>;

// Observe the actual waiting backend while the holder still owns the lock.
async function expectBlocked(observer: PgPoolClient, blocker: number, waiter: number) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { rows } = await observer.query<{ blocked: boolean }>(
      "SELECT $1::integer = ANY(pg_blocking_pids($2::integer)) AS blocked",
      [blocker, waiter],
    );
    if (rows[0]?.blocked === true) return;
    await delay(50);
  }
  throw new Error("The expected Founder generation lock wait was not observed.");
}

type Outcome<T> = { value: T } | { error: unknown };
type Reset = Awaited<ReturnType<typeof resetProjectionGroup>>;

function pending<T>(work: Promise<T>): Promise<Outcome<T>> {
  return work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

function unwrap<T>(result: Outcome<T>): T {
  if ("error" in result) throw result.error;
  return result.value;
}

function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}

function founderGroup(incumbent: PgPoolClient) {
  const declaration = identityModule.projectionGroups?.find((group) => group.projectionName === projection);
  if (!declaration) throw new Error("Missing the incumbent Founder projection declaration.");
  // This fixture has exactly two known backends. The outer test owns release.
  const pinned: PgTransactionalPool = {
    query: incumbent.query.bind(incumbent),
    connect: async () => ({
      query: incumbent.query.bind(incumbent),
      release: () => {},
    }),
  };
  const subscription = createSubscriptionRunner(context, pinned, pinned, {
    subscriptionName: `${context}.${projection}`,
    sourceContextName: context,
    projectionName: projection,
    subscriptionVersion: 1,
    order: 0,
    handlers: {
      [event]: async () => {
        throw new Error("This fixture resets the real subscription; it must never replay a handler.");
      },
    },
    streamPrefixes: ["identity."],
  });
  const [group] = resolveModuleProjectionGroups(
    [
      {
        contextName: context,
        module: { ...identityModule, buildProjectionGroups: () => [declaration] },
        pool: pinned,
        services: undefined,
        projectionHandlerSets: [],
      },
    ],
    [subscription],
  );
  if (!group || subscription.checkpointKey !== checkpoint || group.resetStrategy !== "truncate-owned-tables") {
    throw new Error("The fixture did not resolve the incumbent Founder reset and checkpoint.");
  }
  return group;
}

// Enable only in an admitted local run with a fresh, marked disposable DB.
describe.skipIf(process.env.FOUNDER_GENERATION_PG_PARITY !== "1")("Founder generation lock in PostgreSQL", () => {
  it("serializes both directions against the incumbent reset", async () => {
    const token = disposableWorkerParityToken(process.env.WORKER_RUST_PARITY_DB_TOKEN);
    const lockSql = await readFile(new URL("../native/src/lock_founder_generation.sql", import.meta.url), "utf8");
    const adminUrl = disposableWorkerParityUrl(process.env.TEST_DATABASE_URL);
    // Bind to the externally marked disposable server before creating anything on it,
    // then run in a fresh per-context Identity database on that server.
    const admin = createPgPool(adminUrl, { max: 1, connectionTimeoutMillis: 3_000, statementTimeoutMillis: 7_000 });
    try {
      const marked = await admin.connect();
      try {
        await assertDisposableWorkerParityDatabase(marked, token);
      } finally {
        marked.release();
      }
    } finally {
      await (admin as typeof admin & { end: () => Promise<void> }).end();
    }
    const databaseUrls = createMultiContextTestDatabaseUrls(adminUrl, [context], "founder-generation");
    await ensureMultiContextTestDatabases(adminUrl, databaseUrls);
    const pool = createPgPool(databaseUrls[context], {
      max: 2,
      connectionTimeoutMillis: 3_000,
      statementTimeoutMillis: 7_000,
    });
    try {
      const replay = await pool.connect();
      try {
        const incumbent = await pool.connect();
        try {
          await replay.query(composeModuleSchemaSql(identityModule));
          const pid = async (client: PgPoolClient) =>
            (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
          const replayPid = await pid(replay);
          const incumbentPid = await pid(incumbent);
          if (!replayPid || !incumbentPid || replayPid === incumbentPid) {
            throw new Error("Expected two distinct disposable PostgreSQL backends.");
          }
          const group = founderGroup(incumbent);
          const initial = await resetProjectionGroup(group);
          if (!initial) throw new Error("Expected initial Founder reset generation.");
          await group.markRevisionSynced(initial);
          const lock = () => replay.query<Generation>(lockSql, [context, projection]);
          const active = (generation: string): Generation => ({
            projection_revision: group.projectionRevision,
            active_generation: generation,
            rebuilding_generation: null,
            state: "active",
          });
          const beforeReset = active(initial.generation);

          // A Rust write transaction already holding the rows must make reset wait.
          await replay.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          let firstReset: Promise<Outcome<Reset>> | undefined;
          let released = false;
          try {
            expect((await lock()).rows).toEqual([beforeReset]);
            firstReset = pending(resetProjectionGroup(group));
            await expectBlocked(replay, replayPid, incumbentPid);
            await replay.query(
              `INSERT INTO event_subscription_applications (
                 projection_key, event_id, stream_id, stream_version, global_position, event_type,
                 status, lease_owner_id, lease_fencing_token, started_at, updated_at
               ) VALUES ($1, 'evt_generation_fixture', $2, 1, 1, $3, 'applied', 'fixture', 17, now(), now())`,
              [checkpoint, stream, event],
            );
            await replay.query(
              `INSERT INTO event_subscription_checkpoints (
                 checkpoint_key, projection_name, source_context_name, subscription_version,
                 last_global_position, lease_owner_id, lease_fencing_token, updated_at
               ) VALUES ($1, $2, $3, 1, 1, 'fixture', 17, now())`,
              [checkpoint, projection, context],
            );
            await replay.query("COMMIT");
            released = true;
          } finally {
            if (!released) {
              try {
                await replay.query("ROLLBACK");
              } finally {
                await firstReset;
              }
            }
          }
          if (firstReset === undefined) throw new Error("The incumbent reset was not submitted.");
          const successor = unwrap(await firstReset);
          if (!successor) throw new Error("Expected the incumbent reset generation.");
          expect(BigInt(successor.generation)).toBeGreaterThan(BigInt(initial.generation));
          await group.markRevisionSynced(successor);
          await expect(
            replay.query("SELECT 1 FROM event_subscription_applications WHERE projection_key = $1", [checkpoint]),
          ).resolves.toMatchObject({ rows: [] });
          await expect(
            replay.query("SELECT 1 FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [checkpoint]),
          ).resolves.toMatchObject({ rows: [] });

          // If reset owns the row first, the same compiled SQL waits. It must
          // return rebuilding, not the previously admitted active snapshot.
          const entered = barrier();
          const resume = barrier();
          const admitted = active(successor.generation);
          expect((await lock()).rows).toEqual([admitted]);
          await replay.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          const secondReset = pending(
            resetProjectionGroup({
              ...group,
              reset: async (...parameters) => {
                entered.release();
                await resume.ready;
                await group.reset(...parameters);
              },
            }),
          );
          try {
            await Promise.race([
              entered.ready,
              secondReset.then((result) => {
                unwrap(result);
                throw new Error("The incumbent reset finished without reaching its generation barrier.");
              }),
            ]);
            const waiting = pending(lock());
            try {
              await expectBlocked(incumbent, incumbentPid, replayPid);
            } finally {
              resume.release();
              await waiting;
            }
            const next = unwrap(await secondReset);
            if (!next) throw new Error("Expected the second incumbent reset generation.");
            expect(unwrap(await waiting).rows).toEqual([
              { ...admitted, state: "rebuilding", rebuilding_generation: next.generation },
            ]);
          } finally {
            resume.release();
            try {
              await replay.query("ROLLBACK");
            } finally {
              await secondReset;
            }
          }
        } finally {
          incumbent.release();
        }
      } finally {
        replay.release();
      }
    } finally {
      await (pool as typeof pool & { end: () => Promise<void> }).end();
    }
  }, 45_000);
});

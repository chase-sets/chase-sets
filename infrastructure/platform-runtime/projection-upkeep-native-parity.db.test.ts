import {
  cleanupRuntimeProjectionGenerations,
  compactRuntimeSubscriptionLedgers,
  eventSubscriptionSchemaSql,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import { createPostgresPlatformControlPlane, platformControlPlaneSchemaSql } from "./control-plane";
import { createSchemaRoles, parityFixture, schemaPool, withNativeProgram } from "./__tests__/native-program-parity";

/** Each role has the schema of its name. */
const roles = ["upkeep_incumbent", "upkeep_native"] as const;
const asked = ["long", "edge", "young", "new"];

/** `long` needs several batches, and not one event of `edge` but the first is old enough. */
const seed = `INSERT INTO event_subscription_checkpoints
    (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at)
  SELECT key, key, 'catalog', 1, position, now()
  FROM (VALUES ('long', 35000), ('edge', 10001), ('young', 10000), ('unasked', 35000)) AS at (key, position);
  INSERT INTO event_subscription_applications
    (projection_key, event_id, stream_id, stream_version, global_position, event_type, status, started_at, updated_at)
  SELECT key, 'evt_' || position, 'catalog.item-1', position + 1, position, 'catalog.item.created',
    CASE position % 5000 WHEN 7 THEN 'poison' WHEN 8 THEN 'transient' WHEN 9 THEN 'started' ELSE 'applied' END,
    now(), now()
  FROM (VALUES ('long', 35000), ('edge', 40), ('young', 40), ('new', 40), ('unasked', 40)) AS of (key, last)
  CROSS JOIN LATERAL generate_series(0, last) AS position;
  INSERT INTO event_projection_group_generations
    (target_context_name, projection_name, active_generation, previous_generation, previous_generation_retain_until, state, updated_at)
  SELECT 'catalog', name, 3, previous, now() + until, state, now() - interval '1 day'
  FROM (VALUES ('over', 2, interval '-1 s', 'active'), ('rebuilt', 2, interval '-1 s', 'rebuilding'),
    ('kept', 2, interval '1 day', 'active'), ('only', NULL, NULL, 'active')) AS of (name, previous, until, state)`;

async function left(db: PgTransactionalPool) {
  const ledger = await db.query(
    `SELECT projection_key, status, count(*)::int AS count, min(global_position)::int AS first, max(global_position)::int AS last
     FROM event_subscription_applications GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  const generations = await db.query(
    `SELECT projection_name, previous_generation, previous_generation_retain_until IS NULL AS over,
       updated_at > now() - interval '1 hour' AS written
     FROM event_projection_group_generations ORDER BY 1`,
  );
  return { ledger: ledger.rows, generations: generations.rows };
}

/** The wake relay's lease and its cursors: one behind, one ahead and one where it is kept. */
const relay = `INSERT INTO platform_control_leases
    (lease_name, owner_id, fencing_token, expires_at, acquired_at, renewed_at, metadata)
  SELECT name, 'worker-a', 4, now() + until, now(), now(), '{}'
  FROM (VALUES ('held', interval '1 hour'), ('over', interval '-1 s')) AS of (name, until);
  INSERT INTO platform_projection_wake_relay_cursors
    (source_context_name, last_fanout_position, last_required_cursor, owner_id, fencing_token, metadata, updated_at)
  SELECT source, position, source || ':' || position, 'worker-z', 3, '{"reason":"notification","streamCategory":"item"}',
    now() - interval '1 day'
  FROM (VALUES ('behind', 10), ('ahead', 50), ('there', 30)) AS at (source, position)`;
const moves = [
  ...["behind", "ahead", "there", "new"].map((source) => ({ source, lease: "held", owner: "worker-a", token: 4 })),
  { source: "lost", lease: "held", owner: "worker-a", token: 3 },
  { source: "lost", lease: "held", owner: "worker-b", token: 4 },
  { source: "lost", lease: "over", owner: "worker-a", token: 4 },
].map((move) => ({ ...move, position: 30 }));

async function cursors(db: PgTransactionalPool) {
  const { rows } = await db.query(
    `SELECT to_jsonb(cursor) - 'updated_at' AS cursor, updated_at > now() - interval '1 hour' AS written
     FROM platform_projection_wake_relay_cursors AS cursor ORDER BY source_context_name`,
  );
  return rows;
}

const config = parityFixture("PROJECTION_UPKEEP", "projection_upkeep_parity");
it.skipIf(!config)(
  "looks after the projections' tables as the TypeScript worker does",
  async () => {
    if (!config) throw new Error("missing projection upkeep fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    try {
      const passwords = await createSchemaRoles(pools.admin, config, roles);
      const [incumbent, native] = roles.map((role) => schemaPool(pools.admin, role)) as [
        PgTransactionalPool,
        PgTransactionalPool,
      ];
      for (const [i, db] of [incumbent, native].entries()) {
        await db.query(eventSubscriptionSchemaSql);
        await db.query(seed);
        await db.query(platformControlPlaneSchemaSql);
        await db.query(relay);
        await db.query(`GRANT SELECT, UPDATE, DELETE ON event_subscription_applications TO ${roles[i]};
        GRANT SELECT ON event_subscription_checkpoints TO ${roles[i]};
        GRANT SELECT, UPDATE ON event_projection_group_generations TO ${roles[i]};
        GRANT SELECT, INSERT, UPDATE, DELETE ON platform_control_leases TO ${roles[i]};
        GRANT SELECT, INSERT, UPDATE ON platform_control_lease_fencing_tokens TO ${roles[i]};
        GRANT SELECT, INSERT, UPDATE ON platform_projection_wake_relay_cursors TO ${roles[i]}`);
      }
      const mountedContexts = [{ contextName: "catalog", pool: incumbent }] as never;
      await compactRuntimeSubscriptionLedgers({
        mountedContexts,
        subscriptionRunners: asked.map((checkpointKey) => ({ checkpointKey, targetContextName: "catalog" })) as never,
      });
      expect(
        await cleanupRuntimeProjectionGenerations({
          mountedContexts,
          projectionGroups: [{ targetContextName: "catalog" }],
        }),
      ).toBe(2);

      const plane = createPostgresPlatformControlPlane(incumbent);
      const moved = await Promise.all(
        moves.map(({ source, lease, owner, token, position }) =>
          plane.advanceProjectionWakeRelayCursor({
            sourceContextName: source,
            lastFanOutPosition: BigInt(position),
            lastRequiredCursor: `${source}:${position}`,
            lease: {
              leaseName: lease,
              ownerId: owner,
              fencingToken: String(token),
              expiresAt: new Date().toISOString(),
            },
            metadata: { reason: "native-schedule" },
          }),
        ),
      );

      await withNativeProgram(config, roles, passwords, async ({ tell, next }, urls) => {
        const at = { role: "upkeep_native", url: urls[1] };
        for (const question of [{ ...at, checkpoints: asked }, at]) {
          tell(JSON.stringify(question));
          expect(await next()).toEqual({ answer: true });
        }
        for (const [i, move] of moves.entries()) {
          tell(JSON.stringify({ ...at, ...move }));
          expect(await next()).toEqual({ answer: moved[i] !== null });
        }
        // Where both are on one database, only one of them has a runner's lease.
        const both = createPostgresPlatformControlPlane(native);
        const leaseName = "job:projection-ledger-compaction";
        const request = { leaseName, ownerId: "worker-typescript", ttlMs: 30_000 };
        const held = await both.acquireLease(request);
        if (!held) throw new Error("The lease was not free.");
        tell(JSON.stringify({ ...at, hold: leaseName }));
        expect(await next()).toEqual({ answer: false, held: false });
        await both.releaseLease(held);
        tell(JSON.stringify({ ...at, hold: leaseName }));
        expect(await next()).toEqual({ answer: true });
        expect(await both.acquireLease(request)).toBeNull();
        tell("{}");
        expect(await next()).toEqual({ answer: false, held: true });
        expect(await both.acquireLease(request)).not.toBeNull();
        // It hears of commits in any schema of the database, once for what came before it listened.
        tell(JSON.stringify({ ...at, listen: true }));
        expect(await next()).toEqual({ heard: true });
        await pools.admin.query("SELECT pg_notify('another_channel', '')");
        await pools.admin.query("SELECT pg_notify('platform_event_store_commits', '{}')");
        expect(await next()).toEqual({ heard: true });
        await pools.admin.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND query LIKE 'LISTEN%'",
          [at.role],
        );
        expect(await next()).toEqual({ ended: "connect" });
      });
      expect(moved.map((cursor) => cursor && Number(cursor.lastFanOutPosition))).toEqual([
        30,
        50,
        30,
        30,
        null,
        null,
        null,
      ]);
      expect(await cursors(native)).toEqual(await cursors(incumbent));
      const expected = await left(incumbent);
      expect(await left(native)).toEqual(expected);
      const rows = expected.ledger.filter(({ status }) => status === "applied");
      expect(rows.map(({ projection_key, first }) => [projection_key, first])).toEqual([
        ["edge", 2],
        ["long", 25_001],
        ["new", 0],
        ["unasked", 0],
        ["young", 0],
      ]);
      expect(expected.generations.map(({ over, written }) => [over, written])).toEqual([
        [false, false],
        [true, false],
        [true, true],
        [true, true],
      ]);
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  120_000,
);

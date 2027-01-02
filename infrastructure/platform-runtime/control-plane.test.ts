import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";
import {
  bootstrapPlatformControlPlane,
  createPostgresPlatformControlPlane,
  createLeaseHeldByOtherProbe,
  createProjectionLeaseProbe,
  createProjectionReceiptPublisher,
  platformControlPlaneSchemaMigrationSql,
  platformControlPlaneSchemaMigrations,
  platformControlPlaneSchemaSql,
  readWorkerQuiesceCohort,
  recordWorkerQuiesce,
} from "./control-plane";
import { createRuntimeLifecycleRegistry } from "./runtime-lifecycle";
import { markTransactionPooledPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";

describe("platform control plane", () => {
  it("publishes native runner and snapshot only under the released lease high-water fence", async () => {
    const query = vi.fn(async () => ({ rows: [] }));
    const publish = createProjectionReceiptPublisher({ query });
    const status = { targetContextName: "store", projectionName: "items", blockedStreamCount: 1, poisonEventCount: 2 };
    await expect(
      publish({
        runnerName: "store.items",
        ownerId: "native",
        fencingToken: 9007199254740993n,
        processed: 0,
        status: status as never,
      }),
    ).resolves.toBe(false);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /FROM platform_control_lease_fencing_tokens[\s\S]+fencing_token = \$3::bigint\s+FOR UPDATE[\s\S]+FROM current_fence[\s\S]+FROM recorded/u,
      ),
      [
        "store.items",
        "native",
        "9007199254740993",
        "degraded",
        0,
        expect.stringContaining("2 poison"),
        "store",
        "items",
        JSON.stringify(status),
      ],
    );
  });
  it("reports a projection group lease as held only while it is unexpired by the database clock", async () => {
    const query = vi.fn(async () => ({ rows: [{ "?column?": 1 }] }));
    const held = createProjectionLeaseProbe({ query } as never);
    await expect(held("discovery.discovery-category-projection")).resolves.toBe(true);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /FROM platform_control_leases\s+WHERE lease_name = 'projection-group:' \|\| \$1 AND expires_at > now\(\)/u,
      ),
      ["discovery.discovery-category-projection"],
    );
    query.mockResolvedValueOnce({ rows: [] });
    await expect(held("discovery.discovery-category-projection")).resolves.toBe(false);
  });
  it("reports a lease as held by another owner only while it is unexpired by the database clock", async () => {
    const query = vi.fn(async () => ({ rows: [{ "?column?": 1 }] }));
    const held = createLeaseHeldByOtherProbe({ query } as never);
    await expect(held("projection-host-admission-wait:x", "worker-a")).resolves.toBe(true);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /FROM platform_control_leases\s+WHERE lease_name = \$1 AND owner_id <> \$2 AND expires_at > now\(\)/u,
      ),
      ["projection-host-admission-wait:x", "worker-a"],
    );
    query.mockResolvedValueOnce({ rows: [] });
    await expect(held("projection-host-admission-wait:x", "worker-a")).resolves.toBe(false);
  });
  it("bootstraps additive coordination tables", async () => {
    const statements: string[] = [];

    await bootstrapPlatformControlPlane({
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 0 };
      },
    });

    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_control_leases");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_control_lease_fencing_tokens");
    expect(statements[0]).toContain("FROM platform_control_leases");
    expect(statements[0]).toContain("FROM platform_runner_statuses");
    expect(statements[0]).toContain("FROM platform_projection_status_snapshots");
    expect(statements[0]).toContain("max(seed.fencing_token)");
    expect(statements[0]).toContain("GROUP BY seed.lease_name");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_realtime_stream_leases");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_realtime_stream_counters");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_scheduled_runners");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_projection_wake_intents");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_projection_checkpoint_readiness");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_projection_wake_relay_cursors");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_projection_status_snapshots");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_projection_operations");
    expect(statements[0]).toContain("ADD COLUMN IF NOT EXISTS fencing_token bigint");
    expect(statements[0]).toContain("CREATE INDEX IF NOT EXISTS platform_worker_heartbeats_heartbeat_at_worker_id_idx");
    expect(statements[0]).toContain("ON platform_worker_heartbeats (heartbeat_at, worker_id)");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS platform_worker_quiesces");
    expect(statements[0]).toContain("CREATE TABLE IF NOT EXISTS evidence_window");
    expect(statements[0]).toContain("CREATE UNIQUE INDEX IF NOT EXISTS evidence_window_single_open_idx");

    // Bootstrap must also reap stale in-flight operations (running or
    // cancel_requested with an expired or cleared claim) so #4496-style ghost
    // rows converge on the next deploy without manual SQL.
    const reapStatement = statements.find((statement) => statement.includes("stale_claim_reaped"));
    expect(reapStatement).toBeDefined();
    expect(reapStatement).toContain("state IN ('running', 'cancel_requested')");
    expect(reapStatement).toContain("claimed_until IS NULL");
    expect(reapStatement).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("records the journal-principal write refusal as a ledgered migration, never boot SQL", async () => {
    const statements: string[] = [];
    await bootstrapPlatformControlPlane({
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 0 };
      },
    });

    expect(platformControlPlaneSchemaSql).not.toContain("evidence_window_refuse_journal_principal_write");
    expect(platformControlPlaneSchemaMigrations.map(({ migrationId }) => migrationId)).toEqual([
      "20261020_evidence_window_journal_principal_write_refusal",
      "20270102_drop_projection_checkpoint_waiters",
    ]);
    const [migration] = platformControlPlaneSchemaMigrations;
    expect(statements[1]).toBe(platformControlPlaneSchemaMigrationSql(migration!));
    expect(statements[1]).toContain("pg_advisory_xact_lock(hashtextextended('platform-control-schema-migrations', 0))");
    expect(statements[1]).toContain(
      "IF NOT EXISTS (SELECT 1 FROM bounded_context_schema_migrations WHERE migration_id = '20261020_evidence_window_journal_principal_write_refusal')",
    );
    expect(statements[1]).toContain(
      "INSERT INTO bounded_context_schema_migrations (migration_id, description, applied_at)",
    );
    expect(statements[1]).toContain("current_user ~ '^evidence_window_journal_[1-9][0-9]{0,19}_[1-9][0-9]{0,5}$'");
    expect(statements[1]).toContain("BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON evidence_window");
    expect(statements[1]).toContain(
      "FOR EACH STATEMENT EXECUTE FUNCTION evidence_window_refuse_journal_principal_write()",
    );
    expect(statements[1]).toContain("USING ERRCODE = '42501'");
  });

  it("drops the checkpoint waiters table once, behind a short lock wait, and no longer creates it at boot", async () => {
    const statements: string[] = [];
    await bootstrapPlatformControlPlane({
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [], rowCount: 0 };
      },
    });

    expect(platformControlPlaneSchemaSql).not.toContain("platform_projection_checkpoint_waiters");
    const drop = statements[2]!;
    expect(drop).toBe(platformControlPlaneSchemaMigrationSql(platformControlPlaneSchemaMigrations[1]!));
    expect(drop).toContain(
      "IF NOT EXISTS (SELECT 1 FROM bounded_context_schema_migrations WHERE migration_id = '20270102_drop_projection_checkpoint_waiters')",
    );
    // The wait is set before the statement that needs the lock, and a table that is already gone is no error.
    expect(drop.indexOf("EXECUTE $statement$SET LOCAL lock_timeout = '5s'$statement$;")).toBeGreaterThan(-1);
    expect(drop.indexOf("SET LOCAL lock_timeout")).toBeLessThan(drop.indexOf("DROP TABLE"));
    expect(drop).toContain(
      "EXECUTE $statement$DROP TABLE IF EXISTS platform_projection_checkpoint_waiters$statement$;",
    );
  });

  it("refuses a migration id or statement it cannot quote", () => {
    expect(() =>
      platformControlPlaneSchemaMigrationSql({ migrationId: "bad id", description: "x", statements: [] }),
    ).toThrow("is invalid");
    expect(() =>
      platformControlPlaneSchemaMigrationSql({
        migrationId: "20261020_x",
        description: "x",
        statements: ["SELECT $statement$"],
      }),
    ).toThrow("unquotable");
  });

  it("defines the evidence-window registration as one constrained table with database-enforced single-open admission", () => {
    const tableStart = platformControlPlaneSchemaSql.indexOf("CREATE TABLE IF NOT EXISTS evidence_window");
    const tableEnd = platformControlPlaneSchemaSql.indexOf("CREATE TABLE IF NOT EXISTS evidence_window_provider_write");
    const evidenceWindowSql = platformControlPlaneSchemaSql.slice(tableStart, tableEnd);

    expect(tableStart).toBeGreaterThanOrEqual(0);
    expect(tableEnd).toBeGreaterThan(tableStart);
    expect(evidenceWindowSql).toContain("window_id text PRIMARY KEY CHECK (window_id ~ '^[0-9a-f]{32}$')");
    expect(evidenceWindowSql).toContain("state text NOT NULL CHECK (state IN ('open', 'closed'))");
    expect(evidenceWindowSql).toContain(
      "retention_seconds integer NOT NULL CHECK (retention_seconds BETWEEN 3600 AND 82800)",
    );
    expect(evidenceWindowSql).toContain("observed_mode text NOT NULL CHECK (observed_mode = 'test')");
    expect(evidenceWindowSql).toContain("expires_at = opened_at + (retention_seconds * interval '1 second')");
    expect(evidenceWindowSql).toContain("ON evidence_window ((true))");
    expect(evidenceWindowSql).toContain("WHERE state = 'open'");
    for (const forbidden of [
      "json",
      "phase",
      "outcome",
      "order_id",
      "source_identity",
      "release_obligation",
      "provider_reference",
      "credential",
      "request_body",
      "exception",
      "owner_id",
      "host_id",
      "heartbeat",
      "renewal",
      "lease",
    ]) {
      expect(evidenceWindowSql).not.toContain(forbidden);
    }
  });

  it("adds projection-operation compatibility columns before any index that references them", () => {
    // Regression guard for issue #4599's staging bootstrap failure: on an upgraded
    // database `CREATE TABLE IF NOT EXISTS platform_projection_operations` is a
    // no-op, so the claimable index over next_eligible_at can only build after the
    // ADD COLUMN backfills that column onto the pre-existing table. Postgres raised
    // 42703 ("column next_eligible_at does not exist") when the index preceded the
    // ALTER. The bootstrap SQL runs as one implicit transaction, so these must stay
    // plain (non-CONCURRENT) index builds ordered after the compatibility ALTERs.
    const sql = platformControlPlaneSchemaSql;
    const addAttemptCount = sql.indexOf("ADD COLUMN IF NOT EXISTS attempt_count");
    const addNextEligibleAt = sql.indexOf("ADD COLUMN IF NOT EXISTS next_eligible_at");
    const claimableIndex = sql.indexOf("platform_projection_operations_claimable_idx");

    expect(addAttemptCount).toBeGreaterThan(-1);
    expect(addNextEligibleAt).toBeGreaterThan(-1);
    expect(claimableIndex).toBeGreaterThan(-1);
    expect(addAttemptCount).toBeLessThan(claimableIndex);
    expect(addNextEligibleAt).toBeLessThan(claimableIndex);
    expect(sql).not.toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS platform_projection_operations_claimable_idx");
  });

  it("uses fenced lease ownership for acquire, renew, and release", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("RETURNING lease_name")) {
          return {
            rows: [
              {
                lease_name: "projector:one",
                owner_id: "worker-a",
                fencing_token: "7",
                expires_at: "2026-05-03T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 1 };
      },
    });

    const lease = await controlPlane.acquireLease({
      leaseName: "projector:one",
      ownerId: "worker-a",
      ttlMs: 30_000,
    });

    expect(lease).toMatchObject({
      leaseName: "projector:one",
      ownerId: "worker-a",
      fencingToken: "7",
    });
    await expect(controlPlane.renewLease(lease!, 30_000)).resolves.toBe(true);
    await controlPlane.releaseLease(lease!);
    expect(calls[0].sql).toContain("WITH claimable AS");
    expect(calls[0].sql).toContain("INSERT INTO platform_control_lease_fencing_tokens");
    expect(calls[0].sql).toContain("fencing_token = platform_control_lease_fencing_tokens.fencing_token + 1");
    expect(calls[0].sql).toContain("FROM next_token");
    expect(calls[1].sql).toContain("AND fencing_token = $3::bigint");
    expect(calls[2].sql).toContain("AND fencing_token = $3::bigint");
  });

  it("records and lists projection status snapshots", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("FROM platform_projection_status_snapshots")) {
          return {
            rows: [
              {
                projection_key: "inventory.inventory-catalog-item-projection",
                target_context_name: "inventory",
                projection_name: "inventory-catalog-item-projection",
                runner_name: "inventory.inventory-catalog-item-projection",
                owner_id: "worker-a",
                status: {
                  targetContextName: "inventory",
                  projectionName: "inventory-catalog-item-projection",
                },
                updated_at: "2026-05-25T00:00:00.000Z",
              },
            ],
            rowCount: 1,
          };
        }

        return { rows: [], rowCount: 1 };
      },
    });

    await controlPlane.recordProjectionStatusSnapshot({
      projectionKey: "inventory.inventory-catalog-item-projection",
      targetContextName: "inventory",
      projectionName: "inventory-catalog-item-projection",
      runnerName: "inventory.inventory-catalog-item-projection",
      ownerId: "worker-a",
      fencingToken: "8",
      status: {
        targetContextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
      },
    });

    await expect(controlPlane.listProjectionStatusSnapshots()).resolves.toHaveLength(1);
    expect(calls[0].sql).toContain("INSERT INTO platform_projection_status_snapshots");
    expect(calls[0].sql).toContain("EXCLUDED.fencing_token >= platform_projection_status_snapshots.fencing_token");
    expect(calls[0].params?.[5]).toBe("8");
    expect(calls[0].params?.[6]).toBe(
      JSON.stringify({
        targetContextName: "inventory",
        projectionName: "inventory-catalog-item-projection",
      }),
    );
  });

  it("records runner status with monotonic fencing", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    });

    await controlPlane.recordRunnerStatus({
      runnerName: "inventory.inventory-catalog-item-projection",
      runnerKind: "projection-group",
      state: "running",
      ownerId: "worker-a",
      fencingToken: "9",
    });

    expect(calls[0].sql).toContain("EXCLUDED.fencing_token >= platform_runner_statuses.fencing_token");
  });

  it("reads bounded worker rows and totals from one database snapshot", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const snapshotAt = "2026-07-16T12:00:00.000Z";
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return {
          rows: [
            {
              snapshot_at: snapshotAt,
              workers: [
                {
                  worker_id: "boundary-worker",
                  worker_kind: "platform-worker",
                  metadata: {},
                  started_at: "2026-07-16T11:00:00.000Z",
                  heartbeat_at: "2026-07-16T11:50:00.000Z",
                },
              ],
              active_or_stale_count: "1",
              expired_total_count: "20000",
              expired_within_diagnostic_window_count: "20000",
              expired_returned_count: "100",
            },
          ],
          rowCount: 1,
        };
      },
    });

    await expect(controlPlane.readWorkerHeartbeatHistory()).resolves.toEqual({
      snapshotAt,
      workers: [
        {
          worker_id: "boundary-worker",
          worker_kind: "platform-worker",
          metadata: {},
          started_at: "2026-07-16T11:00:00.000Z",
          heartbeat_at: "2026-07-16T11:50:00.000Z",
        },
      ],
      summary: {
        activeOrStaleCount: 1,
        expiredTotalCount: 20_000,
        expiredWithinDiagnosticWindowCount: 20_000,
        expiredReturnedCount: 100,
        expiredTruncated: true,
        expiredDiagnosticLimit: 100,
        diagnosticWindowMs: 7 * 24 * 60 * 60_000,
      },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("SELECT statement_timestamp() AS snapshot_at");
    expect(calls[0].sql).toContain("jsonb_agg");
    expect(calls[0].sql).toContain("AS expired_total_count");
    expect(calls[0].params).toEqual([10 * 60_000, 7 * 24 * 60 * 60_000, 100]);
  });

  it("records the latest worker quiesce and reads the workers that decide with every unexpired lease owner", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    let lease_owner_ids: unknown = '["wrk_new","wrk_old"]';
    const db = {
      query: async (sql: string, params: readonly unknown[] = []) => {
        queries.push({ sql, params });
        return {
          rows: [
            {
              snapshot_at: new Date("2026-10-14T12:00:00.000Z"),
              quiesced_at: new Date("2026-10-14T11:00:00.000Z"),
              workers: [{ worker_id: "wrk_new", started_at: "2026-10-14T11:05:00+00:00" }],
              lease_owner_ids,
            },
          ],
          rowCount: 1,
        };
      },
    };

    await recordWorkerQuiesce(db, "platform-worker");
    expect(queries[0]?.sql).toContain("INSERT INTO platform_worker_quiesces (worker_kind, quiesced_at)");
    expect(queries[0]?.sql).toContain("DO UPDATE SET quiesced_at = EXCLUDED.quiesced_at");
    expect(queries[0]?.params).toEqual(["platform-worker"]);

    await expect(readWorkerQuiesceCohort(db, "platform-worker", ["one.event", "other.event"])).resolves.toEqual({
      snapshotAt: "2026-10-14T12:00:00.000Z",
      quiescedAt: "2026-10-14T11:00:00.000Z",
      workers: [{ worker_id: "wrk_new", started_at: "2026-10-14T11:05:00+00:00" }],
      leaseOwnerIds: ["wrk_new", "wrk_old"],
    });
    const cohortSql = queries[1]?.sql ?? "";
    expect(queries[1]?.params).toEqual(["platform-worker", '["one.event","other.event"]']);
    expect(cohortSql).toContain("FROM platform_worker_quiesces WHERE worker_kind = $1");
    expect(cohortSql).toContain("WHERE heartbeat.worker_kind = $1");
    expect(cohortSql).toContain("WHERE lease.expires_at > now()");
    // Neither heartbeat age nor the bounded diagnostic history limits the workers it returns.
    expect(cohortSql).not.toMatch(/heartbeat_at\s*[<>]|LIMIT/);

    lease_owner_ids = { unexpected: true };
    await expect(readWorkerQuiesceCohort(db, "platform-worker", ["one.event", "other.event"])).rejects.toThrow(
      "unreadable lease owners",
    );
  });

  it("persists projection wake relay cursors with active lease fencing", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const cursorRow = {
      source_context_name: "checkout",
      last_fanout_position: "102",
      last_required_cursor: "checkout:102",
      owner_id: "worker-a",
      fencing_token: "7",
      metadata: { reason: "catch-up" },
      updated_at: "2026-06-10T12:00:00.000Z",
    };
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        if (sql.includes("FROM platform_projection_wake_relay_cursors") && !sql.includes("active_lease")) {
          return { rows: [cursorRow], rowCount: 1 };
        }
        if (sql.includes("WITH active_lease")) {
          return { rows: [cursorRow], rowCount: 1 };
        }

        return { rows: [], rowCount: 0 };
      },
    });

    await expect(controlPlane.getProjectionWakeRelayCursor("checkout")).resolves.toMatchObject({
      sourceContextName: "checkout",
      lastFanOutPosition: 102n,
      lastRequiredCursor: "checkout:102",
      ownerId: "worker-a",
      fencingToken: "7",
    });
    await expect(
      controlPlane.advanceProjectionWakeRelayCursor({
        sourceContextName: "checkout",
        lastFanOutPosition: "102",
        lastRequiredCursor: "checkout:102",
        lease: {
          leaseName: "projection-wake-relay:active",
          ownerId: "worker-a",
          fencingToken: "7",
          expiresAt: "2026-06-10T12:01:00.000Z",
        },
        metadata: { reason: "catch-up" },
      }),
    ).resolves.toMatchObject({
      sourceContextName: "checkout",
      lastFanOutPosition: 102n,
      fencingToken: "7",
    });

    expect(calls[1].sql).toContain("WITH active_lease AS");
    expect(calls[1].sql).toContain("expires_at > now()");
    expect(calls[1].sql).toContain("cursor.last_fanout_position < $2::bigint");
    expect(calls[1].params).toEqual([
      "checkout",
      "102",
      "checkout:102",
      "projection-wake-relay:active",
      "worker-a",
      "7",
      JSON.stringify({ reason: "catch-up" }),
    ]);
  });

  it("lists projection wake relay cursors for operator visibility", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return {
          rows: [
            {
              source_context_name: "catalog",
              last_fanout_position: "88",
              last_required_cursor: "catalog:88",
              owner_id: "worker-a",
              fencing_token: "7",
              metadata: { reason: "notify", projectionInterestIndexVersion: "v3" },
              updated_at: "2026-06-10T12:00:00.000Z",
            },
            {
              source_context_name: "checkout",
              last_fanout_position: "102",
              last_required_cursor: null,
              owner_id: "worker-b",
              fencing_token: "9",
              metadata: {},
              updated_at: "2026-06-10T12:00:30.000Z",
            },
          ],
          rowCount: 2,
        };
      },
    });

    await expect(controlPlane.listProjectionWakeRelayCursors()).resolves.toMatchObject([
      {
        sourceContextName: "catalog",
        lastFanOutPosition: 88n,
        lastRequiredCursor: "catalog:88",
        ownerId: "worker-a",
        fencingToken: "7",
        metadata: { reason: "notify", projectionInterestIndexVersion: "v3" },
      },
      {
        sourceContextName: "checkout",
        lastFanOutPosition: 102n,
        lastRequiredCursor: null,
        ownerId: "worker-b",
        fencingToken: "9",
      },
    ]);

    expect(calls[0].sql).toContain("FROM platform_projection_wake_relay_cursors");
    expect(calls[0].sql).toContain("ORDER BY source_context_name");
  });

  it("enqueues and claims projection operations with fencing", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const operationRow = {
      operation_id: "projection-operation-1",
      operation_kind: "rebuild-projection-group",
      state: "queued",
      context_name: "catalog",
      projection_name: "catalog-item-projection",
      projection_key: null,
      stream_id: null,
      requested_by_user_id: "user_1",
      requested_by_account_id: "account_1",
      claim_owner_id: null,
      claim_fencing_token: null,
      claimed_until: null,
      progress: {},
      result: null,
      error: null,
      requested_at: "2026-05-26T00:00:00.000Z",
      started_at: null,
      updated_at: "2026-05-26T00:00:00.000Z",
      completed_at: null,
    };
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        const query = async (sql: string, params?: readonly unknown[]) => {
          calls.push({ sql, params });
          if (sql.includes("RETURNING event_sequence")) {
            return {
              rows: [{ event_sequence: calls.filter((call) => call.sql.includes("RETURNING event_sequence")).length }],
              rowCount: 1,
            };
          }
          if (sql.includes("WITH exhausted")) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("RETURNING") && sql.includes("platform_projection_operations")) {
            return {
              rows: [
                {
                  ...operationRow,
                  state: sql.includes("WITH claimable") ? "running" : operationRow.state,
                  claim_owner_id: sql.includes("WITH claimable") ? "worker-a" : null,
                  claim_fencing_token: sql.includes("WITH claimable") ? "1" : null,
                  claimed_until: sql.includes("WITH claimable") ? "2026-05-26T00:01:00.000Z" : null,
                },
              ],
              rowCount: 1,
            };
          }

          return { rows: [], rowCount: 1 };
        };
        return { query, release: () => undefined };
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    });

    const enqueued = await controlPlane.enqueueProjectionOperation({
      operationKind: "rebuild-projection-group",
      contextName: "catalog",
      projectionName: "catalog-item-projection",
      requestedByUserId: "user_1",
      requestedByAccountId: "account_1",
    });
    const claimed = await controlPlane.claimProjectionOperation({
      ownerId: "worker-a",
      claimTtlMs: 60_000,
    });

    expect(enqueued).toMatchObject({
      operationKind: "rebuild-projection-group",
      state: "queued",
      contextName: "catalog",
    });
    expect(claimed).toMatchObject({
      state: "running",
      claimOwnerId: "worker-a",
      claimFencingToken: "1",
    });
    const sweepCall = calls.find((call) => call.sql.includes("WITH exhausted"));
    expect(sweepCall?.sql).toContain("attempt_count >= $2::integer");
    expect(sweepCall?.sql).toContain("'attempts_exhausted'");
    const claimCall = calls.find((call) => call.sql.includes("WITH claimable"));
    expect(claimCall?.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(claimCall?.sql).toContain("claim_fencing_token = COALESCE");
    expect(claimCall?.sql).toContain("attempt_count < $4::integer");
    expect(claimCall?.sql).toContain("next_eligible_at <= now()");
    expect(claimCall?.sql).toContain("attempt_count = operation.attempt_count + 1");
    expect(claimCall?.sql).toContain("RETURNING operation.operation_id");
    expect(calls.some((call) => call.sql.includes("RETURNING event_sequence"))).toBe(true);
    const notifyCall = calls.find((call) => call.sql.includes("pg_notify"));
    expect(notifyCall?.params?.[0]).toBe("platform_projection_operation_events");
    expect(JSON.parse(String(notifyCall?.params?.[1]))).toMatchObject({
      schemaVersion: 1,
      payloadVersion: 1,
      kind: "projection-operation.event",
      source: "platform-control-plane",
      payload: {
        operationId: "projection-operation-1",
      },
    });
  });

  it("filters projection operation history by target, state, and actor", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    });

    await controlPlane.listProjectionOperations({
      contextName: "catalog",
      projectionName: "catalog-item-projection",
      state: "failed",
      requestedByUserId: "user_1",
      limit: 25,
    });

    expect(calls[0].sql).toContain("context_name = $1");
    expect(calls[0].sql).toContain("projection_name = $2");
    expect(calls[0].sql).toContain("state = $3");
    expect(calls[0].sql).toContain("requested_by_user_id = $4");
    expect(calls[0].params).toEqual(["catalog", "catalog-item-projection", "failed", "user_1", 25]);
  });

  it("summarizes projection operation backlog and duration metrics", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return {
          rows: [
            {
              queued_count: "2",
              running_count: "1",
              failed_count: "3",
              cancel_requested_count: "1",
              oldest_queued_at: "2026-05-26T01:00:00.000Z",
              oldest_running_at: "2026-05-26T01:01:00.000Z",
              average_duration_ms: "1234.4",
            },
          ],
          rowCount: 1,
        };
      },
    });

    await expect(controlPlane.summarizeProjectionOperations({ contextName: "catalog" })).resolves.toEqual({
      queuedCount: "2",
      runningCount: "1",
      failedCount: "3",
      cancelRequestedCount: "1",
      oldestQueuedAt: "2026-05-26T01:00:00.000Z",
      oldestRunningAt: "2026-05-26T01:01:00.000Z",
      averageDurationMs: "1234",
    });
    expect(calls[0].sql).toContain("COUNT(*) FILTER (WHERE state = 'queued')");
    expect(calls[0].sql).toContain("AVG(EXTRACT(EPOCH");
    expect(calls[0].params).toEqual(["catalog"]);
  });

  it("claims scheduled runners from durable cadence state", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const controlPlane = createPostgresPlatformControlPlane({
      connect: async () => {
        throw new Error("not used");
      },
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: sql.includes("UPDATE platform_scheduled_runners") ? 1 : 0 };
      },
    });

    await expect(
      controlPlane.claimScheduledRunner({
        runnerName: "payments.reconciliation",
        intervalMs: 60_000,
      }),
    ).resolves.toBe(true);
    await controlPlane.recordScheduledRunnerCompleted({ runnerName: "payments.reconciliation" });

    expect(calls[0].sql).toContain("INSERT INTO platform_scheduled_runners");
    expect(calls[0].sql).toContain("ON CONFLICT (runner_name) DO NOTHING");
    expect(calls[0].params).toEqual(["payments.reconciliation", 60_000]);
    expect(calls[1].sql).toContain("next_run_at <= now()");
    expect(calls[1].sql).toContain("next_run_at = now() +");
    expect(calls[1].params).toEqual(["payments.reconciliation", 60_000]);
    expect(calls[2].sql).toContain("last_completed_at = now()");
  });

  it("registers and stops the projection operation LISTEN waiter", async () => {
    const lifecycle = createRuntimeLifecycleRegistry();
    const client = createProjectionOperationNotificationClient();
    const controlPlane = createPostgresPlatformControlPlane(
      {
        connect: async () => client,
        query: async () => ({ rows: [], rowCount: 0 }),
      },
      { lifecycle },
    );

    const wait = controlPlane.waitForProjectionOperationEvents({
      operationId: "projection-operation-1",
      timeoutMs: 30_000,
    });

    await vi.waitFor(() => {
      expect(client.queries).toContain("LISTEN platform_projection_operation_events");
    });
    expect(lifecycle.size()).toBe(1);

    await lifecycle.stopAll();
    await expect(wait).resolves.toBeUndefined();

    expect(client.queries).toContain("UNLISTEN platform_projection_operation_events");
    expect(client.isReleased()).toBe(true);
    expect(client.releaseErrors()).toEqual([true]);
  });

  it("LISTENs for projection operation events on the direct waiter pool, never the pooled control pool (#12534)", async () => {
    const lifecycle = createRuntimeLifecycleRegistry();
    const controlConnect = vi.fn(async () => {
      throw new Error("the pooled control pool must not be checked out for LISTEN");
    });
    const control = markTransactionPooledPgPool({
      connect: controlConnect,
      query: async () => ({ rows: [], rowCount: 0 }),
    }) as unknown as PgTransactionalPool;
    const client = createProjectionOperationNotificationClient();
    const controlPlane = createPostgresPlatformControlPlane(control, {
      lifecycle,
      notificationWaiterPool: { connect: async () => client, query: async () => ({ rows: [], rowCount: 0 }) },
    });

    const wait = controlPlane.waitForProjectionOperationEvents({
      operationId: "projection-operation-1",
      timeoutMs: 30_000,
    });
    await vi.waitFor(() => {
      expect(client.queries).toContain("LISTEN platform_projection_operation_events");
    });
    await lifecycle.stopAll();
    await expect(wait).resolves.toBeUndefined();
    expect(controlConnect).not.toHaveBeenCalled();
  });

  it("polls projection operation events when its only pool is transaction-pooled (#12534)", async () => {
    const connect = vi.fn(async () => {
      throw new Error("a transaction-pooled pool must not be checked out for LISTEN");
    });
    const controlPlane = createPostgresPlatformControlPlane(
      markTransactionPooledPgPool({
        connect,
        query: async () => ({ rows: [], rowCount: 0 }),
      }) as unknown as PgTransactionalPool,
    );

    const startedAt = Date.now();
    await expect(
      controlPlane.waitForProjectionOperationEvents({ operationId: "projection-operation-1", timeoutMs: 100 }),
    ).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(90);
    expect(connect).not.toHaveBeenCalled();
  });
});

function createProjectionOperationNotificationClient() {
  const emitter = new EventEmitter();
  const queries: string[] = [];
  const releaseErrors: unknown[] = [];
  let released = false;

  return Object.assign(emitter, {
    queries,
    isReleased: () => released,
    releaseErrors: () => releaseErrors,
    query: async (sql: string) => {
      queries.push(sql);
      return { rows: [], rowCount: 0 };
    },
    release: (error?: unknown) => {
      releaseErrors.push(error);
      released = true;
    },
  });
}

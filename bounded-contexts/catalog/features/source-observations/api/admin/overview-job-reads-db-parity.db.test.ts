import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
import { expect, it } from "vitest";
import {
  executeMatchedJobRead,
  fixtureDatabase,
  jobReadParityConfig,
  nativeJobRead,
} from "./overview-job-reads-db-parity.test-support";
import {
  canonicalJobRead,
  detailInput,
  jobDetailCases,
  jobDetailRows,
  jobReadCases,
  readIncumbent,
  readIncumbentDetailWithCapability,
  readIncumbentWithCapability,
} from "./overview-job-reads-native.test-support";

const config = jobReadParityConfig(
  process.env.CATALOG_OVERVIEW_JOB_READS_PARITY_PG_URL,
  process.env.CATALOG_OVERVIEW_JOB_READS_PARITY_PG_NONCE,
  process.env.CATALOG_OVERVIEW_JOB_READS_PARITY_BINARY,
);
const jobsTable = "catalog_source_observation_integration_durable_jobs";
const eventsTable = "catalog_source_observation_integration_job_events";

async function assertFixture(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.to_regnamespace('catalog_overview_job_reads_parity') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_integration_durable_jobs') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_integration_job_events') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [fixtureDatabase, marker],
  );
  expect(result.rows).toEqual([{ role: fixtureDatabase, major: 18, marked: true, empty: true }]);
}

async function seedRows(db: PgQueryable, rows: readonly Record<string, unknown>[]) {
  await db.query(
    `INSERT INTO catalog_source_observation_integration_durable_jobs
      (job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until,
       attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at)
     SELECT r.* FROM pg_catalog.jsonb_to_recordset($1::jsonb) AS r
      (job_id text, job_kind text, status text, payload jsonb, progress jsonb, result jsonb,
       error_message text, event_context jsonb, claim_owner_id text, claimed_until timestamptz, attempt_count integer,
       next_eligible_at timestamptz, created_at timestamptz, started_at timestamptz, completed_at timestamptz, updated_at timestamptz)`,
    [JSON.stringify(rows)],
  );
}

it.skipIf(config === undefined)(
  "compares Catalog integration job detail and overview windows through the same PostgreSQL rows",
  async () => {
    if (!config) throw new Error("Missing disposable Catalog overview job-read parity opt-in.");
    const { binary } = config;
    const plans = await Promise.all(
      jobReadCases.map(async (input) => {
        const empty = { ...input, rows: [] };
        const plan = nativeJobRead(binary, empty);
        const expected = await readIncumbent(empty);
        await executeMatchedJobRead(plan.statement, expected.statement, async () => []);
        return plan;
      }),
    );
    const details = await Promise.all(
      jobDetailCases.map(async ([id, extensions, exists, status]) => {
        const input = detailInput(id, extensions);
        const plan = nativeJobRead(binary, { ...input, rows: [] });
        const expected = await readIncumbentDetailWithCapability(input, []);
        await executeMatchedJobRead(plan.statement, expected.statement, async () => []);
        return { input, plan, exists, status };
      }),
    );
    const pools = createMultiContextTestPools({ test: config.url });
    try {
      const db = await pools.test.connect();
      try {
        await assertFixture(db, config.marker);
        await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try {
          const lease = await db.query("SELECT pg_try_advisory_xact_lock(94, 441818) AS held");
          expect(lease.rows).toEqual([{ held: true }]);
          await assertFixture(db, config.marker);
          await db.query("CREATE SCHEMA catalog_overview_job_reads_parity");
          await db.query("SET LOCAL search_path = catalog_overview_job_reads_parity, pg_catalog");
          await db.query("SET LOCAL TIME ZONE 'America/Los_Angeles'");
          await db.query("SET LOCAL statement_timeout = '3s'");
          await db.query(durableJobSchemaSql({ jobsTable, eventsTable }));

          const [recent, active, complete, empty] = jobReadCases;
          const only = complete.rows[0]!;
          const cases = [
            {
              input: recent,
              rows: [
                ...recent.rows,
                { ...only, job_id: "most-recent", updated_at: "2026-06-26T00:00:00.000Z" },
                {
                  ...only,
                  job_id: "second",
                  updated_at: "2026-06-25T13:00:00.000Z",
                  created_at: "2026-06-25T12:02:00Z",
                },
                {
                  ...only,
                  job_id: "third",
                  updated_at: "2026-06-25T13:00:00.000Z",
                  created_at: "2026-06-25T12:01:00Z",
                },
              ].reverse(),
              ids: ["most-recent", "second", "third", "cancelled", "extension", "latest", "partial", "stale"],
            },
            {
              input: active,
              rows: [
                ...active.rows,
                { ...only, job_id: "same-created-50" },
                { ...only, job_id: "filtered-kind", job_kind: "extension-sealed-products" },
                { ...only, job_id: "filtered-status", status: "completed" },
              ].reverse(),
              ids: active.rows.slice(1).map(({ job_id }) => job_id),
              completeness: "incomplete",
            },
            { input: complete, rows: complete.rows, ids: ["only"], completeness: "complete" },
            { input: empty, rows: empty.rows, ids: [] },
          ];

          for (const [index, { input, rows, ids, completeness }] of cases.entries()) {
            await db.query("SAVEPOINT catalog_job_case");
            try {
              await seedRows(db, rows);
              const incumbent = await readIncumbentWithCapability(input, db);
              const plan = plans[index]!;
              const selected = await executeMatchedJobRead(plan.statement, incumbent.statement, async (statement) => {
                const result = await db.query(statement.sql, statement.values);
                return result.rows;
              });
              const native = nativeJobRead(binary, { ...input, rows: selected });
              expect(native.statement).toEqual(plan.statement);
              expect(native.body).toStrictEqual(canonicalJobRead(incumbent).body);
              const body = incumbent.body;
              const visible = "items" in body ? body.items : body;
              expect(visible.map(({ jobId }) => jobId)).toEqual(ids);
              expect("completeness" in body ? body.completeness : undefined).toBe(completeness);
              expect(selected).toHaveLength(completeness === "incomplete" ? 51 : ids.length);
            } finally {
              await db.query("ROLLBACK TO SAVEPOINT catalog_job_case");
              await db.query("RELEASE SAVEPOINT catalog_job_case");
            }
          }

          await seedRows(db, jobDetailRows);
          for (const { input, plan, exists, status } of details) {
            const incumbent = await readIncumbentDetailWithCapability(input, [], db);
            const selected = await executeMatchedJobRead(plan.statement, incumbent.statement, async (statement) => {
              const result = await db.query(statement.sql, statement.values);
              return result.rows;
            });
            expect(selected, input.jobId).toHaveLength(exists ? 1 : 0);
            const native = nativeJobRead(binary, { ...input, rows: selected });
            expect(native.statement).toEqual(plan.statement);
            expect(native.body).toStrictEqual(canonicalJobRead(incumbent).body);
            if (status === null) {
              expect(incumbent.body, input.jobId).toBeNull();
            } else {
              expect(incumbent.body).toMatchObject({ jobId: input.jobId, operatorStatus: status });
            }
          }
        } finally {
          await db.query("ROLLBACK");
        }
        await assertFixture(db, config.marker);
      } finally {
        db.release();
      }
    } finally {
      await closeMultiContextTestPools(pools);
    }
  },
  30_000,
);

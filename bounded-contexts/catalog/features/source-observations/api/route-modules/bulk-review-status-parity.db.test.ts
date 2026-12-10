import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
import { expect, it, vi } from "vitest";
import {
  bulkStatusProbePath,
  bulkStatusTables,
  mountBulkStatus,
  observeBulkStatus,
} from "./bulk-review-status-parity.test-support";
import { context } from "./route-test-harness";

const database = "catalog_observation_bulk_status_parity";
const markerPrefix = "catalog-observation-bulk-status-parity:";
const statusSql = [
  "SELECT \n",
  "  job_id,\n  job_kind,\n  status,\n  payload,\n  progress,\n  result,\n",
  "  error_message,\n  event_context,\n  claim_owner_id,\n  claimed_until,\n",
  "  attempt_count,\n  next_eligible_at,\n  created_at,\n  started_at,\n",
  "  completed_at,\n  updated_at\n\n",
  "         FROM catalog_source_observation_bulk_review_jobs\n",
  "         WHERE job_id = $1",
].join("");

function configuration(url?: string, marker?: string, binary?: string) {
  if (url === undefined && marker === undefined) return undefined;
  if (!url || marker?.length !== 64 || !/^[a-f0-9]{64}$/u.test(marker) || !binary) {
    throw new Error("Bulk status PostgreSQL parity requires complete opt-in.");
  }
  const shape = new RegExp(
    `^postgresql://${database}:[A-Za-z0-9_-]+@127\\.0\\.0\\.1:([1-9][0-9]{0,4})/${database}$`,
    "u",
  );
  const match = shape.exec(url);
  const port = match?.[0] === url ? Number(match[1]) : NaN;
  if (!(port >= 1024 && port <= 65535 && port !== 5432)) {
    throw new Error("Bulk status PostgreSQL parity requires its dedicated database on literal IPv4 loopback.");
  }
  return { url, marker, binary: bulkStatusProbePath(binary)! };
}

async function assertDatabase(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.pg_get_userbyid(datdba) = current_user AS owned,
            pg_catalog.to_regclass('catalog_source_observation_bulk_review_jobs') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_bulk_review_jobs') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_bulk_review_job_events') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [database, markerPrefix + marker],
  );
  if (!isDeepStrictEqual(result.rows, [{ role: database, major: 18, marked: true, owned: true, empty: true }])) {
    throw new Error("Bulk status PostgreSQL parity refused an unbound or nonempty database.");
  }
}

function fixedRead(id: string) {
  return { sql: statusSql, parameters: [id] };
}

function admitPlan(value: unknown, id: string) {
  const read = fixedRead(id);
  if (!isDeepStrictEqual(value, { reads: [read, read], status: 404, body: null })) {
    throw new Error("Bulk status parity refused a different read plan or ID binding.");
  }
  return (value as { reads: [typeof read, typeof read] }).reads;
}

const config = configuration(
  process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_PG_URL,
  process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_MARKER,
  process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_BINARY,
);

it("admits only explicit local configuration and refuses partial or foreign targets", () => {
  const binary = resolve("synthetic-probe");
  const marker = "a".repeat(64);
  const local = `postgresql://${database}:fixture-only@127.0.0.1:38507/${database}`;
  expect(configuration(undefined, undefined, binary)).toBeUndefined();
  expect(configuration(local, marker, binary)).toStrictEqual({ url: local, marker, binary });
  for (const target of [
    local.replace("127.0.0.1", "localhost"),
    local.replace("127.0.0.1", "192.0.2.1"),
    local.replace("38507", "5432"),
    local.replace("38507", "65536"),
    local.replace(`/${database}`, "/postgres"),
    local + "?sslmode=require",
    local + "\n",
  ]) {
    expect(() => configuration(target, marker, binary)).toThrow("literal IPv4 loopback");
  }
  expect(() => configuration(local, undefined, binary)).toThrow("complete opt-in");
  expect(() => configuration(local, marker + "\n", binary)).toThrow("complete opt-in");
  expect(() => configuration(local, marker)).toThrow("complete opt-in");
  expect(() => configuration(local, marker, "./relative")).toThrow("local absolute");
});

it("requires the external marker, owner, PG18 and no pre-existing fixture table", async () => {
  const marker = "b".repeat(64);
  const identity = { role: database, major: 18, marked: true, owned: true, empty: true };
  const query = vi.fn().mockResolvedValue({ rows: [identity] });
  await expect(assertDatabase({ query }, marker)).resolves.toBeUndefined();
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pg_catalog.pg_database"), [
    database,
    markerPrefix + marker,
  ]);
  for (const invalid of [{ role: "foreign" }, { major: 17 }, { marked: false }, { owned: false }, { empty: false }]) {
    query.mockResolvedValueOnce({ rows: [{ ...identity, ...invalid }] });
    await expect(assertDatabase({ query }, marker)).rejects.toThrow("unbound or nonempty");
  }
});

it("refuses changed SQL, a changed or differently typed ID, and an extra read", () => {
  const id = " fixture'/opaque ";
  const read = fixedRead(id);
  const plan = { reads: [read, read], status: 404, body: null };
  expect(admitPlan(plan, id)).toBe(plan.reads);
  for (const reads of [
    [read],
    [read, read, read],
    [read, { ...read, sql: read.sql + " LIMIT 1" }],
    [read, { ...read, parameters: [id.trim()] }],
    [read, { ...read, parameters: [42] }],
  ]) {
    expect(() => admitPlan({ ...plan, reads }, id)).toThrow("different read plan or ID binding");
  }
});

const createdAt = "2026-12-01T06:03:02.123456+02:00";
const updatedAt = "2026-12-01T06:04:02.987654+02:00";
const observation = {
  action: "defer",
  observationIds: ["obs_fixture"],
  selectionMode: "ids",
  scope: { provider: " fixture ", expansionId: "fixture-set" },
  reason: "Synthetic",
};
const application = { scopeRecordId: "scope_fixture", reason: null, promotionApplicationVersion: 1 };
const applicationResult = {
  requested: 1,
  deferred: 0,
  promoted: 1,
  failed: 0,
  skippedNotEligible: 0,
  outcomes: [
    {
      candidateId: "candidate_1",
      status: "promoted",
      appliedCatalogItemId: "cat_fixture",
      appliedMode: "refresh",
      approvalVersion: 1,
      planFingerprint: "sha256:fixture",
      catalogItemId: null,
      reason: null,
    },
  ],
};

async function seed(db: PgQueryable) {
  const cases = [
    [" observation'/opaque ", "defer", observation, null, context],
    ["application", "merge-candidate-promote-application-v1", application, applicationResult, context],
    [
      "foreign",
      "merge-candidate-promote-application-v1",
      {},
      null,
      { ...context, audit: { ...context.audit, performedByUserId: "usr_other" } },
    ],
    [
      "malformed",
      "merge-candidate-promote-application-v1",
      application,
      { ...applicationResult, promoted: 0 },
      context,
    ],
  ] as const;
  for (const [id, kind, payload, result, owner] of cases) {
    await db.query(
      `INSERT INTO catalog_source_observation_bulk_review_jobs
         (job_id, job_kind, status, payload, progress, result, event_context, claim_owner_id,
          created_at, started_at, completed_at, updated_at)
       VALUES ($1, $2, 'completed', $3::jsonb, '{}', $4::jsonb, $5::jsonb, 'fixture-claim',
               $6::timestamptz, NULL, $7::timestamptz, $7::timestamptz)`,
      [
        id,
        kind,
        JSON.stringify(payload),
        result && JSON.stringify(result),
        JSON.stringify(owner),
        createdAt,
        updatedAt,
      ],
    );
  }
}

it.skipIf(!config)("reads the same stored bulk-job statuses through mounted Hono and Rust", async () => {
  if (!config) throw new Error("Expected the explicit bulk status PostgreSQL fixture.");
  const pools = createMultiContextTestPools({ fixture: config.url });
  try {
    const db = await pools.fixture.connect();
    try {
      await assertDatabase(db, config.marker);
      await db.query("BEGIN");
      try {
        await db.query("SET LOCAL statement_timeout TO '3s'");
        await db.query("SET LOCAL search_path TO public");
        await db.query(durableJobSchemaSql({ ...bulkStatusTables, includeBootReshapes: false }));
        await seed(db);
        const misses: unknown[] = [];
        for (const [id, status, reads] of [
          [" observation'/opaque ", 200, 1],
          ["application", 200, 2],
          ["foreign", 404, 2],
          ["absent", 404, 2],
          ["malformed", 500, 2],
        ] as const) {
          const plan = admitPlan(observeBulkStatus(config.binary, id, [null, null]), id).slice(0, reads);
          const incumbentReads: ReturnType<typeof fixedRead>[] = [];
          const route = mountBulkStatus({
            async query<Row>(sql: string, parameters?: readonly unknown[]) {
              const read = fixedRead(id);
              if (sql !== read.sql || !isDeepStrictEqual(parameters, read.parameters)) {
                throw new Error("Unexpected mounted status statement.");
              }
              incumbentReads.push(read);
              return db.query<Row>(sql, parameters);
            },
          });
          const response = await route.request("/source-observations/bulk-jobs/" + encodeURIComponent(id));
          expect(response.status).toBe(status);
          expect(incumbentReads).toStrictEqual(plan);
          const rows = [];
          for (const read of plan) {
            const result = await db.query(read.sql, read.parameters);
            expect(result.rows.length).toBeLessThanOrEqual(1);
            rows.push(result.rows[0] ?? null);
          }
          expect(rows.map((row) => row === null)).toEqual(plan.map(() => id === "absent"));
          const body: unknown = status === 200 ? await response.json() : null;
          if (status === 404) misses.push(await response.json());
          if (status === 200) {
            expect(body).toMatchObject({
              jobId: id,
              createdAt: "2026-12-01T04:03:02.123Z",
              startedAt: null,
              updatedAt: "2026-12-01T04:04:02.987Z",
            });
            expect(body).not.toHaveProperty("claimOwnerId");
            expect(body).not.toHaveProperty("eventContext");
          }
          expect(observeBulkStatus(config.binary, id, rows)).toStrictEqual({ status, body, reads: plan });
        }
        expect(misses).toStrictEqual(
          Array.from({ length: 2 }, () => ({ error: { code: "not_found", message: "Bulk job was not found." } })),
        );
      } finally {
        await db.query("ROLLBACK");
      }
      await assertDatabase(db, config.marker);
    } finally {
      db.release();
    }
  } finally {
    await closeMultiContextTestPools(pools);
  }
});

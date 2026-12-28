import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore, durableJobSchemaSql } from "@chase-sets/platform-runtime/durable-job-store";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { expect, it, vi } from "vitest";
import { OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE } from "../source-observation-runtime-contracts";
import {
  bulkStatusProbePath,
  bulkStatusTables,
  executeBulkProbe,
  mountBulkStatus,
} from "./bulk-review-status-parity.test-support";
import { context } from "./route-test-harness";

const database = "catalog_observation_bulk_status_parity";
const markerPrefix = "catalog-observation-bulk-status-parity:";
const path = "/source-observations/bulk-jobs/";
const failedPath = "/source-observations/merge-candidate-bulk-jobs/failed";
const binary = bulkStatusProbePath(process.env.CATALOG_OBSERVATION_BULK_CORTEN_PARITY_BINARY);

// Exact incumbent statements: durable-job-store.get/listActive and Catalog
// listMatchingCatalogMergeCandidateBulkJobs (active and failed) / listCompletedCatalogMergeCandidateBulkJobs,
// and the last event getBulkReviewPromotionOutcome reads.
// Keep SQL from the probe inert until both the statement bytes and the typed
// values match this fixture's reviewed read and owner.
const statementDigests = {
  status: "9d974f16cb652f231dee90c33838b7743f0ba65523ef3a2670cdaa37c6491b7c",
  observations: "761c58c1c817712feb76562180d669e15b9eec39ece9bda2878ccc5c340a70b2",
  active: "d9b0ceb4a1899d13a1817b6d149dd22fe3ad04fbc9a7d949e44fa008fb9bb952",
  completed: "a76794ab04022d29b80dd1a9ab90322462dde40fe97fda77aac836b21bec49f5",
  failed: "2da1e34b697f267bce487574550122a5c77beda0e497185d0fe6cb44fc71cb8e",
  lastEvent: "a7e0343dc210401f2265972c957c4c339bfe824835955554eba8d11b95efb5d2",
} as const;
type Read = { sql: string; parameters: readonly unknown[] };
type Expected = { statement: keyof typeof statementDigests; parameters: readonly unknown[]; count: number };
type RequestMethod = "GET" | "HEAD";
type Wire = { status: number; body: unknown; empty: boolean; reads: Read[] };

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
            pg_catalog.current_setting('server_version_num')::integer / 10000 IN (16, 18) AS supported,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.pg_get_userbyid(datdba) = current_user AS owned,
            pg_catalog.to_regclass('catalog_source_observation_bulk_review_jobs') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_bulk_review_jobs') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_bulk_review_job_events') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [database, markerPrefix + marker],
  );
  if (!isDeepStrictEqual(result.rows, [{ role: database, supported: true, marked: true, owned: true, empty: true }])) {
    throw new Error("Bulk status PostgreSQL parity refused an unbound or nonempty database.");
  }
}

function admitRead(value: unknown, expected: Expected): Read {
  if (typeof value !== "object" || value === null) throw new Error("Bulk job parity refused a non-read.");
  const { sql, parameters } = value as Partial<Read>;
  if (
    typeof sql !== "string" ||
    createHash("sha256").update(sql).digest("hex") !== statementDigests[expected.statement] ||
    !Array.isArray(parameters) ||
    !isDeepStrictEqual(parameters, expected.parameters) ||
    !isDeepStrictEqual(Object.keys(value).sort(), ["parameters", "sql"])
  ) {
    throw new Error("Bulk job parity refused a different statement or binding.");
  }
  return { sql, parameters };
}

function readPlan(frame: Wire, expected: Expected, planCount: number): Read[] {
  const status = expected.statement === "status" ? 404 : 200;
  if (frame.status !== status || !Array.isArray(frame.reads) || frame.reads.length !== planCount) {
    throw new Error("Bulk job parity refused a different plan status or size.");
  }
  return frame.reads.map((read) => admitRead(read, expected));
}

function native(executable: string, target: string, replies: readonly unknown[], method: RequestMethod = "GET"): Wire {
  return executeBulkProbe(executable, {
    method,
    path: "/api/catalog" + target,
    owner: context,
    permissions: ["catalog.view"],
    replies,
  }) as Wire;
}

function incumbent(db: PgQueryable, expected: Expected, reads: Read[]) {
  return mountBulkStatus({
    async query<Row>(sql: string, parameters?: readonly unknown[]) {
      if (reads.length >= expected.count) throw new Error("Unexpected mounted bulk job read.");
      const read = admitRead({ sql, parameters }, expected);
      reads.push(read);
      return db.query<Row>(read.sql, read.parameters);
    },
  }).onError(errorHandler);
}

const config = configuration(
  process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_PG_URL,
  process.env.CATALOG_OBSERVATION_BULK_STATUS_PARITY_MARKER,
  binary,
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

it("requires the external marker, owner, a supported PostgreSQL and no pre-existing fixture table", async () => {
  const marker = "b".repeat(64);
  const identity = { role: database, supported: true, marked: true, owned: true, empty: true };
  const query = vi.fn().mockResolvedValue({ rows: [identity] });
  await expect(assertDatabase({ query }, marker)).resolves.toBeUndefined();
  expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pg_catalog.pg_database"), [
    database,
    markerPrefix + marker,
  ]);
  for (const invalid of [
    { role: "foreign" },
    { supported: false },
    { marked: false },
    { owned: false },
    { empty: false },
  ]) {
    query.mockResolvedValueOnce({ rows: [{ ...identity, ...invalid }] });
    await expect(assertDatabase({ query }, marker)).rejects.toThrow("unbound or nonempty");
  }
});

it("refuses changed SQL, a changed or differently typed ID, and an extra read", async () => {
  const id = " fixture'/opaque ";
  const reads: Read[] = [];
  const expected: Expected = { statement: "status", parameters: [id], count: 2 };
  const mounted = incumbent({ query: vi.fn().mockResolvedValue({ rows: [] }) }, expected, reads);
  expect((await mounted.request(path + encodeURIComponent(id))).status).toBe(404);
  expect(reads).toHaveLength(2);
  const read = reads[0]!;
  const plan = { reads: [read, read], status: 404, body: null, empty: true };
  expect(readPlan(plan, expected, 2)).toStrictEqual(plan.reads);
  for (const wrong of [[read], [read, read, read]]) {
    expect(() => readPlan({ ...plan, reads: wrong }, expected, 2)).toThrow("plan status or size");
  }
  for (const wrong of [
    [read, { ...read, sql: read.sql + " LIMIT 1" }],
    [read, { ...read, parameters: [id.trim()] }],
    [read, { ...read, parameters: [42] }],
  ]) {
    expect(() => readPlan({ ...plan, reads: wrong }, expected, 2)).toThrow("different statement or binding");
  }
});

const owner = [context.tenantId, context.audit.forAccountId, context.audit.performedByUserId];
const foreignOwner = { ...context, audit: { ...context.audit, performedByUserId: "usr_other" } };
const applicationKind = "merge-candidate-promote-application-v1";
const legacyKind = "merge-candidate-promote";
const candidateKinds = [applicationKind, legacyKind, "merge-candidate-defer"];
const fixtureScope = "scope_fixture_history";
const failedScope = "scope_fixture_failed";
const missingFailedScope = "scope_fixture_no_failed_jobs";
const boundaryTimestamp = "2026-12-01T04:04:02.987654Z";
const cursor = Buffer.from(JSON.stringify([boundaryTimestamp, "history_050"])).toString("base64url");
const activeSuffix = "active?kind=merge-candidate-promote&scopeRecordId=scope_fixture_active";
const historySuffix = "active?status=completed&scopeRecordId=" + fixtureScope;
const listReads: { target: string; expected: Expected }[] = [
  {
    target: path + "active",
    expected: { statement: "observations", parameters: [["promote", "reject", "defer", "reapply"]], count: 1 },
  },
  {
    target: path + activeSuffix,
    expected: {
      statement: "active",
      parameters: [[legacyKind, applicationKind], ["queued", "running"], "scope_fixture_active", ...owner, 50],
      count: 1,
    },
  },
  {
    target: path + historySuffix,
    expected: {
      statement: "completed",
      parameters: [candidateKinds, fixtureScope, ...owner, null, null, 51],
      count: 1,
    },
  },
  {
    target: path + historySuffix + "&cursor=" + cursor,
    expected: {
      statement: "completed",
      parameters: [candidateKinds, fixtureScope, ...owner, boundaryTimestamp, "history_050", 51],
      count: 1,
    },
  },
];

function failedList(scope: string) {
  return {
    target: failedPath + "?scopeRecordId=" + scope,
    expected: {
      statement: "failed",
      parameters: [candidateKinds, ["failed"], scope, ...owner, 50],
      count: 1,
    } satisfies Expected,
  };
}

it.skipIf(!binary)("admits each mounted Corten plan through the independently pinned incumbent read", async () => {
  if (!binary) throw new Error("Expected an exact local Corten probe.");
  for (const { target, expected } of [...listReads, failedList(failedScope), failedList(missingFailedScope)]) {
    const observed: Read[] = [];
    const mounted = incumbent({ query: vi.fn().mockResolvedValue({ rows: [] }) }, expected, observed);
    expect((await mounted.request(target)).status).toBe(200);
    expect(observed).toHaveLength(1);
    expect(readPlan(native(binary, target, [[]]), expected, 1)).toStrictEqual(observed);
    if (expected.statement === "failed") {
      // Do not execute a failed-list probe with another owner's keys, scope,
      // states, or page size, even when its fixed statement is unchanged.
      for (const [index, value] of [
        [1, ["running"]],
        [2, "scope_different"],
        [3, "tnt_other"],
        [4, "acc_other"],
        [5, "usr_other"],
        [6, "50"],
      ] as const) {
        const parameters = [...expected.parameters];
        parameters[index] = value;
        expect(() => admitRead({ sql: observed[0]!.sql, parameters }, expected)).toThrow(
          "different statement or binding",
        );
      }
    }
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
    ["foreign", "merge-candidate-promote-application-v1", {}, null, foreignOwner],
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
  await db.query(
    `INSERT INTO catalog_source_observation_bulk_review_jobs
       (job_id, job_kind, status, payload, event_context, created_at, completed_at, updated_at)
     SELECT 'history_' || lpad(i::text, 3, '0'), $1, 'completed', $2::jsonb,
            $3::jsonb, $4::timestamptz, $5::timestamptz +
              CASE WHEN i <= 48 THEN interval '1 microsecond'
                   WHEN i <= 51 THEN interval '0 microseconds'
                   ELSE interval '-1 microsecond' END,
            $5::timestamptz
       FROM generate_series(1, 53) AS series(i)`,
    [
      legacyKind,
      JSON.stringify({ scopeRecordId: fixtureScope, reason: null }),
      JSON.stringify(context),
      createdAt,
      boundaryTimestamp,
    ],
  );
  for (const [id, kind, payload, identity, status] of [
    ["active_owned_observation", "defer", observation, context, "running"],
    ["active_foreign_observation", "defer", observation, foreignOwner, "running"],
    ["active_legacy", legacyKind, { scopeRecordId: "scope_fixture_active", reason: null }, context, "queued"],
    ["active_v1", applicationKind, { ...application, scopeRecordId: "scope_fixture_active" }, context, "running"],
    [
      "active_foreign",
      applicationKind,
      { ...application, scopeRecordId: "scope_fixture_active" },
      foreignOwner,
      "running",
    ],
    ["history_foreign", legacyKind, { scopeRecordId: fixtureScope, reason: null }, foreignOwner, "completed"],
    ["history_wrong_scope", legacyKind, { scopeRecordId: "another_scope", reason: null }, context, "completed"],
  ] as const) {
    await db.query(
      `INSERT INTO catalog_source_observation_bulk_review_jobs
         (job_id, job_kind, status, payload, event_context, created_at, completed_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::timestamptz,
               CASE WHEN $3 = 'completed' THEN $7::timestamptz ELSE NULL END, $7::timestamptz)`,
      [id, kind, status, JSON.stringify(payload), JSON.stringify(identity), createdAt, boundaryTimestamp],
    );
  }
}

// The incumbent store ends the job, so both readers get the row an operator's
// cancel really leaves.
async function seedCancelledCandidate(db: PgQueryable, jobId: string, scopeRecordId: string) {
  await db.query(
    `INSERT INTO catalog_source_observation_bulk_review_jobs
       (job_id, job_kind, status, payload, event_context, created_at, updated_at)
     VALUES ($1, $2, 'running', $3::jsonb, $4::jsonb, $5::timestamptz, $5::timestamptz)`,
    [
      jobId,
      applicationKind,
      JSON.stringify({ ...application, scopeRecordId }),
      JSON.stringify(context),
      boundaryTimestamp,
    ],
  );
  const store = createPostgresDurableJobStore({ query: db.query.bind(db) }, bulkStatusTables);
  const stored = await store.cancel({
    jobId,
    progress: { phase: "cancelled", completed: 1, total: 3, currentName: null, status: null },
    errorMessage: OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
  });
  expect(stored?.status).toBe("failed");
}

async function seedFailedCandidates(db: PgQueryable) {
  const payload = { scopeRecordId: failedScope, reason: null };
  const newer = "2026-12-01T04:05:02.987654Z";
  // More own rows than the cap, all at the same timestamp: the last included
  // row proves the descending job-ID tie-break, not just timestamp ordering.
  await db.query(
    `INSERT INTO catalog_source_observation_bulk_review_jobs
       (job_id, job_kind, status, payload, event_context, created_at, updated_at)
     SELECT 'failed_' || lpad(i::text, 3, '0'), $1, 'failed', $2::jsonb, $3::jsonb,
            $4::timestamptz, $4::timestamptz
       FROM generate_series(1, 52) AS series(i)`,
    [legacyKind, JSON.stringify(payload), JSON.stringify(context), createdAt],
  );
  for (const [id, kind, data, actor, status, created] of [
    ["failed_v1", applicationKind, { ...application, ...payload }, context, "failed", boundaryTimestamp],
    ["failed_defer", "merge-candidate-defer", payload, context, "failed", boundaryTimestamp],
    ["wrong_kind", "promote", payload, context, "failed", newer],
    ["wrong_status", legacyKind, payload, context, "completed", newer],
    ["wrong_scope", legacyKind, { ...payload, scopeRecordId: "another_scope" }, context, "failed", newer],
    ["wrong_tenant", legacyKind, payload, { ...context, tenantId: "tnt_other" }, "failed", newer],
    [
      "wrong_account",
      legacyKind,
      payload,
      { ...context, audit: { ...context.audit, forAccountId: "acc_other" } },
      "failed",
      newer,
    ],
    ["wrong_user", legacyKind, payload, foreignOwner, "failed", newer],
  ] as const) {
    await db.query(
      `INSERT INTO catalog_source_observation_bulk_review_jobs
         (job_id, job_kind, status, payload, event_context, created_at, completed_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::timestamptz,
               CASE WHEN $3 = 'completed' THEN $6::timestamptz ELSE NULL END, $6::timestamptz)`,
      [id, kind, status, JSON.stringify(data), JSON.stringify(actor), created],
    );
  }
  await seedCancelledCandidate(db, "failed_cancelled", failedScope);
}

async function compareStored(
  db: PgQueryable,
  executable: string,
  target: string,
  expected: Expected,
  status: number,
  rowCounts: readonly number[],
  method: RequestMethod = "GET",
) {
  // An empty synthetic execution records the native plan without opening the
  // database. Execute only its admitted exact statements in the transaction,
  // then run the same mounted handler with the returned real rows.
  const emptyReplies = expected.statement === "status" ? [[], []] : [[]];
  const plan = readPlan(native(executable, target, emptyReplies, method), expected, emptyReplies.length).slice(
    0,
    expected.count,
  );
  const observed: Read[] = [];
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let response: Response;
  try {
    response = await incumbent(db, expected, observed).request(target, { method });
  } finally {
    logged.mockRestore();
  }
  expect(response.status).toBe(status);
  expect(observed).toStrictEqual(plan);
  const replies = [];
  for (const read of plan) {
    const result = await db.query(read.sql, read.parameters);
    replies.push(result.rows);
  }
  expect(replies.map((rows) => rows.length)).toEqual(rowCounts);
  const body: unknown = method === "HEAD" ? null : await response.json();
  if (method === "HEAD") expect(await response.text()).toBe("");
  const actual = native(executable, target, replies, method);
  expect({ status: actual.status, body: actual.body, empty: actual.empty, reads: actual.reads }).toStrictEqual({
    status,
    body,
    empty: method === "HEAD",
    reads: plan,
  });
  return body;
}

type Page = {
  items: { jobId: string; promotionApplicationVersion?: number | null; status: string }[];
  count: number;
  cursor?: string;
};

async function compareLists(db: PgQueryable, executable: string) {
  const compare = async (index: number, count: number, target?: string) => {
    const fixture = listReads[index]!;
    return (await compareStored(db, executable, target ?? fixture.target, fixture.expected, 200, [count])) as Page;
  };
  const observations = await compare(0, 2);
  expect(observations).toMatchObject({ items: [{ jobId: "active_owned_observation" }], count: 1, total: 1 });
  const active = await compare(1, 2);
  expect(active.items.map((job) => [job.jobId, job.promotionApplicationVersion])).toEqual([
    ["active_legacy", null],
    ["active_v1", 1],
  ]);
  expect(active.count).toBe(2);
  expect(active).not.toHaveProperty("total");
  const first = await compare(2, 51);
  expect(first.count).toBe(50);
  expect(first.items.at(-1)?.jobId).toBe("history_050");
  expect(first.cursor).toBe(cursor);
  const second = await compare(3, 3, path + historySuffix + "&cursor=" + first.cursor);
  expect(second.count).toBe(3);
  expect(second.items.map((job) => job.jobId)).toEqual(["history_049", "history_053", "history_052"]);
  expect(second).not.toHaveProperty("cursor");
  const ids = [...first.items, ...second.items].map((job) => job.jobId);
  expect(ids.slice().sort()).toEqual(Array.from({ length: 53 }, (_, i) => `history_${String(i + 1).padStart(3, "0")}`));
}

async function compareFailedLists(db: PgQueryable, executable: string) {
  const { target, expected } = failedList(failedScope);
  const page = (await compareStored(db, executable, target, expected, 200, [50])) as Page;
  expect(page.count).toBe(50);
  expect(page).not.toHaveProperty("total");
  expect(page).not.toHaveProperty("cursor");
  expect(page.items.map((job) => [job.jobId, job.promotionApplicationVersion, job.status])).toStrictEqual([
    ["failed_v1", 1, "failed"],
    ["failed_defer", null, "failed"],
    ["failed_cancelled", 1, "cancelled"],
    ...Array.from({ length: 47 }, (_, i) => ["failed_" + String(52 - i).padStart(3, "0"), null, "failed"]),
  ]);
  const absent = failedList(missingFailedScope);
  expect(await compareStored(db, executable, absent.target, absent.expected, 200, [0])).toStrictEqual({
    items: [],
    count: 0,
  });
  await compareStored(db, executable, target, expected, 200, [50], "HEAD");
}

async function compareCancelledStatus(db: PgQueryable, executable: string) {
  const id = "cancelled";
  await seedCancelledCandidate(db, id, "scope_fixture_cancelled");
  const expected: Expected = { statement: "status", parameters: [id], count: 2 };
  expect(await compareStored(db, executable, path + id, expected, 200, [1, 1])).toMatchObject({
    jobId: id,
    status: "cancelled",
    errorMessage: null,
    cancellation: { done: 1, left: 2 },
  });
}

/** A promotion of 50 observations, whose outcome is event 101. */
async function comparePromotionOutcome(db: PgQueryable, executable: string) {
  const id = "promotion_of_many";
  const progress = { phase: "completed", completed: 50, total: 50, currentName: null, status: "promoted" };
  const result = { requested: 50, promoted: 49, skipped: 0, failed: 1, outcomes: [] };
  await db.query(
    `INSERT INTO catalog_source_observation_bulk_review_jobs
       (job_id, job_kind, status, payload, progress, result, event_context, created_at, completed_at, updated_at)
     VALUES ($1, 'promote', 'completed', $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb,
             $6::timestamptz, $7::timestamptz, $7::timestamptz)`,
    [
      id,
      JSON.stringify({ ...observation, action: "promote" }),
      JSON.stringify(progress),
      JSON.stringify(result),
      JSON.stringify(context),
      createdAt,
      updatedAt,
    ],
  );
  await db.query(
    `INSERT INTO catalog_source_observation_bulk_review_job_events (job_id, sequence, event_name, snapshot, created_at)
     SELECT $1, i, 'status', CASE WHEN i = 101 THEN $2::jsonb ELSE $3::jsonb END, $4::timestamptz
       FROM generate_series(1, 101) AS series(i)`,
    [
      id,
      JSON.stringify({ action: "promote", status: "completed", progress, result, errorMessage: null }),
      JSON.stringify({ action: "promote", status: "running", progress, result: null, errorMessage: null }),
      updatedAt,
    ],
  );
  const target = path + id + "/outcome";
  const statements = ["status", "lastEvent"] as const;
  const reads: Read[] = [];
  const replies: unknown[][] = [];
  const response = await mountBulkStatus({
    async query<Row>(sql: string, parameters?: readonly unknown[]) {
      const statement = statements[reads.length];
      if (!statement) throw new Error("Unexpected mounted outcome read.");
      const read = admitRead({ sql, parameters }, { statement, parameters: [id], count: 1 });
      reads.push(read);
      const stored = await db.query<Row>(read.sql, read.parameters);
      replies.push([...stored.rows]);
      return stored;
    },
  })
    .onError(errorHandler)
    .request(target);
  const body: unknown = await response.json();
  expect({ status: response.status, body }).toMatchObject({
    status: 200,
    body: {
      outcome: { outcomeId: id + ":101", eventSequence: 101, terminalState: "partial", promoted: 49, failed: 1 },
    },
  });
  const actual = native(executable, target, replies);
  expect({ status: actual.status, body: actual.body, reads: actual.reads }).toStrictEqual({ status: 200, body, reads });
}

it.skipIf(!config)(
  "reads the same stored bulk-job statuses and list pages through mounted Hono and Corten",
  async () => {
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
            const body = await compareStored(
              db,
              config.binary,
              path + encodeURIComponent(id),
              { statement: "status", parameters: [id], count: reads },
              status,
              Array.from({ length: reads }, () => (id === "absent" ? 0 : 1)),
            );
            if (status === 404) misses.push(body);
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
          }
          expect(misses).toStrictEqual(
            Array.from({ length: 2 }, () => ({ error: { code: "not_found", message: "Bulk job was not found." } })),
          );
          await compareLists(db, config.binary);
          // Keep failed-list nonmatching seeds out of the incumbent active and
          // history witnesses, while retaining one transaction and one DB run.
          await seedFailedCandidates(db);
          await compareFailedLists(db, config.binary);
          await compareCancelledStatus(db, config.binary);
          await comparePromotionOutcome(db, config.binary);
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
  },
);

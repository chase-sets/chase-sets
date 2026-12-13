import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import { bulkStatusProbePath, mountBulkStatus, observeBulkStatusFrame } from "./bulk-review-status-parity.test-support";
import { context, viewOnlyActor } from "./route-test-harness";

const binary = bulkStatusProbePath(process.env.CATALOG_OBSERVATION_BULK_LIST_PARITY_BINARY);
const path = "/source-observations/bulk-jobs/active";
const timestamp = "2026-12-01T04:04:02.987654Z";
const wireTimestamp = new Date(timestamp);
const common = {
  job_id: "job_fixture",
  status: "running",
  event_context: context,
  claim_owner_id: "internal-claim",
  progress: {},
  result: null,
  error_message: null,
  created_at: wireTimestamp,
  started_at: wireTimestamp,
  completed_at: null,
  updated_at: wireTimestamp,
};
const observation = {
  ...common,
  job_kind: "defer",
  payload: { action: "defer", scope: { expansionId: "fixture", provider: " feed " }, reason: "synthetic" },
};
const candidate = {
  ...common,
  job_kind: "merge-candidate-promote-application-v1",
  payload: { scopeRecordId: "scope_fixture", reason: null, promotionApplicationVersion: 1 },
};
const history = Array.from({ length: 51 }, (_, index) => ({
  ...candidate,
  job_id: index === 49 ? "job_49_🐉" : `job_${index}`,
  status: "completed",
  completed_at: wireTimestamp,
  completed_at_key: index === 49 ? timestamp : "2026-12-01T04:04:02.987655Z",
}));
const cursorFor = (...contents: readonly unknown[]) => Buffer.from(JSON.stringify(contents)).toString("base64url");
const firstBoundary = cursorFor(timestamp, "job_49_🐉");
const home = [context.tenantId, context.audit.forAccountId, context.audit.performedByUserId];
const allKinds = ["merge-candidate-promote-application-v1", "merge-candidate-promote", "merge-candidate-defer"];
const promotionKinds = ["merge-candidate-promote", "merge-candidate-promote-application-v1"];

function mount(rows: readonly Record<string, unknown>[], actor = viewOnlyActor) {
  const reads: { sql: string; parameters: readonly unknown[] }[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, parameters: readonly unknown[] = []) {
      if (reads.length !== 0) throw new Error("Expected at most one bounded read.");
      reads.push({ sql, parameters });
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    },
  };
  return { app: mountBulkStatus(db, actor), reads };
}

it("refuses missing integration-job permission before any list read", async () => {
  const mounted = mount([], { permissions: [] });
  expect((await mounted.app.request(path + "?status=completed")).status).toBe(403);
  expect(mounted.reads).toEqual([]);
});

type Scenario = {
  name: string;
  query: Record<string, string>;
  rows: Record<string, unknown>[];
  status: number;
  parameters?: readonly unknown[];
  code?: string;
  count?: number;
  total?: number;
  cursor?: string;
};

const cases: Scenario[] = [
  {
    name: "default observation mode filters three independent owner components after the bounded read",
    query: { scopeRecordId: " \uFEFF ", unrelated: "ignored" },
    rows: [
      observation,
      { ...observation, event_context: { ...context, tenantId: "other" } },
      { ...observation, event_context: { ...context, audit: { ...context.audit, forAccountId: "other" } } },
      { ...observation, event_context: { ...context, audit: { ...context.audit, performedByUserId: "other" } } },
    ],
    status: 200,
    parameters: [["promote", "reject", "defer", "reapply"]],
    count: 1,
    total: 1,
  },
  {
    name: "filtered active promotion includes both stored versions",
    query: { kind: " merge-candidate-promote ", scopeRecordId: " scope_fixture " },
    rows: [
      candidate,
      { ...candidate, job_kind: "merge-candidate-promote", payload: { scopeRecordId: "scope_fixture" } },
    ],
    status: 200,
    parameters: [promotionKinds, ["queued", "running"], "scope_fixture", ...home, 50],
    count: 2,
  },
  {
    name: "scope alone admits all candidate kinds with no observation total",
    query: { scopeRecordId: "scope_fixture" },
    rows: [],
    status: 200,
    parameters: [allKinds, ["queued", "running"], "scope_fixture", ...home, 50],
    count: 0,
  },
  {
    name: "completed history consumes 50 of 51 and writes the last displayed microsecond key",
    query: { status: "completed" },
    rows: history,
    status: 200,
    parameters: [allKinds, null, ...home, null, null, 51],
    count: 50,
    cursor: firstBoundary,
  },
  {
    name: "completed continuation accepts incumbent padded and decorated base64",
    query: { status: "completed", cursor: "!" + firstBoundary.replaceAll("-", "+").replaceAll("_", "/") + "==ignored" },
    rows: [history[50]!],
    status: 200,
    parameters: [allKinds, null, ...home, timestamp, "job_49_🐉", 51],
    count: 1,
  },
  {
    name: "completed cursor retains Node's low UTF-16 octet behavior",
    query: {
      status: "completed",
      cursor: String.fromCharCode(firstBoundary.charCodeAt(0) + 256) + firstBoundary.slice(1),
    },
    rows: [],
    status: 200,
    parameters: [allKinds, null, ...home, timestamp, "job_49_🐉", 51],
    count: 0,
  },
  {
    name: "completed cursor binds a lone surrogate as PostgreSQL UTF-8 replacement",
    query: { status: "completed", cursor: Buffer.from(`["${timestamp}","\\ud800"]`).toString("base64url") },
    rows: [],
    status: 200,
    parameters: [allKinds, null, ...home, timestamp, "\uFFFD", 51],
    count: 0,
  },
  {
    name: "active cursor and storage-only kind cannot change dispatch",
    query: { cursor: firstBoundary, kind: "merge-candidate-promote-application-v1" },
    rows: [],
    status: 400,
    code: "invalid_filter",
  },
  {
    name: "unsupported explicit active status does not read",
    query: { status: "active", scopeRecordId: "scope_fixture" },
    rows: [],
    status: 400,
    code: "invalid_filter",
  },
  {
    name: "malformed completed cursor never reaches the database",
    query: { status: "completed", cursor: cursorFor("2026-12-01T04:04:02.987Z", "job_fixture") },
    rows: [],
    status: 400,
    code: "invalid_cursor",
  },
  {
    name: "missing version discriminator cannot be interpreted as legacy",
    query: { status: "completed" },
    rows: [{ ...history[0], payload: { scopeRecordId: "scope_fixture" } }],
    status: 500,
    parameters: [allKinds, null, ...home, null, null, 51],
  },
];

it.skipIf(!binary).each(cases)("matches mounted list status, SQL, and body: $name", async (entry) => {
  if (!binary) throw new Error("Expected an exact local list probe.");
  const { app, reads } = mount(entry.rows);
  const response = await app.request(path + "?" + new URLSearchParams(entry.query));
  expect(response.status).toBe(entry.status);
  let body: unknown = null;
  let code: string | null = null;
  if (response.ok) {
    const page = (await response.json()) as { items: unknown[]; count: number; total?: number; cursor?: string };
    expect(page.count).toBe(entry.count);
    expect(page.items.length).toBe(entry.count);
    expect(page.total).toBe(entry.total);
    expect(page.cursor).toBe(entry.cursor);
    for (const item of page.items) {
      expect(item).not.toHaveProperty("eventContext");
      expect(item).not.toHaveProperty("claimOwnerId");
    }
    body = page;
  } else if (response.status === 400) {
    code = ((await response.json()) as { error: { code: string } }).error.code;
    expect(code).toBe(entry.code);
  }
  const wireReads = reads.map((read) => ({
    ...read,
    parameters: read.parameters.map((param) =>
      typeof param === "string" ? Buffer.from(param).toString("utf8") : param,
    ),
  }));
  expect(wireReads.map((read) => read.parameters)).toEqual(entry.parameters ? [entry.parameters] : []);
  expect(observeBulkStatusFrame(binary, { query: entry.query, rows: entry.rows })).toStrictEqual({
    reads: wireReads,
    status: entry.status,
    body,
    code,
  });
});

import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE } from "../source-observation-runtime-contracts";
import type { SourceObservationBulkJobReader } from "./bulk-review-job-routes";
import { bulkStatusProbePath, executeBulkProbe, mountBulkStatus } from "./bulk-review-status-parity.test-support";
import { context, viewOnlyActor } from "./route-test-harness";

const binary = bulkStatusProbePath(process.env.CATALOG_OBSERVATION_BULK_CORTEN_PARITY_BINARY);
const prefix = "/source-observations/bulk-jobs/";
const fullPrefix = "/api/catalog" + prefix;
const failedCandidatesPath = "/api/catalog/source-observations/merge-candidate-bulk-jobs/failed";
const spoofed = {
  "x-catalog-permission": "catalog.view",
  "x-tenant-id": "foreign",
  "x-account-id": "foreign",
  "x-user-id": "foreign",
};
const created = new Date("2026-12-01T04:04:02.987Z");
const observation = {
  job_id: "job/%+",
  job_kind: "promote",
  status: "running",
  payload: { action: "promote", scope: { provider: " fixture " }, reason: null },
  event_context: context,
  claim_owner_id: "not-on-wire",
  result: null,
  progress: { total: 2 },
  error_message: null,
  created_at: created,
  started_at: null,
  completed_at: null,
  updated_at: created,
};
const candidate = {
  ...observation,
  job_id: "job_candidate",
  job_kind: "merge-candidate-promote-application-v1",
  payload: { scopeRecordId: "scope_fixture", reason: null, promotionApplicationVersion: 1 },
};
const failedCandidate = {
  ...candidate,
  status: "failed",
  progress: { phase: "failed", completed: 1, total: 2, currentName: null, status: null },
  completed_at: created,
  error_message: "Fixture candidate failed.",
};
const failedLegacyCandidate = {
  ...failedCandidate,
  job_id: "job_old",
  job_kind: "merge-candidate-promote",
  payload: { scopeRecordId: "scope_fixture", reason: null },
};
const cancelledCandidate = {
  ...failedCandidate,
  job_id: "job_cancelled",
  progress: { phase: "cancelled", completed: 1, total: 3, currentName: null, status: null },
  error_message: OPERATOR_CANCELLED_MERGE_CANDIDATE_BULK_JOB_MESSAGE,
};
const foreign = {
  ...observation,
  event_context: { ...context, audit: { ...context.audit, forAccountId: "acc_other" } },
};
const outcomePath = "job%2F%25+/outcome";
const terminalAt = new Date("2026-12-01T05:04:02.987Z");
const event = (sequence: number | string, snapshot: unknown) => ({
  sequence,
  event_name: "status",
  snapshot,
  created_at: terminalAt,
});
const partialSnapshot = {
  action: "promote",
  status: "completed",
  progress: { total: 99 },
  result: {
    requested: 7,
    promoted: 2,
    skipped: 1,
    failed: 1,
    outcomes: [{ status: "promoted", observationId: "observation_fixture" }],
  },
  errorMessage: null,
};
type Scenario = {
  name: string;
  suffix: string;
  failedCandidates?: true;
  method?: string;
  permissions?: string[];
  anonymous?: boolean;
  replies: (Record<string, unknown>[] | null)[];
  status: number;
  outcome?: Record<string, unknown> | null;
};

const cases: Scenario[] = [
  { name: "anonymous with spoofed headers", suffix: "active", anonymous: true, replies: [], status: 401 },
  {
    name: "a write permission does not replace the explicit view permission",
    suffix: "job_candidate",
    permissions: ["catalog.manage"],
    replies: [],
    status: 403,
  },
  { name: "owned opaque ID", suffix: "job%2F%25+", replies: [[observation]], status: 200 },
  { name: "owned HEAD", suffix: "job%2F%25+", method: "HEAD", replies: [[observation]], status: 200 },
  { name: "two-stage versioned status", suffix: "job_candidate", replies: [[candidate], [candidate]], status: 200 },
  {
    name: "status of a candidate job an operator cancelled",
    suffix: "job_cancelled",
    replies: [[cancelledCandidate], [cancelledCandidate]],
    status: 200,
  },
  { name: "foreign status equals absent", suffix: "job%2F%25+", replies: [[foreign], [foreign]], status: 404 },
  { name: "absent status", suffix: "job_missing", replies: [[], []], status: 404 },
  { name: "failed first storage read never falls back", suffix: "job_candidate", replies: [null], status: 500 },
  { name: "encoded list literal", suffix: "%61ctive", replies: [[observation, foreign]], status: 200 },
  { name: "encoded percent is still a detail", suffix: "%2561ctive", replies: [[], []], status: 404 },
  {
    name: "first decoded list filter wins, unsigned owner hints are ignored",
    suffix: "active?scopeRecord%49d=scope_fixture&scopeRecordId=other&kind=merge-candidate-promote&tenantId=other",
    replies: [[candidate]],
    status: 200,
  },
  {
    name: "malformed percent run stays intact and literal plus is decoded only in the query",
    suffix: "active?scopeRecordId=x%41%FF%42+tail",
    replies: [[]],
    status: 200,
  },
  {
    name: "completed list uses its six-digit cursor on the mounted route",
    suffix:
      "active?status=completed&cursor=" +
      Buffer.from(JSON.stringify(["2026-12-01T04:04:02.987654Z", "job_49"])).toString("base64url"),
    replies: [[{ ...candidate, status: "completed", completed_at: created }]],
    status: 200,
  },
  {
    name: "invalid active cursor HEAD is bodyless",
    suffix: "active?cursor=garbage",
    method: "HEAD",
    replies: [],
    status: 400,
  },
  {
    name: "invalid completed cursor stays local",
    suffix: "active?status=completed&cursor=wrong",
    replies: [],
    status: 400,
  },
  { name: "outcome permission precedes storage", suffix: outcomePath, permissions: [], replies: [], status: 403 },
  { name: "anonymous outcome reads no storage", suffix: outcomePath, anonymous: true, replies: [], status: 401 },
  { name: "absent outcome never reads events", suffix: outcomePath, replies: [[]], status: 404 },
  { name: "foreign outcome never reads events", suffix: outcomePath, replies: [[foreign]], status: 404 },
  {
    name: "Merge Candidate outcome never falls back",
    suffix: "job_candidate/outcome",
    replies: [[candidate]],
    status: 404,
  },
  {
    name: "outcome admission uses the decoded action, not the storage job kind",
    suffix: outcomePath,
    replies: [[{ ...observation, payload: { ...observation.payload, action: "reject" } }]],
    status: 404,
  },
  {
    name: "active is an opaque outcome ID and a job without events is pending",
    suffix: "active/outcome",
    replies: [[{ ...observation, job_id: "active" }], []],
    status: 202,
    outcome: null,
  },
  {
    name: "a last event that is not terminal remains pending even if the job row is terminal",
    suffix: outcomePath,
    replies: [[{ ...observation, status: "completed" }], [event(101, { ...partialSnapshot, status: "running" })]],
    status: 202,
    outcome: null,
  },
  {
    name: "a last event of another action has no promotion outcome",
    suffix: outcomePath,
    replies: [[observation], [event(3, { ...partialSnapshot, action: "reject" })]],
    status: 202,
    outcome: null,
  },
  {
    name: "the outcome comes from the last stored event, not from the job row",
    suffix: outcomePath,
    replies: [[observation], [event("4001", JSON.stringify(partialSnapshot))]],
    status: 200,
    outcome: {
      outcomeId: "job/%+:4001",
      jobId: "job/%+",
      eventSequence: 4001,
      terminalState: "partial",
      requested: 7,
      promoted: 2,
      skipped: 1,
      failed: 1,
      outcomes: partialSnapshot.result.outcomes,
      errorMessage: null,
      recordedAt: terminalAt.toISOString(),
    },
  },
  {
    name: "failed snapshot infers failures from unaccounted work",
    suffix: outcomePath,
    replies: [[observation], [event(1, { ...partialSnapshot, status: "failed", errorMessage: "fixture failure" })]],
    status: 200,
    outcome: { terminalState: "failed", failed: 4, errorMessage: "fixture failure" },
  },
  {
    name: "old completed snapshot without promotion counters falls back to progress",
    suffix: outcomePath,
    replies: [[observation], [event(1, { action: "promote", status: "completed", progress: { total: 3 } })]],
    status: 200,
    outcome: { terminalState: "failed", requested: 3, promoted: 0, skipped: 0, failed: 3, outcomes: [] },
  },
  {
    name: "outcome HEAD reads the same snapshot and suppresses the body",
    suffix: outcomePath,
    method: "HEAD",
    replies: [[observation], [event(1, partialSnapshot)]],
    status: 200,
  },
  {
    name: "a last event with bad JSON fails",
    suffix: outcomePath,
    replies: [[observation], [event(2, "{")]],
    status: 500,
  },
  {
    name: "event read failure is sanitized without retry",
    suffix: outcomePath,
    replies: [[observation], null],
    status: 500,
  },
  {
    name: "failed list preserves order, owner and first scope value and ignores other list filters",
    failedCandidates: true,
    suffix: "?scopeRecordId=+scope_fixture+&scopeRecordId=foreign&kind=invalid&status=completed&tenantId=foreign",
    replies: [[failedCandidate, failedLegacyCandidate]],
    status: 200,
  },
  {
    name: "failed list tells an operator's cancel from a failure",
    failedCandidates: true,
    suffix: "?scopeRecordId=scope_fixture",
    replies: [[cancelledCandidate, failedCandidate]],
    status: 200,
  },
  {
    name: "failed list accepts an encoded scope key and returns an empty envelope",
    failedCandidates: true,
    suffix: "?scopeRecord%49d=scope_fixture",
    replies: [[]],
    status: 200,
  },
  {
    name: "failed list reads an encoded scope key before a later literal one",
    failedCandidates: true,
    suffix: "?scopeRecord%49d=scope_fixture&scopeRecordId=foreign",
    replies: [[]],
    status: 200,
  },
  {
    name: "failed list reads an encoded scope key before a later bare one",
    failedCandidates: true,
    suffix: "?scopeRecord%49d=scope_fixture&scopeRecordId",
    replies: [[]],
    status: 200,
  },
  {
    name: "failed list does not substitute a later encoded scope for a bare literal key",
    failedCandidates: true,
    suffix: "?scopeRecordId&scopeRecord%49d=scope_fixture",
    replies: [],
    status: 400,
  },
  {
    name: "failed list HEAD reads the same scoped query without a body",
    failedCandidates: true,
    suffix: "?scopeRecordId=scope_fixture",
    method: "HEAD",
    replies: [[failedCandidate]],
    status: 200,
  },
  { name: "failed list refuses absent scope before SQL", failedCandidates: true, suffix: "", replies: [], status: 400 },
  {
    name: "failed list refuses blank first scope without falling through to the second",
    failedCandidates: true,
    suffix: "?scopeRecordId=%EF%BB%BF+&scopeRecordId=scope_fixture",
    replies: [],
    status: 400,
  },
  {
    name: "failed list refuses anonymous spoofing before scope or SQL",
    failedCandidates: true,
    suffix: "",
    anonymous: true,
    replies: [],
    status: 401,
  },
  {
    name: "failed list refuses the write permission alone before SQL",
    failedCandidates: true,
    suffix: "?scopeRecordId=scope_fixture",
    permissions: ["catalog.manage"],
    replies: [],
    status: 403,
  },
  {
    name: "failed list sanitizes a read error without retry",
    failedCandidates: true,
    suffix: "?scopeRecordId=scope_fixture",
    replies: [null],
    status: 500,
  },
  {
    name: "failed list rejects a legacy job with a version-1 discriminator",
    failedCandidates: true,
    suffix: "?scopeRecordId=scope_fixture",
    replies: [[{ ...failedLegacyCandidate, payload: failedCandidate.payload }]],
    status: 500,
  },
];

type ReaderResult = Awaited<ReturnType<SourceObservationBulkJobReader>>;
const catalogMount = (...arguments_: Parameters<typeof mountBulkStatus>) =>
  new Hono().route("/api/catalog", mountBulkStatus(...arguments_)).onError(errorHandler);

async function withQuietErrorLog(request: () => Response | Promise<Response>) {
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    return await request();
  } finally {
    logged.mockRestore();
  }
}

it.skipIf(!binary).each(cases)("selects the Rust read and restores the mounted Hono response: $name", async (entry) => {
  if (!binary) throw new Error("Expected an exact local Corten probe.");
  const reads: { sql: string; parameters: readonly unknown[] }[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, parameters: readonly unknown[] = []) {
      const n = reads.push({ sql, parameters }) - 1;
      const rows = entry.replies[n];
      if (!rows) throw new Error("Synthetic read failure.");
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    },
  };
  const actor = entry.anonymous ? null : { ...viewOnlyActor, permissions: entry.permissions ?? ["catalog.view"] };
  const method = entry.method ?? "GET";
  const path = (entry.failedCandidates ? failedCandidatesPath : fullPrefix) + entry.suffix;
  const original = await withQuietErrorLog(() => catalogMount(db, actor).request(path, { method, headers: spoofed }));
  expect(original.status).toBe(entry.status);
  expect(reads).toHaveLength(entry.replies.length);
  if (entry.failedCandidates && reads.length > 0) {
    expect(reads[0]?.sql).toContain("ORDER BY created_at DESC, job_id DESC");
    expect(reads[0]?.parameters).toStrictEqual([
      ["merge-candidate-promote-application-v1", "merge-candidate-promote", "merge-candidate-defer"],
      ["failed"],
      "scope_fixture",
      context.tenantId,
      context.audit.forAccountId,
      context.audit.performedByUserId,
      50,
    ]);
  }
  const wireBody = await original.text();
  if (entry.outcome === null) expect(JSON.parse(wireBody)).toStrictEqual({ outcome: null });
  else if (entry.outcome !== undefined) expect(JSON.parse(wireBody)).toMatchObject({ outcome: entry.outcome });
  const actual = executeBulkProbe(binary, {
    path,
    method,
    owner: entry.anonymous ? null : context,
    permissions: entry.permissions ?? ["catalog.view"],
    replies: entry.replies,
  });
  expect(original.headers.get("content-type")?.split(";")[0]).toBe("application/json");
  expect(actual).toStrictEqual({
    status: original.status,
    media: "application/json",
    cache: "private, no-cache",
    body: wireBody ? JSON.parse(wireBody) : null,
    empty: method === "HEAD",
    reads,
  });

  const legacyRead = vi.fn(async () => {
    throw new Error("Selected request must not read incumbent storage.");
  });
  const reader = vi.fn<SourceObservationBulkJobReader>(async (read) => {
    const selected = executeBulkProbe(binary, {
      path: read.target,
      method: read.method,
      owner: read.owner,
      permissions: ["catalog.view"],
      replies: entry.replies,
    });
    expect(selected).toStrictEqual(actual);
    return selected as ReaderResult;
  });
  const selected = await catalogMount({ query: legacyRead }, actor, reader).request(path, { method, headers: spoofed });
  expect(selected.status).toBe(original.status);
  expect(selected.headers.get("content-type")).toBe(original.headers.get("content-type"));
  if (method === "HEAD") expect(await selected.text()).toBe("");
  else expect(await selected.json()).toStrictEqual(JSON.parse(wireBody));
  expect(legacyRead).not.toHaveBeenCalled();
  if (entry.status === 401 || entry.status === 403) {
    expect(reader).not.toHaveBeenCalled();
  } else {
    expect(reader).toHaveBeenCalledExactlyOnceWith({ target: path, method, owner: context });
  }

  reads.length = 0;
  const restored = await withQuietErrorLog(() => catalogMount(db, actor).request(path, { method, headers: spoofed }));
  expect(restored.status).toBe(original.status);
  expect(await restored.text()).toBe(wireBody);
  expect(reads).toStrictEqual((actual as { reads: typeof reads }).reads);
});

const replayPath = fullPrefix + "job%2F%25+/events";
const terminalJob = { ...observation, status: "completed", completed_at: terminalAt };
function replayEvent(sequence: number, status: string, encoded = false) {
  const snapshot = {
    jobId: observation.job_id,
    status,
    action: "promote",
    progress: { total: 2, completed: sequence },
    reason: "persisted",
    result: status === "failed" ? { requested: 2, promoted: 1, failed: 1 } : null,
  };
  return event(sequence, encoded ? JSON.stringify(snapshot) : snapshot);
}

function parseReplay(text: string) {
  if (!text) return [];
  expect(text.endsWith("\n\n")).toBe(true);
  return text
    .slice(0, -2)
    .split("\n\n")
    .map((frame) => {
      const [, id, name, data] = /^id: (\d+)\nevent: ([^\n]+)\ndata: ([^\n]+)$/u.exec(frame) ?? [];
      if (!id || !name || !data) throw new Error("Expected one Catalog SSE frame.");
      return { sequence: Number(id), name, data: JSON.parse(data) as unknown };
    });
}

const replayCases = [
  {
    name: "last event header wins and stops at the first terminal snapshot",
    query: "cursor=5",
    header: "observation:4",
    replies: [[terminalJob], [replayEvent(5, "failed", true), replayEvent(6, "completed")]],
    after: [4],
    expectedIds: [5],
  },
  {
    name: "first decoded query cursor is used",
    query: "cur%73or=3&cursor=5",
    replies: [[terminalJob], [replayEvent(4, "running"), replayEvent(5, "failed")]],
    after: [3],
    expectedIds: [4, 5],
  },
  {
    name: "invalid nonempty header restarts instead of using the query",
    query: "cursor=5",
    header: "invalid",
    replies: [[terminalJob], [replayEvent(3, "running"), replayEvent(5, "failed")]],
    after: [0],
    expectedIds: [3, 5],
  },
  {
    name: "already consumed terminal history closes without a frame",
    query: "cursor=5",
    replies: [[terminalJob], [], [terminalJob]],
    after: [5],
    expectedIds: [],
  },
  {
    name: "backpressure uses the current snapshot at the end of the page",
    query: "",
    replies: [
      [terminalJob],
      Array.from({ length: 100 }, (_, n) => replayEvent(n + 1, "running")),
      Array.from({ length: 100 }, (_, n) => replayEvent(n + 101, "running")),
      Array.from({ length: 54 }, (_, n) => replayEvent(n + 201, "running")),
      [terminalJob],
    ],
    after: [0, 100, 200],
    expectedIds: [...Array.from({ length: 250 }, (_, n) => n + 1), 254],
    sync: true,
  },
];

type ReplayRead = { sql: string; parameters: readonly unknown[] };
type ReplayWire = {
  status: number;
  media: string | null;
  cache: string | null;
  connection: string | null;
  body: string;
  reads: ReplayRead[];
};

function recordedReplies(replies: readonly (readonly Record<string, unknown>[])[], reads: ReplayRead[]): PgQueryable {
  return {
    async query<Row>(sql: string, parameters: readonly unknown[] = []) {
      const rows = replies[reads.push({ sql, parameters }) - 1];
      if (!rows) throw new Error("Unexpected Catalog replay read.");
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    },
  };
}

function sameReplayReads(rust: readonly ReplayRead[], hono: readonly ReplayRead[]) {
  const tokens = (reads: readonly ReplayRead[]) =>
    reads.map(({ sql, parameters }) => ({ sql: sql.trim().split(/\s+/u), parameters }));
  expect(tokens(rust)).toStrictEqual(tokens(hono));
}

async function incumbentReplay(entry: (typeof replayCases)[number]) {
  const path = entry.query ? replayPath + "?" + entry.query : replayPath;
  const headers = { ...spoofed, ...(entry.header ? { "last-event-id": entry.header } : {}) };
  const reads: ReplayRead[] = [];
  const original = await catalogMount(recordedReplies(entry.replies, reads)).request(path, { headers });
  const expectedFrames = parseReplay(await original.text());
  expect(original.status).toBe(200);
  expect(expectedFrames.map(({ sequence }) => sequence)).toStrictEqual(entry.expectedIds);
  if (entry.sync) {
    expect(expectedFrames.at(-1)).toMatchObject({
      name: "sync.required",
      data: { kind: "sync.required", reason: "replay-backpressure", snapshot: { status: "completed" } },
    });
  }
  expect(original.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  expect(original.headers.get("cache-control")).toBe("no-store");
  expect(reads).toHaveLength(entry.replies.length);
  expect(reads.filter(({ parameters }) => parameters.length === 2).map(({ parameters }) => parameters)).toStrictEqual(
    entry.after.map((sequence) => [observation.job_id, sequence]),
  );
  return { path, original, expectedFrames, reads };
}

it.each(replayCases)("mounts Catalog replay from raw Hono rows: $name", async (entry) => {
  await incumbentReplay(entry);
});

it.skipIf(!binary).each(replayCases)("matches mounted Catalog replay in Corten: $name", async (entry) => {
  if (!binary) throw new Error("Expected an exact local Corten probe.");
  const { path, original, expectedFrames, reads } = await incumbentReplay(entry);
  const actual = executeBulkProbe(binary, {
    mode: "events",
    method: "GET",
    path,
    owner: context,
    permissions: ["catalog.view"],
    lastEventId: entry.header,
    replies: entry.replies,
  }) as ReplayWire;
  expect(actual.status).toBe(original.status);
  expect(actual.media).toBe(original.headers.get("content-type"));
  expect(actual.cache).toBe(original.headers.get("cache-control"));
  expect(actual.connection).toBe(original.headers.get("connection"));
  expect(parseReplay(actual.body)).toStrictEqual(expectedFrames);
  sameReplayReads(actual.reads, reads);
});

const replayRefusals = [
  { name: "anonymous with spoofed headers", status: 401, permissions: [], anonymous: true, replies: [] },
  { name: "manage-only permission", status: 403, permissions: ["catalog.manage"], replies: [] },
  { name: "absent", status: 404, replies: [[]] },
  { name: "foreign", status: 404, replies: [[foreign]] },
  { name: "Merge Candidate family", status: 404, replies: [[{ ...candidate, job_id: observation.job_id }]] },
];

async function incumbentRefusal(entry: (typeof replayRefusals)[number]) {
  const reads: ReplayRead[] = [];
  const permissions = entry.permissions ?? ["catalog.view"];
  const actor = entry.anonymous ? null : { ...viewOnlyActor, permissions };
  const original = await catalogMount(recordedReplies(entry.replies, reads), actor).request(replayPath, {
    headers: spoofed,
  });
  expect(original.status).toBe(entry.status);
  expect(reads).toHaveLength(entry.replies.length);
  expect(reads.every(({ parameters }) => parameters.length === 1)).toBe(true);
  return { original, permissions, reads };
}

it.each(replayRefusals)("refuses Catalog history in Hono: $name", async (entry) => {
  await incumbentRefusal(entry);
});

it.skipIf(!binary).each(replayRefusals)("matches Catalog history refusals in Corten: $name", async (entry) => {
  if (!binary) throw new Error("Expected an exact local Corten probe.");
  const { original, permissions, reads } = await incumbentRefusal(entry);
  const actual = executeBulkProbe(binary, {
    mode: "events",
    method: "GET",
    path: replayPath,
    owner: entry.anonymous ? null : context,
    permissions,
    replies: entry.replies,
  }) as ReplayWire;
  expect(actual.status).toBe(original.status);
  expect(actual.media?.split(";")[0]).toBe("application/json");
  expect(JSON.parse(actual.body)).toStrictEqual(await original.json());
  sameReplayReads(actual.reads, reads);
});

it("does not fall back to the old reader if the selected transport fails", async () => {
  const reader = vi.fn<SourceObservationBulkJobReader>(async () => {
    throw new Error("Selected transport failed.");
  });
  const incumbent = vi.fn(async () => {
    throw new Error("Incumbent must not run.");
  });
  const response = await withQuietErrorLog(() =>
    catalogMount({ query: incumbent }, viewOnlyActor, reader).request(fullPrefix + outcomePath),
  );
  expect(reader).toHaveBeenCalledOnce();
  expect(incumbent).not.toHaveBeenCalled();
  expect(response.status).toBe(500);
  expect(await response.json()).toStrictEqual({ error: { code: "internal_error", message: "Internal server error." } });
});

it("leaves the neighboring event route and non-read methods outside selection", async () => {
  const reader = vi.fn<SourceObservationBulkJobReader>();
  const incumbent = vi.fn(async () => ({ rows: [], rowCount: 0 }));
  const app = catalogMount({ query: incumbent }, viewOnlyActor, reader);
  const events = await app.request(fullPrefix + "job_missing/events");
  expect(events.status).toBe(404);
  expect(await events.json()).toStrictEqual({ error: { code: "not_found", message: "Bulk job was not found." } });
  expect(incumbent).toHaveBeenCalledOnce();
  const unsupported = await app.request(fullPrefix + "active", { method: "POST" });
  expect(unsupported.status).toBe(404);
  expect(incumbent).toHaveBeenCalledOnce();
  expect(reader).not.toHaveBeenCalled();
});

it.skipIf(!binary)("does not install writes or the incumbent event stream", () => {
  if (!binary) throw new Error("Expected an exact local Corten probe.");
  for (const [method, suffix, status] of [
    // The pinned detached router answers 501 for an uninstalled HTTP method.
    // A future serving selector must leave unsupported methods on the host.
    ["POST", "active", 501],
    ["GET", "job_candidate/events", 404],
  ] as const) {
    expect(
      executeBulkProbe(binary, {
        path: "/api/catalog" + prefix + suffix,
        method,
        owner: context,
        permissions: ["catalog.view", "catalog.manage"],
        replies: [],
      }),
    ).toMatchObject({ status, reads: [] });
  }
});

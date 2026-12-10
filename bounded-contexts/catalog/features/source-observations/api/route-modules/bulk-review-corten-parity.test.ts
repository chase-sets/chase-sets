import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { expect, it, vi } from "vitest";
import { bulkStatusProbePath, mountBulkStatus } from "./bulk-review-status-parity.test-support";
import { context, viewOnlyActor } from "./route-test-harness";
import { execFileSync } from "node:child_process";

const binary = bulkStatusProbePath(process.env.CATALOG_OBSERVATION_BULK_CORTEN_PARITY_BINARY);
const prefix = "/source-observations/bulk-jobs/";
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
const foreign = {
  ...observation,
  event_context: { ...context, audit: { ...context.audit, forAccountId: "acc_other" } },
};
type Scenario = {
  name: string;
  suffix: string;
  method?: string;
  permissions?: string[];
  anonymous?: boolean;
  replies: (Record<string, unknown>[] | null)[];
  status: number;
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
];

function nativeWire(executable: string, frame: unknown): unknown {
  return JSON.parse(
    execFileSync(executable, [], {
      env: {},
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 128 * 1024,
      input: JSON.stringify(frame),
    }),
  );
}

it.skipIf(!binary).each(cases)("matches the actual mounted Hono response: $name", async (entry) => {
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
  const incumbent = mountBulkStatus(db, actor).onError(errorHandler);
  const method = entry.method ?? "GET";
  const path = prefix + entry.suffix;
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const original = await incumbent
    .request(path, { method, headers: { "x-catalog-permission": "catalog.view", "x-tenant-id": "foreign" } })
    .finally(() => logged.mockRestore());
  expect(original.status).toBe(entry.status);
  expect(reads).toHaveLength(entry.replies.length);
  const wireBody = await original.text();
  const actual = nativeWire(binary, {
    path: "/api/catalog" + path,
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
});

it.skipIf(!binary)("does not install writes or the incumbent outcome read", () => {
  if (!binary) throw new Error("Expected an exact local Corten probe.");
  for (const [method, suffix, status] of [
    // The pinned detached router answers 501 for an uninstalled HTTP method.
    // A future serving selector must leave unsupported methods on the host.
    ["POST", "active", 501],
    ["GET", "job_candidate/outcome", 404],
  ] as const) {
    expect(
      nativeWire(binary, {
        path: "/api/catalog" + prefix + suffix,
        method,
        owner: context,
        permissions: ["catalog.view", "catalog.manage"],
        replies: [],
      }),
    ).toMatchObject({ status, reads: [] });
  }
});

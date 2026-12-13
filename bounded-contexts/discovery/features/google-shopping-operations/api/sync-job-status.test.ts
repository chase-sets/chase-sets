import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { DiscoveryApiEnv } from "../../../api";
import { createGoogleShoppingSyncRoutes } from "./route";
import { createGoogleShoppingSyncRuntime } from "./sync-job";
import fixture from "./test-support/sync-job-status-fixture.json";

const mount = "/api/marketplace/google-shopping";
const actor = {
  sessionId: "ses_fixture",
  tenantId: "tnt_fixture",
  userId: "usr_fixture",
  accountId: "acc_fixture",
  membershipId: "mem_fixture",
  roleKey: "platform-admin",
  permissions: ["google-shopping.manage"],
} satisfies NonNullable<DiscoveryApiEnv["Variables"]["actor"]>;
const context = {
  tenantId: "tnt_fixture" as never,
  audit: { performedByUserId: "usr_fixture" as never, forAccountId: "acc_fixture" as never },
} satisfies NonNullable<DiscoveryApiEnv["Variables"]["context"]>;

type Snapshot = (typeof fixture.cases)[number];
function storedJob(snapshot: Snapshot) {
  const asDate = (value: string | null) => (value === null ? null : new Date(value));
  return {
    job_id: snapshot.jobId,
    job_kind: snapshot.jobKind,
    status: snapshot.status,
    // Node-postgres normally decodes JSONB. The store also accepts serialized JSON.
    progress: snapshot.result === null ? snapshot.progress : JSON.stringify(snapshot.progress),
    result: snapshot.result === null ? null : JSON.stringify(snapshot.result),
    error_message: snapshot.errorMessage,
    created_at: asDate(snapshot.createdAt),
    started_at: asDate(snapshot.startedAt),
    completed_at: asDate(snapshot.completedAt),
    updated_at: asDate(snapshot.updatedAt),
    payload: { requestedByUserId: "usr_not_in_snapshot", requestedForAccountId: "acc_not_in_snapshot" },
    event_context: { audit: { forAccountId: "acc_not_in_snapshot" } },
    claim_owner_id: "worker_not_in_snapshot",
    claimed_until: new Date("2026-06-03T13:00:00.000Z"),
    attempt_count: 4,
    next_eligible_at: new Date("2026-06-03T14:00:00.000Z"),
  };
}

function harness(snapshot?: Snapshot, access: "authorized" | "anonymous" | "forbidden" | "no-context" = "authorized") {
  const reads: (readonly unknown[])[] = [];
  // Exercise the real job store, row mapper and Hono route without connecting to a database.
  const db: PgQueryable = {
    async query<Row>(sql: string, params: readonly unknown[] = []) {
      expect(sql).toMatch(/^SELECT\b[\s\S]+\bFROM discovery_google_shopping_sync_jobs\s+WHERE job_id = \$1$/);
      reads.push(params);
      const rows = snapshot && params[0] === snapshot.jobId ? [storedJob(snapshot)] : [];
      return { rows: rows as Row[], rowCount: rows.length };
    },
  };
  const app = new Hono<DiscoveryApiEnv>();
  app.use("*", async (c, next) => {
    if (access !== "anonymous") c.set("actor", access === "forbidden" ? { ...actor, permissions: [] } : actor);
    if (access !== "no-context") c.set("context", context);
    await next();
  });
  app.route(mount, createGoogleShoppingSyncRoutes(createGoogleShoppingSyncRuntime({ db })));
  return { reads, get: (jobId: string) => app.request(mount + "/sync-jobs/" + encodeURIComponent(jobId)) };
}

describe("Discovery Google Shopping job status contract", () => {
  it.each(fixture.cases)("reads the exact $status snapshot without exposing storage fields", async (snapshot) => {
    const { reads, get } = harness(snapshot);
    const response = await get(snapshot.jobId);
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual(snapshot);
    expect(reads).toEqual([[snapshot.jobId]]);
  });

  it("does not substitute another job for an absent ID", async () => {
    const { reads, get } = harness(fixture.cases[0]);
    const response = await get("job_missing");
    expect(response.status).toBe(404);
    expect(await response.json()).toStrictEqual({ error: { code: "not_found", message: expect.any(String) } });
    expect(reads).toEqual([["job_missing"]]);
  });

  it.each([
    ["anonymous", 401, "authentication_required"],
    ["forbidden", 403, "authorization_forbidden"],
    ["no-context", 401, "authentication_required"],
  ] as const)("refuses %s before reading the store", async (access, status, code) => {
    const snapshot = fixture.cases[0]!;
    const { reads, get } = harness(snapshot, access);
    const response = await get(snapshot.jobId);
    expect(response.status).toBe(status);
    expect(await response.json()).toStrictEqual({ error: { code, message: expect.any(String) } });
    expect(reads).toEqual([]);
  });
});

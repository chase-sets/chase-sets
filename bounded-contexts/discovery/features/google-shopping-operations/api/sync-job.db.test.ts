import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  admitPostgresClientConnection,
  createPgPool,
  withPgTransaction,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { DiscoveryApiEnv } from "../../../api";
import { module as discoveryModule } from "../../../index";
import {
  readRustDiagnosticsSnapshot,
  readRustFeedRows,
  readRustMaintenancePreview,
  readRustShoppingJobStatus,
} from "../read-model/feed-rows-parity.test-support";
import diagnosticsFixture from "./diagnostics-snapshot-fixture.json";
import maintenanceFixture from "./maintenance-preview-fixture.json";
import { createGoogleShoppingSyncRoutes } from "./route";
import {
  createGoogleShoppingSyncRuntime,
  type GoogleShoppingFeedRowFilter,
  type GoogleShoppingSyncServices,
} from "./sync-job";
import jobStatusFixture from "./test-support/sync-job-status-fixture.json";

const now = "2026-06-03T12:00:00.000Z";
const parityBinary = process.env.DISCOVERY_FEED_ROWS_PARITY_BINARY;
const parityMarker = process.env.DISCOVERY_FEED_ROWS_PARITY_MARKER;
const diagnosticsBinary = process.env.DISCOVERY_DIAGNOSTICS_SNAPSHOT_PARITY_BINARY;
const maintenanceBinary = process.env.DISCOVERY_MAINTENANCE_PREVIEW_PARITY_BINARY;
const jobStatusBinary = process.env.DISCOVERY_SHOPPING_JOB_STATUS_PARITY_BINARY;
let pool: PgTransactionalPool;

describe("Google Shopping feed row list database query", () => {
  beforeAll(async () => {
    const baseUrl = process.env.TEST_DATABASE_URL;
    if (!baseUrl) throw new Error("TEST_DATABASE_URL is required for the Google Shopping feed row DB tests.");
    const binaries = [parityBinary, diagnosticsBinary, maintenanceBinary, jobStatusBinary].filter(
      (binary) => binary !== undefined,
    );
    if (binaries.length !== 0 || parityMarker !== undefined) await requireFeedRowParityTarget(baseUrl, binaries);
    const urls = createMultiContextTestDatabaseUrls(baseUrl, ["discovery"], "google_shopping_list");
    await ensureMultiContextTestDatabases(baseUrl, urls);
    const pools = createMultiContextTestPools(urls);
    pool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, pool);
  }, 120_000);

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  beforeEach(async () => {
    await pool.query("DELETE FROM discovery_google_shopping_feed_rows", []);
    await pool.query("DELETE FROM discovery_market_listings", []);
    await pool.query("DELETE FROM discovery_item_detail_pages", []);
  });

  it("counts triple overlap, eligible failed-only and disapproved-only once each, independently of the page", async () => {
    await seedRow("triple", { eligibility: "excluded", sync: "failed", diagnostics: "disapproved" });
    await seedRow("failed", { sync: "failed" });
    await seedRow("disapproved", { diagnostics: "disapproved" });
    await seedRow("healthy");
    const runtime = createGoogleShoppingSyncRuntime({ db: pool });
    const all = await runtime.listFeedRows({ now });
    expect(all.summary).toMatchObject({
      totalRows: 4,
      eligibleRows: 3,
      excludedRows: 1,
      failedRows: 2,
      disapprovedRows: 2,
      attentionRows: 3,
    });
    expect(all.summary.excludedRows + all.summary.failedRows + all.summary.disapprovedRows).toBe(5);
    const page = await runtime.listFeedRows({ now, filter: "excluded", search: "triple", limit: 1 });
    expect(page.rows.map((row) => row.listingId)).toEqual(["triple"]);
    expect(page.summary).toEqual(all.summary);
  });

  it.each(["eligible", "excluded"] as const)("counts an all-%s feed and the empty feed", async (eligibility) => {
    const runtime = createGoogleShoppingSyncRuntime({ db: pool });
    const empty = await runtime.listFeedRows({ now });
    expect(Object.values(empty.summary)).toEqual(Array(10).fill(0));
    expect(empty.rows).toEqual([]);
    for (const id of ["a", "b", "c"]) await seedRow(id, { eligibility });
    const list = await runtime.listFeedRows({ now });
    expect(list.summary).toMatchObject({
      totalRows: 3,
      eligibleRows: eligibility === "eligible" ? 3 : 0,
      excludedRows: eligibility === "excluded" ? 3 : 0,
      attentionRows: eligibility === "excluded" ? 3 : 0,
    });
  });

  it("gets titles from local projections even when invalid-image rows have no export payload", async () => {
    for (const id of ["catalog", "listing", "neither", "catalog-only", "null-listing"]) {
      await seedRow(id, { eligibility: "excluded" });
    }
    await seedListing("catalog", "Competing listing title");
    await seedListing("listing", "Listing title");
    await seedListing("null-listing", null);
    await seedCatalog("catalog", "Catalog title");
    await seedCatalog("catalog-only", "Catalog without listing projection");
    const list = await createGoogleShoppingSyncRuntime({ db: pool }).listFeedRows({ now });
    expect(list.rows.map((row) => [row.listingId, row.title])).toEqual([
      ["catalog", "Catalog title"],
      ["catalog-only", "Catalog without listing projection"],
      ["listing", "Listing title"],
      ["neither", null],
      ["null-listing", null],
    ]);
    expect(
      list.rows.every((row) => row.payloadHash === null && row.exclusionReasons.includes("invalid-image-url")),
    ).toBe(true);
    expect(list.rows[0]?.canonicalUrl).toBe("https://marketplace.chasesets.test/listings/catalog");
    expect(list.rows[0]?.accountId).toBe("feed-account");
    expect(list.rows[0]?.productId).toBe("feed-product");
    expect(list.rows[0]?.updatedAt).toBe(now);
  });

  it("preserves literal search escaping, filtering, limit and row-id ordering across shared projection columns", async () => {
    for (const id of ["needle_%\\a", "needle_%\\b", "needleXXa", "other"]) {
      await seedRow(id, { eligibility: "excluded" });
      await seedListing(id, `Listing ${id}`);
      await seedCatalog(id, `Catalog ${id}`);
    }
    await seedRow("needle_%\\eligible");
    const runtime = createGoogleShoppingSyncRuntime({ db: pool });
    const input = { now, filter: "excluded" as const, search: "NEEDLE_%\\", limit: 1 };
    const page = await runtime.listFeedRows(input);
    expect(page.rows.map((row) => row.listingId)).toEqual(["needle_%\\a"]);
    const remaining = await runtime.listFeedRows({ ...input, limit: 10 });
    expect(remaining.rows.map((row) => row.listingId)).toEqual(["needle_%\\a", "needle_%\\b"]);
    expect(page.summary).toEqual(remaining.summary);
    expect(page.summary.totalRows).toBe(5);
  });

  it.each([
    ["all", ["a", "b", "c"]],
    ["failed", ["b", "a", "c"]],
    ["disapproved", ["c", "a", "b"]],
    ["pending-delete", ["c", "a", "b"]],
    ["stale", ["c", "a", "b"]],
    ["nearing-refresh", ["c", "a", "b"]],
    ["pending-diagnostics", ["c", "a", "b"]],
  ] satisfies [GoogleShoppingFeedRowFilter, string[]][])(
    "preserves %s ordering after title joins",
    async (filter, expected) => {
      for (const id of ["a", "b", "c"]) {
        await seedRow(id, {
          sync: "failed",
          diagnostics: filter === "pending-diagnostics" ? "pending" : "disapproved",
        });
        await seedListing(id, `Listing ${id}`);
        await seedCatalog(id, `Catalog ${id}`);
        await pool.query(
          `UPDATE discovery_google_shopping_feed_rows SET
        updated_at = $2::timestamptz, last_sync_attempted_at = $3::timestamptz,
        last_diagnostic_at = $4::timestamptz, last_submitted_at = '2026-01-01',
        last_submitted_payload_hash = 'old', payload_hash = 'new', tombstone_status = $5
        WHERE listing_id = $1`,
          [
            id,
            id === "c" ? "2026-06-01" : now,
            id === "b" ? now : null,
            id === "c" ? now : null,
            filter === "pending-delete" ? "deleted" : "live",
          ],
        );
      }
      const list = await createGoogleShoppingSyncRuntime({ db: pool }).listFeedRows({ now, filter, limit: 2 });
      expect(list.rows.map((row) => row.listingId)).toEqual(expected.slice(0, 2));
    },
  );

  describe.skipIf(parityBinary === undefined)("native feed-row parity through the mounted Hono route", () => {
    const filters = [
      "all",
      "eligible",
      "excluded",
      "failed",
      "disapproved",
      "pending-delete",
      "nearing-refresh",
      "stale",
      "pending-diagnostics",
    ] as const satisfies readonly GoogleShoppingFeedRowFilter[];
    const mixedCases = filters.flatMap((filter) => [
      { name: filter + " without search", filter, search: "", nonempty: true },
      { name: filter + " with literal search", filter, search: "LST_%", nonempty: true },
    ]);

    it.each(mixedCases)("$name", async ({ filter, search, nonempty }) => {
      await seedParityRows();
      await expectMountedParity(filter, search, nonempty);
    });

    it("preserves global counts when the matching page is empty", async () => {
      await seedParityRows();
      await expectMountedParity("all", "MISSING_%", false);
    });

    it("preserves the zero summary and empty page for an empty projection", async () => {
      await expectMountedParity("all", "", false, 0);
    });
  });

  describe.skipIf(diagnosticsBinary === undefined)("native diagnostics parity through the mounted Hono route", () => {
    it("matches the full snapshot and excludes deleted and never-submitted rows", async () => {
      await seedDiagnosticsSnapshot();
      const body = await expectDiagnosticsParity("?limit=50.9&limit=1", 50);
      const byListing = new Map(diagnosticsFixture.expected.rows.map((row) => [row.listingId, row]));
      const order = ["lst_rejected", "lst_legacy", "lst_waiting", "lst_warning"];
      expect(body).toStrictEqual({
        ...diagnosticsFixture.expected,
        rows: order.map((id) => byListing.get(id)),
      });
    });

    it("orders a null diagnostic date at the epoch, ahead of an older actual date", async () => {
      await seedDiagnosticsSnapshot();
      await seedRow("historical", { diagnostics: "approved" });
      await pool.query(
        "UPDATE discovery_google_shopping_feed_rows " +
          "SET last_submitted_payload_hash = 'old', last_diagnostic_at = $1 WHERE listing_id = 'historical'",
        ["1969-12-31T23:59:59.999Z"],
      );

      const body = await expectDiagnosticsParity("?limit=5", 5);
      expect(body).toMatchObject({
        totals: { rows: 5, approved: 1 },
        rows: [
          { listingId: "lst_rejected" },
          { listingId: "lst_legacy", lastDiagnosticAt: null },
          { listingId: "lst_waiting", lastDiagnosticAt: null },
          { listingId: "lst_warning", lastDiagnosticAt: null },
          { listingId: "historical", lastDiagnosticAt: "1969-12-31T23:59:59.999Z" },
        ],
      });
    });

    it("applies the page limit before computing launch evidence", async () => {
      await seedDiagnosticsSnapshot();
      const body = await expectDiagnosticsParity("?limit=0.5", 1);
      expect(body).toMatchObject({
        totals: { rows: 1, disapproved: 1, approvedWithIssues: 0, unknown: 0, pending: 0 },
        activeIssueSeverityCounts: { DISAPPROVED: 1, WARNING: 1 },
        unknownIssueCodeCount: 1,
        launchImpact: { p0: true, p1: true },
        rows: [{ listingId: "lst_rejected" }],
      });
    });

    it("preserves the default limit and empty wire shape", async () => {
      const body = await expectDiagnosticsParity("", 100);
      expect(body).toStrictEqual({
        generatedAt: diagnosticsFixture.now,
        totals: { rows: 0, disapproved: 0, pending: 0, approved: 0, approvedWithIssues: 0, unknown: 0 },
        activeIssueSeverityCounts: {},
        unknownIssueCodeCount: 0,
        launchImpact: { p0: false, p1: false, reasons: [] },
        rows: [],
      });
    });
  });

  describe.skipIf(maintenanceBinary === undefined)(
    "native maintenance preview parity through the mounted Hono route",
    () => {
      it.each(maintenanceFixture.cases)("$name", async (fixture) => {
        if (maintenanceBinary === undefined) throw new Error("Maintenance preview parity fixture was not activated.");
        const executable = maintenanceBinary;
        await seedMaintenancePreview();
        await withPgTransaction(
          pool,
          async (db) => {
            await db.query("SET TRANSACTION READ ONLY");
            await db.query("SET LOCAL statement_timeout = '2s'");
            const runtime = createGoogleShoppingSyncRuntime({ db });
            const app = mountShoppingFixture({
              ...runtime,
              previewMaintenanceSync: (input) =>
                runtime.previewMaintenanceSync({ ...input, now: maintenanceFixture.now }),
            });
            const response = await app.request(mount + "/maintenance/preview" + fixture.query);
            expect(response.status).toBe(200);
            const incumbent: unknown = await response.json();
            expect(incumbent).toStrictEqual(fixture.expected);
            const observedBinds: (number | string)[][] = [];
            const rust = await readRustMaintenancePreview(
              executable,
              { ...fixture.request, nowMs: maintenanceFixture.nowMs },
              {
                limit: fixture.expected.limit,
                cleanupCount: fixture.expected.cleanup.length,
                refreshCutoff: fixture.expected.refreshCutoff,
                expectedBody: incumbent,
              },
              async (sql, binds) => {
                const { rows } = await db.query(sql, binds);
                observedBinds.push(binds);
                return rows;
              },
            );
            expect(observedBinds).toStrictEqual(fixture.binds);
            expect(rust).toBe("matched");
          },
          { isolationLevel: "repeatable read" },
        );
      });
    },
  );

  describe.skipIf(jobStatusBinary === undefined)("native job status parity through the mounted Hono route", () => {
    it.each(jobStatusFixture.cases)("reads the same stored $status snapshot", async (snapshot) => {
      await seedJobStatus(snapshot);
      await expectJobStatusParity(snapshot.jobId, snapshot);
    });

    it("preserves the missing-job boundary", async () => {
      await expectJobStatusParity("job_shopping_fixture_missing+preserved", null);
    });
  });
});

type JobStatusSnapshot = (typeof jobStatusFixture.cases)[number];

async function seedJobStatus(snapshot: JobStatusSnapshot) {
  await pool.query(
    `INSERT INTO discovery_google_shopping_sync_jobs
     (job_id, job_kind, status, progress, result, error_message, created_at, started_at, completed_at, updated_at,
      payload, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10,
             $11::jsonb, $12::jsonb, 'fixture-worker', '2026-06-03T13:00:00Z', 4, '2026-06-03T14:00:00Z')`,
    [
      snapshot.jobId,
      snapshot.jobKind,
      snapshot.status,
      JSON.stringify(snapshot.progress),
      snapshot.result === null ? null : JSON.stringify(snapshot.result),
      snapshot.errorMessage,
      snapshot.createdAt,
      snapshot.startedAt,
      snapshot.completedAt,
      snapshot.updatedAt,
      JSON.stringify({ requestedForAccountId: "acc_fixture_private" }),
      JSON.stringify({ audit: { performedByUserId: "usr_fixture_private" } }),
    ],
  );
}

async function expectJobStatusParity(jobId: string, expected: JobStatusSnapshot | null) {
  if (jobStatusBinary === undefined) throw new Error("Job status parity fixture was not activated.");
  const executable = jobStatusBinary;
  await withPgTransaction(
    pool,
    async (db) => {
      await db.query("SET TRANSACTION READ ONLY");
      await db.query("SET LOCAL statement_timeout = '2s'");
      const app = mountShoppingFixture(createGoogleShoppingSyncRuntime({ db }));
      const response = await app.request(mount + "/sync-jobs/" + encodeURIComponent(jobId));
      const incumbent: unknown = await response.json();
      expect(response.status).toBe(expected === null ? 404 : 200);
      if (expected === null) {
        expect(incumbent).toStrictEqual({ error: { code: "not_found", message: expect.any(String) } });
      } else {
        expect(incumbent).toStrictEqual(expected);
      }
      const rust = await readRustShoppingJobStatus(executable, jobId, incumbent, async (sql, binds) => {
        const { rows } = await db.query(sql, binds);
        return rows;
      });
      expect(rust).toBe("matched");
    },
    { isolationLevel: "repeatable read" },
  );
}

async function seedRow(id: string, options: { eligibility?: string; sync?: string; diagnostics?: string } = {}) {
  await pool.query(
    `INSERT INTO discovery_google_shopping_feed_rows
    (row_id, listing_id, account_id, catalog_catalog_item_id, product_id, merchant_offer_id,
     external_seller_id, canonical_url, target_country, content_language, eligibility_status, image_eligibility_status,
     sync_status, diagnostic_status, exclusion_reasons, image_exclusion_reasons, updated_at)
    VALUES ($1, $1, 'feed-account', $1, 'feed-product', $1, 'seller', $2, 'US', 'en', $3, $3, $4, $5, $6, $6, $7)`,
    [
      id,
      `https://marketplace.chasesets.test/listings/${id}`,
      options.eligibility ?? "eligible",
      options.sync ?? "submitted",
      options.diagnostics ?? "approved",
      JSON.stringify(options.eligibility === "excluded" ? ["invalid-image-url"] : []),
      now,
    ],
  );
}

async function seedListing(id: string, title: string | null) {
  await pool.query(
    `INSERT INTO discovery_market_listings
    (listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id, item_title, price_amount, updated_at)
    VALUES ($1, 'listing-account', 'inventory', $1, 'listing-product', $2, '5.00', '2026-01-01')`,
    [id, title],
  );
}

async function seedCatalog(id: string, title: string) {
  await pool.query(
    `INSERT INTO discovery_item_detail_pages (catalog_item_id, title, updated_at)
    VALUES ($1, $2, '2026-01-02')`,
    [id, title],
  );
}

function requireMarker(token: string | undefined, observed: string | null | undefined) {
  if (!token || !/^[0-9a-f]{64}$/u.test(token) || observed !== "discovery-feed-rows:" + token) {
    throw new Error("Feed-row parity database identity did not match.");
  }
}

it("rejects a missing or wrong external feed-row fixture marker", () => {
  const token = "a".repeat(64);
  expect(() => requireMarker(undefined, null)).toThrow("identity");
  expect(() => requireMarker(token, null)).toThrow("identity");
  expect(() => requireMarker(token, "discovery-feed-rows:" + "b".repeat(64))).toThrow("identity");
  expect(() => requireMarker(token, "discovery-feed-rows:" + token)).not.toThrow();
});

async function requireFeedRowParityTarget(baseUrl: string, binaries: readonly string[]) {
  if (binaries.length === 0) throw new Error("Google Shopping parity requires a compiled fixture.");
  for (const executable of binaries) {
    if (!isAbsolute(executable) || !(await stat(executable).catch(() => undefined))?.isFile()) {
      throw new Error("Google Shopping parity requires an absolute path to the compiled fixture.");
    }
  }
  const admission = admitPostgresClientConnection(baseUrl, {});
  const target = new URL(baseUrl);
  if (
    admission.transport !== "plaintext-local" ||
    target.hostname !== "127.0.0.1" ||
    !target.port ||
    target.port === "5432" ||
    target.pathname !== "/discovery_feed_rows_fixture" ||
    target.username !== "discovery_feed_rows_fixture" ||
    !target.password ||
    target.search ||
    target.hash
  ) {
    throw new Error("Feed-row parity requires its explicit disposable loopback fixture.");
  }
  const probe = createPgPool(admission.connectionString, {
    connectionTimeoutMillis: 3_000,
    statementTimeoutMillis: 2_000,
  });
  try {
    const identity = await probe.query<{ marker: string | null }>(
      "SELECT pg_catalog.shobj_description(db.oid, 'pg_database') AS marker " +
        "FROM pg_catalog.pg_database AS db WHERE db.datname = pg_catalog.current_database() " +
        "AND db.datname = current_user AND db.datdba = current_user::regrole " +
        "AND current_setting('server_version_num')::integer / 10000 = 18",
    );
    requireMarker(parityMarker, identity.rows[0]?.marker);
  } finally {
    await closeMultiContextTestPools({ probe });
  }
}

async function seedParityRows() {
  const rejected = "lst_%failed";
  const refresh = "lst_%refresh";
  await seedRow(rejected, { eligibility: "excluded", sync: "failed", diagnostics: "disapproved" });
  await seedRow(refresh, { diagnostics: "pending" });
  await seedRow("lstXdecoy");
  await seedListing(rejected, "Fallback listing title");
  await seedCatalog(rejected, "catalog-fixture");
  await seedListing(refresh, "listing-fixture");
  await pool.query(
    "UPDATE discovery_google_shopping_feed_rows " +
      "SET last_submitted_at = '2026-06-01T12:00:00.000Z', last_submitted_payload_hash = 'old', payload_hash = 'new' " +
      "WHERE listing_id IN ($1, $2)",
    [rejected, refresh],
  );
  await pool.query(
    "UPDATE discovery_google_shopping_feed_rows SET diagnostic_issues = $2::jsonb, last_sync_attempted_at = updated_at " +
      "WHERE listing_id = $1",
    [
      rejected,
      JSON.stringify([
        { code: "INVALID_PRICE", known: true },
        { code: "unrecognized", known: false },
        { code: "old", known: false, resolvedAt: "2026-05-01" },
      ]),
    ],
  );
}

const mount = "/api/marketplace/google-shopping";

function mountShoppingFixture(services: GoogleShoppingSyncServices) {
  const app = new Hono<DiscoveryApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_test",
      tenantId: "tnt_test",
      userId: "usr_test",
      accountId: "acc_ops",
      membershipId: "mem_test",
      roleKey: "platform-admin",
      permissions: ["google-shopping.manage"],
    });
    c.set("context", {
      tenantId: "tnt_test" as never,
      audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_ops" as never },
    });
    await next();
  });
  app.route(mount, createGoogleShoppingSyncRoutes(services));
  return app;
}

async function seedDiagnosticsSnapshot() {
  for (const row of diagnosticsFixture.rows) {
    await pool.query(
      "INSERT INTO discovery_google_shopping_feed_rows " +
        "(row_id, listing_id, account_id, catalog_catalog_item_id, product_id, merchant_offer_id, external_seller_id, canonical_url, " +
        "target_country, content_language, diagnostic_status, diagnostic_destination_statuses, diagnostic_issues, " +
        "last_diagnostic_at, updated_at, last_submitted_payload_hash) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,'https://marketplace.chasesets.test/listings/fixture','US','en',$8,$9::jsonb,$10::jsonb,$11,$12,'submitted')",
      [
        row.row_id,
        row.listing_id,
        row.account_id,
        row.catalog_catalog_item_id,
        row.product_id,
        row.merchant_offer_id,
        row.external_seller_id,
        row.diagnostic_status,
        JSON.stringify(row.diagnostic_destination_statuses),
        JSON.stringify(row.diagnostic_issues),
        row.last_diagnostic_at,
        now,
      ],
    );
  }
  await seedRow("unsubmitted", { diagnostics: "disapproved" });
  await seedRow("deleted", { diagnostics: "disapproved" });
  await pool.query(
    "UPDATE discovery_google_shopping_feed_rows SET last_diagnostic_at = $1 WHERE listing_id IN ('unsubmitted', 'deleted')",
    [now],
  );
  await pool.query(
    "UPDATE discovery_google_shopping_feed_rows SET last_submitted_payload_hash = 'old', delete_submitted_at = $1 WHERE listing_id = 'deleted'",
    [now],
  );
}

async function seedMaintenancePreview() {
  const [cleanup, refresh] = maintenanceFixture.rows;
  if (!cleanup || !refresh) throw new Error("Maintenance fixture rows are missing.");
  const controls = [
    { ...cleanup, row_id: "not-submitted", last_submitted_payload_hash: null },
    { ...cleanup, row_id: "already-deleted", delete_submitted_at: maintenanceFixture.now },
    {
      ...refresh,
      row_id: "accepted-after-cutoff",
      last_submitted_at: "2026-05-01T12:00:00.000Z",
      last_accepted_at: Date.parse("2026-05-09T12:00:00.001Z"),
    },
  ].map((row) => ({ ...row, listing_id: `lst_${row.row_id}`, merchant_offer_id: `offer_${row.row_id}` }));
  for (const row of [...maintenanceFixture.rows, ...controls]) {
    await pool.query(
      "INSERT INTO discovery_google_shopping_feed_rows " +
        "(row_id, listing_id, account_id, catalog_catalog_item_id, product_id, merchant_offer_id, external_seller_id, canonical_url, " +
        "target_country, content_language, eligibility_status, tombstone_status, sync_status, payload_hash, " +
        "last_submitted_payload_hash, last_submitted_at, last_accepted_at, delete_submitted_at, updated_at) " +
        "VALUES ($1,$2,'acc_ops',$2,'product',$3,'seller','https://marketplace.chasesets.test/listings/maintenance','US','en',$4,$5,$6,$7,$8,$9,$10,$11,$12)",
      [
        row.row_id,
        row.listing_id,
        row.merchant_offer_id,
        row.eligibility_status,
        row.tombstone_status,
        row.sync_status,
        row.payload_hash,
        row.last_submitted_payload_hash,
        row.last_submitted_at,
        row.last_accepted_at === null ? null : new Date(row.last_accepted_at),
        row.delete_submitted_at,
        maintenanceFixture.now,
      ],
    );
  }
}

async function expectDiagnosticsParity(query: string, expectedLimit: number): Promise<unknown> {
  if (diagnosticsBinary === undefined) throw new Error("Diagnostics parity fixture was not activated.");
  const executable = diagnosticsBinary;
  const nowMs = Date.parse(diagnosticsFixture.now);
  return withPgTransaction(
    pool,
    async (db) => {
      await db.query("SET TRANSACTION READ ONLY");
      await db.query("SET LOCAL statement_timeout = '2s'");
      const app = mountShoppingFixture(createGoogleShoppingSyncRuntime({ db }));
      let incumbent: unknown;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(nowMs);
        const response = await app.request(mount + "/diagnostics/snapshot" + query);
        expect(response.status).toBe(200);
        incumbent = await response.json();
      } finally {
        vi.useRealTimers();
      }

      const requestedLimit = new URLSearchParams(query).get("limit");
      let executed = 0;
      const rust = await readRustDiagnosticsSnapshot(
        executable,
        { limit: requestedLimit === null ? undefined : Number(requestedLimit), nowMs },
        expectedLimit,
        incumbent,
        async (sql, params) => {
          const { rows } = await db.query(sql, params);
          executed += 1;
          return rows;
        },
      );
      expect(executed).toBe(1);
      expect(rust).toBe("matched");
      return incumbent;
    },
    { isolationLevel: "repeatable read" },
  );
}

async function expectMountedParity(filter: GoogleShoppingFeedRowFilter, search: string, nonempty: boolean, total = 3) {
  if (parityBinary === undefined) throw new Error("Feed-row parity fixture was not activated.");
  const executable = parityBinary;
  await withPgTransaction(
    pool,
    async (db) => {
      await db.query("SET TRANSACTION READ ONLY");
      await db.query("SET LOCAL statement_timeout = '2s'");
      const runtime = createGoogleShoppingSyncRuntime({ db });
      const app = mountShoppingFixture({
        ...runtime,
        listFeedRows: (input) => runtime.listFeedRows({ ...input, now }),
      });
      const query = new URLSearchParams({ filter, search, limit: "2.9", refreshWindowDays: "2.9" });
      const response = await app.request(mount + "/feed-rows?" + query);
      expect(response.status).toBe(200);
      const body: unknown = await response.json();
      expect(body).toMatchObject({
        filter,
        search,
        limit: 2,
        refreshWindowDays: 2,
        refreshCutoff: "2026-06-01T12:00:00.000Z",
        summary: { totalRows: total },
        rows: nonempty ? expect.arrayContaining([expect.objectContaining({ listingId: expect.any(String) })]) : [],
      });
      if (filter === "all" && search === "LST_%") {
        expect(body).toMatchObject({
          rows: [
            { listingId: "lst_%failed", title: "catalog-fixture" },
            { listingId: "lst_%refresh", title: "listing-fixture" },
          ],
        });
      }

      let executed = 0;
      const rust = await readRustFeedRows(
        executable,
        { filter, search, limit: 2, refreshWindowDays: 2, nowMs: Date.parse(now) },
        {
          filter,
          limit: 2,
          refreshCutoff: "2026-06-01T12:00:00.000Z",
          expectedBody: body,
          // The only nonempty fixture searches contain a literal underscore and percent.
          searchPattern: search === "LST_%" ? "%lst\\_\\%%" : search === "MISSING_%" ? "%missing\\_\\%%" : undefined,
        },
        async (sql, params) => {
          const { rows } = await db.query(sql, params);
          executed += 1;
          return rows;
        },
      );
      expect(executed).toBe(2);
      expect(rust).toBe("matched");
    },
    { isolationLevel: "repeatable read" },
  );
}

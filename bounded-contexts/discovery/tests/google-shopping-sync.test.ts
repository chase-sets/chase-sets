import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { t } from "@chase-sets/localization";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { DiscoveryApiEnv } from "../api";
import diagnosticsSnapshotFixture from "../features/google-shopping-operations/api/diagnostics-snapshot-fixture.json";
import maintenancePreviewFixture from "../features/google-shopping-operations/api/maintenance-preview-fixture.json";
import { createGoogleShoppingSyncRoutes } from "../features/google-shopping-operations/api/route";
import {
  classifyGoogleShoppingSyncRow,
  createGoogleShoppingSyncRuntime,
  normalizeGoogleShoppingDiagnostics,
  previewGoogleShoppingMaintenanceSync,
  processGoogleShoppingDiagnosticsRow,
  processGoogleShoppingSyncRow,
  type GoogleShoppingDiagnosticIssueSnapshot,
  type GoogleShoppingFeedRowForSync,
  type GoogleShoppingMaintenancePreview,
  type GoogleShoppingProductDiagnostics,
  type GoogleShoppingSyncMerchantClient,
  type GoogleShoppingSyncProviderResult,
  type GoogleShoppingSyncServices,
} from "../features/google-shopping-operations/api/sync-job";

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_ops" as never,
  },
};

const feedRowsRouteFixture = JSON.parse(
  readFileSync(
    new URL("../features/google-shopping-operations/api/feed-rows-route-fixture.json", import.meta.url),
    "utf8",
  ),
) as {
  mountPath: string;
  queries: {
    name: string;
    query: string;
    input: NonNullable<Parameters<GoogleShoppingSyncServices["listFeedRows"]>[0]>;
  }[];
  denials: {
    name: string;
    permissions: readonly string[] | null;
    hasContext: boolean;
    status: number;
    code: string;
    messageKey: string;
  }[];
};

const payload = {
  offerId: "cs-listing-lst_1",
  title: "Charizard",
  description: "Base Set card.",
  link: "https://www.chasesets.com/listings/charizard",
  imageLink: "https://assets.chasesets.com/charizard.jpg",
  priceAmount: "42.00",
  currencyCode: "USD",
  availability: "in stock",
  condition: "used",
  externalSellerId: "cs-account-acc_1",
  targetCountry: "US",
  contentLanguage: "en",
  feedLabel: "US",
} as const;
const now = "2026-06-03T12:00:00.000Z";

describe("google shopping sync row processing", () => {
  it("classifies unchanged eligible rows as skipped", () => {
    expect(
      classifyGoogleShoppingSyncRow(
        row({
          payloadHash: "hash_1",
          lastSubmittedPayloadHash: "hash_1",
        }),
      ),
    ).toEqual({ action: "skip", reason: "unchanged" });
  });

  it("classifies deleted eligible rows as resubmits even when the payload hash matches", () => {
    expect(
      classifyGoogleShoppingSyncRow(
        row({
          payloadHash: "hash_1",
          lastSubmittedPayloadHash: "hash_1",
          deleteSubmittedAt: "2026-06-01T00:00:00.000Z",
          syncStatus: "deleted",
        }),
      ),
    ).toEqual({ action: "submit", reason: "resubmit-after-delete" });
  });

  it("submits changed live rows and persists submitted metadata", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "success",
          operation: "insert-product-input",
          attempts: 1,
          request: { body: payload },
        }),
      ),
      deleteProductInput: vi.fn(),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ payloadHash: "hash_2", lastSubmittedPayloadHash: "hash_1" }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("submitted");
    expect(client.insertOrUpdateProductInput).toHaveBeenCalledWith(payload, expect.any(Object));
    expect(db.queries.at(-1)?.sql).toContain("SET sync_status = 'submitted'");
    expect(db.queries.at(-1)?.values).toContain("hash_2");
  });

  it("does not mutate row sync state during dry-run submissions", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "dry-run",
          operation: "insert-product-input",
          attempts: 0,
          request: { body: payload },
        }),
      ),
      deleteProductInput: vi.fn(),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ payloadHash: "hash_2", lastSubmittedPayloadHash: "hash_1" }),
      mode: "dry-run",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("submitted");
    expect(db.queries).toHaveLength(0);
  });

  it("forces a full submission for scheduled refresh even when the row is unchanged", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "success",
          operation: "insert-product-input",
          attempts: 1,
          request: { body: payload },
        }),
      ),
      patchPriceAndAvailability: vi.fn(),
      deleteProductInput: vi.fn(),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ payloadHash: "hash_1", lastSubmittedPayloadHash: "hash_1" }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
      forceSubmit: true,
      preferredOperation: "full",
    });

    expect(outcome).toBe("submitted");
    expect(client.insertOrUpdateProductInput).toHaveBeenCalledWith(payload, expect.any(Object));
    expect(client.patchPriceAndAvailability).not.toHaveBeenCalled();
    expect(db.queries.at(-1)?.sql).toContain("SET sync_status = 'submitted'");
  });

  it("deletes tombstoned rows that had a prior submission", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(),
      deleteProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "success",
          operation: "delete-product-input",
          attempts: 1,
        }),
      ),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ tombstoneStatus: "withdrawn", lastSubmittedPayloadHash: "hash_1" }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("deleted");
    expect(client.deleteProductInput).toHaveBeenCalledWith("cs-listing-lst_1", expect.any(Object));
    expect(db.queries.at(-1)?.sql).toContain("SET sync_status = 'deleted'");
  });

  it("deletes rows that become ineligible after a prior submission", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(),
      deleteProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "success",
          operation: "delete-product-input",
          attempts: 1,
        }),
      ),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({
        eligibilityStatus: "excluded",
        exclusionReasons: ["seller-unavailable"],
        payload: null,
        payloadHash: null,
        lastSubmittedPayloadHash: "hash_1",
      }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("deleted");
    expect(client.deleteProductInput).toHaveBeenCalledWith("cs-listing-lst_1", expect.any(Object));
  });

  it("prepares dry-run deletes without mutating submitted row state", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(),
      deleteProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "dry-run",
          operation: "delete-product-input",
          attempts: 0,
          request: { method: "DELETE" },
        }),
      ),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ tombstoneStatus: "withdrawn", lastSubmittedPayloadHash: "hash_1" }),
      mode: "dry-run",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("deleted");
    expect(client.deleteProductInput).toHaveBeenCalledWith("cs-listing-lst_1", expect.any(Object));
    expect(db.queries).toHaveLength(0);
  });

  it("patches price and availability for incremental price-only changes", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(),
      patchPriceAndAvailability: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "success",
          operation: "patch-product-input",
          attempts: 1,
          request: { updateMask: ["productAttributes.price", "productAttributes.availability"] },
        }),
      ),
      deleteProductInput: vi.fn(),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ payloadHash: "hash_2", lastSubmittedPayloadHash: "hash_1" }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
      preferredOperation: "patch-price-availability",
    });

    expect(outcome).toBe("submitted");
    expect(client.patchPriceAndAvailability).toHaveBeenCalledWith(
      "cs-listing-lst_1",
      { priceAmount: "42.00", currencyCode: "USD", availability: "in stock" },
      expect.any(Object),
    );
    expect(client.insertOrUpdateProductInput).not.toHaveBeenCalled();
    expect(db.queries.at(-1)?.values).toContain("patch-product-input");
  });

  it("records provider failures without throwing the row processor", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "permanent-failure",
          operation: "insert-product-input",
          attempts: 1,
          error: {
            code: "invalid_argument",
            message: "Missing required attribute.",
            httpStatus: 400,
            retryable: false,
            providerRequestId: "req_1",
          },
        }),
      ),
      deleteProductInput: vi.fn(),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ payloadHash: "hash_2", lastSubmittedPayloadHash: "hash_1" }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("failed");
    expect(db.queries.at(-1)?.sql).toContain("SET sync_status = 'failed'");
    expect(db.queries.at(-1)?.values).toContain("invalid_argument");
    expect(db.queries.at(-1)?.values).toContain("req_1");
  });

  it("records exhausted transient provider failures for retry visibility", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "transient-failure",
          operation: "insert-product-input",
          attempts: 3,
          error: {
            code: "unavailable",
            message: "Google Merchant API retries were exhausted.",
            httpStatus: 503,
            retryable: true,
            providerRequestId: "req_retry",
          },
        }),
      ),
      deleteProductInput: vi.fn(),
    };

    const outcome = await processGoogleShoppingSyncRow({
      db,
      row: row({ payloadHash: "hash_2", lastSubmittedPayloadHash: "hash_1" }),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toBe("failed");
    expect(db.queries.at(-1)?.sql).toContain("SET sync_status = 'failed'");
    expect(db.queries.at(-1)?.values).toContain("unavailable");
    expect(db.queries.at(-1)?.values).toContain("req_retry");
  });

  it("previews cleanup before refresh candidates with an explicit refresh cutoff", async () => {
    const db = maintenanceDb();

    const summary = await previewGoogleShoppingMaintenanceSync(db, {
      mode: "dry-run",
      now: "2026-06-03T12:00:00.000Z",
      refreshWindowDays: 25,
      limit: 10,
    });

    expect(summary).toMatchObject({
      mode: "dry-run",
      refreshWindowDays: 25,
      refreshCutoff: "2026-05-09T12:00:00.000Z",
      retentionDays: 90,
      total: 2,
      cleanup: [{ action: "cleanup", listingId: "lst_cleanup", merchantOfferId: "cs-listing-lst_cleanup" }],
      refresh: [{ action: "refresh", listingId: "lst_refresh", merchantOfferId: "cs-listing-lst_refresh" }],
    });
    expect(db.queries[0]?.sql).toContain("delete_submitted_at IS NULL");
    expect(db.queries[1]?.sql).toContain("COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz");
    expect(db.queries[1]?.values[0]).toBe("2026-05-09T12:00:00.000Z");
  });
});

describe("google shopping diagnostics", () => {
  it("normalizes provider issues with first and last seen timestamps", () => {
    const normalized = normalizeGoogleShoppingDiagnostics([], diagnostics([issue({ code: "invalid_gtin" })]), now);

    expect(normalized).toMatchObject({
      status: "disapproved",
      resolvedIssues: 0,
      activeIssues: [
        {
          code: "invalid_gtin",
          severity: "DISAPPROVED",
          firstSeenAt: now,
          lastSeenAt: now,
          resolvedAt: null,
          known: true,
        },
      ],
    });
  });

  it("marks missing previous issues as resolved", () => {
    const normalized = normalizeGoogleShoppingDiagnostics(
      [
        {
          code: "invalid_gtin",
          severity: "DISAPPROVED",
          resolution: "merchant_action",
          attribute: "gtins",
          reportingContext: "FREE_LISTINGS",
          description: "Invalid GTIN",
          detail: "Fix the GTIN.",
          documentation: "https://support.google.com/merchants/answer/6324461",
          applicableCountries: ["US"],
          firstSeenAt: "2026-06-01T00:00:00.000Z",
          lastSeenAt: "2026-06-02T00:00:00.000Z",
          resolvedAt: null,
          known: true,
        },
      ],
      diagnostics([]),
      now,
    );

    expect(normalized).toMatchObject({
      status: "approved",
      resolvedIssues: 1,
      issues: [{ code: "invalid_gtin", resolvedAt: now }],
    });
  });

  it("preserves unknown provider issue codes for launch evidence", () => {
    const normalized = normalizeGoogleShoppingDiagnostics(
      [],
      diagnostics([issue({ code: "brand_new_policy_code", severity: "WARNING" })]),
      now,
    );

    expect(normalized.status).toBe("approved_with_issues");
    expect(normalized.activeIssues).toEqual([
      expect.objectContaining({ code: "brand_new_policy_code", known: false, severity: "WARNING" }),
    ]);
  });

  it("persists live diagnostics without mutating sync submission state", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(),
      deleteProductInput: vi.fn(),
      getProcessedProductStatus: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "success",
          operation: "get-processed-product",
          attempts: 1,
          diagnostics: diagnostics([issue({ code: "invalid_gtin" })]),
          request: { method: "GET" },
        }),
      ),
    };

    const outcome = await processGoogleShoppingDiagnosticsRow({
      db,
      row: diagnosticsRow(),
      mode: "live",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toMatchObject({ outcome: "checked", status: "disapproved", activeIssues: 1 });
    expect(client.getProcessedProductStatus).toHaveBeenCalledWith("cs-listing-lst_1", expect.any(Object));
    expect(db.queries.at(-1)?.sql).toContain("diagnostic_destination_statuses");
    expect(db.queries.at(-1)?.sql).not.toContain("last_submitted_payload_hash");
    expect(JSON.parse(String(db.queries.at(-1)?.values[3]))).toEqual([
      expect.objectContaining({ code: "invalid_gtin", firstSeenAt: expect.any(String), resolvedAt: null }),
    ]);
  });

  it("reconciles previous diagnostics in chunks with output identical to single-pass behavior", async () => {
    vi.useFakeTimers({ now: new Date(now) });
    try {
      const previousIssues = [
        previousDiagnosticIssue({
          code: "invalid_gtin",
          attribute: "gtins",
          firstSeenAt: "2026-06-01T00:00:00.000Z",
          lastSeenAt: "2026-06-02T00:00:00.000Z",
        }),
        previousDiagnosticIssue({
          code: "missing_price",
          attribute: "price",
          firstSeenAt: "2026-05-30T00:00:00.000Z",
          lastSeenAt: "2026-06-02T00:00:00.000Z",
        }),
        previousDiagnosticIssue({
          code: "price_mismatch",
          attribute: "price",
          firstSeenAt: "2026-05-28T00:00:00.000Z",
          lastSeenAt: "2026-05-29T00:00:00.000Z",
          resolvedAt: "2026-05-29T00:00:00.000Z",
        }),
        previousDiagnosticIssue({
          code: "brand_new_policy_code",
          severity: "WARNING",
          attribute: "image_link",
          firstSeenAt: "2026-06-01T00:00:00.000Z",
          lastSeenAt: "2026-06-02T00:00:00.000Z",
          resolvedAt: "2026-06-02T00:00:00.000Z",
          known: false,
        }),
      ];
      const currentDiagnostics = diagnostics([
        issue({ code: "invalid_gtin", attribute: "gtins" }),
        issue({ code: "brand_new_policy_code", severity: "WARNING", attribute: "image_link" }),
      ]);

      const chunked = await runDiagnosticsRow(previousIssues, currentDiagnostics, 2);
      const singlePass = await runDiagnosticsRow(previousIssues, currentDiagnostics, 100);

      expect(chunked).toEqual(singlePass);
      expect(chunked.persistedIssues).toEqual([
        expect.objectContaining({
          code: "invalid_gtin",
          firstSeenAt: "2026-06-01T00:00:00.000Z",
          lastSeenAt: now,
          resolvedAt: null,
        }),
        expect.objectContaining({
          code: "brand_new_policy_code",
          firstSeenAt: now,
          lastSeenAt: now,
          resolvedAt: null,
        }),
        expect.objectContaining({ code: "missing_price", resolvedAt: now }),
        expect.objectContaining({ code: "price_mismatch", resolvedAt: "2026-05-29T00:00:00.000Z" }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips dry-run diagnostics without mutating row state", async () => {
    const db = recordingDb();
    const client: GoogleShoppingSyncMerchantClient = {
      insertOrUpdateProductInput: vi.fn(),
      deleteProductInput: vi.fn(),
      getProcessedProductStatus: vi.fn(
        async (): Promise<GoogleShoppingSyncProviderResult> => ({
          status: "dry-run",
          operation: "get-processed-product",
          attempts: 0,
          request: { method: "GET" },
        }),
      ),
    };

    const outcome = await processGoogleShoppingDiagnosticsRow({
      db,
      row: diagnosticsRow(),
      mode: "dry-run",
      merchantClient: client,
      jobContext: testJobContext(),
    });

    expect(outcome).toEqual({
      outcome: "skipped",
      status: "unknown",
      activeIssues: 0,
      unknownIssueCodes: 0,
      resolvedIssues: 0,
    });
    expect(client.getProcessedProductStatus).toHaveBeenCalledWith("cs-listing-lst_1", expect.any(Object));
    expect(db.queries).toHaveLength(0);
  });

  it("builds launch-impact snapshots from persisted diagnostic issue state", async () => {
    const runtime = createGoogleShoppingSyncRuntime({
      db: diagnosticsSnapshotDb(),
    });

    const snapshot = await runtime.getDiagnosticsSnapshot({ limit: 10 });

    expect(snapshot).toMatchObject({
      totals: {
        rows: 2,
        disapproved: 1,
        approvedWithIssues: 1,
      },
      activeIssueSeverityCounts: {
        DISAPPROVED: 1,
        WARNING: 1,
      },
      unknownIssueCodeCount: 1,
      launchImpact: {
        p0: true,
        p1: true,
        reasons: [
          "1 submitted Google Shopping row(s) are disapproved.",
          "1 active provider issue code(s) are unknown.",
        ],
      },
    });
  });

  it("lists operator feed rows with filters, remediation owners, and redacted provider state", async () => {
    const db = feedRowListDb();
    const runtime = createGoogleShoppingSyncRuntime({ db });

    const list = await runtime.listFeedRows({
      filter: "failed",
      search: "lst_1",
      refreshWindowDays: 25,
      now,
      limit: 10,
    });

    expect(list).toMatchObject({
      filter: "failed",
      search: "lst_1",
      refreshWindowDays: 25,
      summary: {
        totalRows: 3,
        attentionRows: 2,
        failedRows: 1,
        disapprovedRows: 1,
        pendingDeleteRows: 1,
        staleRows: 1,
      },
      rows: [
        {
          rowId: "google-shopping:listing:lst_1",
          listingId: "lst_1",
          title: "Catalog Charizard",
          accountId: "acc_1",
          catalogItemId: "cit_1",
          productId: "prd_1",
          merchantOfferId: "cs-listing-lst_1",
          eligibilityStatus: "excluded",
          syncStatus: "failed",
          diagnosticStatus: "disapproved",
          pendingDelete: true,
          stale: false,
          unknownIssueCodeCount: 1,
          lastProviderOperation: "insert-product-input",
        },
      ],
    });
    expect(list.rows[0]).not.toHaveProperty("lastProviderResponse");
    expect(list.rows[0]?.remediationOwners).toEqual(
      expect.arrayContaining(["Catalog", "Public Presence", "Platform Runtime", "Ops / Google Merchant Center"]),
    );
    expect(db.queries[1]?.sql).toContain("sync_status = 'failed'");
    expect(db.queries[1]?.sql).toContain("lower(listing_id)");
    expect(db.queries[1]?.sql).toContain("LIKE $1 ESCAPE '\\'");
    expect(db.queries[1]?.values).toContain("%lst\\_1%");
  });

  it("produces the full body shared with the native feed-row reader", async () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL(
          "../features/google-shopping-operations/read-model/feed-rows-backend/tests/feed-rows-wire-fixture.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as {
      request: NonNullable<Parameters<GoogleShoppingSyncServices["listFeedRows"]>[0]> & { nowMs: number };
      summary: Record<string, number>;
      row: Record<string, unknown>;
      expected: unknown;
    };
    const row = { ...fixture.row };
    for (const key of [
      "last_submitted_at",
      "last_accepted_at",
      "last_sync_attempted_at",
      "last_diagnostic_at",
      "delete_submitted_at",
      "updated_at",
    ]) {
      const epoch = row[key];
      if (typeof epoch === "number") row[key] = new Date(epoch);
    }
    const calls: unknown[][] = [];
    const db: PgQueryable = {
      query: async <Row>(sql: string, params: readonly unknown[] = []) => {
        calls.push([...params]);
        const isSummary = sql.includes("COUNT(*)::integer AS total_rows");
        return { rows: [(isSummary ? fixture.summary : row) as Row], rowCount: 1 };
      },
    };
    const { nowMs, ...input } = fixture.request;

    const body = await createGoogleShoppingSyncRuntime({ db }).listFeedRows({ ...input, now: new Date(nowMs) });

    expect(body).toStrictEqual(fixture.expected);
    expect(calls).toStrictEqual([["2026-06-01T12:00:00.000Z"], ["%lst\\_\\%%", 1]]);
  });
});

describe("google shopping feed row title mapper", () => {
  it.each(["Catalog title", "Listing title", null])("preserves the joined title %s", async (title) => {
    const runtime = createGoogleShoppingSyncRuntime({ db: feedRowListDb(title) });
    const list = await runtime.listFeedRows({ now });
    expect(list.rows[0]?.title).toBe(title);
    expect(list.summary.attentionRows).toBe(2);
  });
});

describe("google shopping sync routes", () => {
  it("requires google-shopping.manage to enqueue a sync job", async () => {
    const enqueueFullSyncJob = vi.fn();
    const app = createAuthenticatedApp({ enqueueFullSyncJob }, ["pricing.manage"]);

    const response = await app.request("/sync-jobs", {
      method: "POST",
      body: JSON.stringify({ mode: "dry-run" }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(403);
    expect(enqueueFullSyncJob).not.toHaveBeenCalled();
  });

  it("enqueues dry-run sync jobs for security operators", async () => {
    const enqueueFullSyncJob = vi.fn(async () => jobSnapshot("job_sync"));
    const app = createAuthenticatedApp({ enqueueFullSyncJob }, ["google-shopping.manage"]);

    const response = await app.request("/sync-jobs", {
      method: "POST",
      body: JSON.stringify({ mode: "dry-run", batchSize: 25 }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      jobId: "job_sync",
      status: "queued",
    });
    expect(enqueueFullSyncJob).toHaveBeenCalledWith({ mode: "dry-run", batchSize: 25 }, context);
  });

  it("previews maintenance candidates for security operators", async () => {
    const summary = maintenanceSummary();
    const previewMaintenanceSync = vi.fn(async () => summary);
    const app = createAuthenticatedApp({ previewMaintenanceSync }, ["google-shopping.manage"]);

    const response = await app.request("/maintenance/preview?mode=dry-run&refreshWindowDays=25&limit=2");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      total: 2,
      cleanup: [{ listingId: "lst_cleanup" }],
      refresh: [{ listingId: "lst_refresh" }],
    });
    expect(previewMaintenanceSync).toHaveBeenCalledWith({
      mode: "dry-run",
      refreshWindowDays: 25,
      limit: 2,
    });
  });

  it.each(maintenancePreviewFixture.cases)("matches the maintenance preview contract: $name", async (fixture) => {
    const { app, reads } = mountMaintenancePreview(["google-shopping.manage"]);
    const response = await app.request("/api/marketplace/google-shopping/maintenance/preview" + fixture.query);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual(fixture.expected);
    expect(reads.map(({ values }) => values)).toStrictEqual(fixture.binds);
    expect(reads[0]?.sql).toContain("ORDER BY updated_at ASC, row_id ASC");
    if (fixture.binds.length === 2) {
      expect(reads[1]?.sql).toContain("ORDER BY COALESCE(last_accepted_at, last_submitted_at) ASC, row_id ASC");
    }
  });

  it("refuses maintenance access and an invalid cutoff before either read", async () => {
    for (const [permissions, query, status] of [
      [null, "", 401],
      [["pricing.manage"], "", 403],
      [["google-shopping.manage"], "?refreshWindowDays=101000000", 400],
    ] as const) {
      const { app, reads } = mountMaintenancePreview(permissions);
      const response = await app.request("/api/marketplace/google-shopping/maintenance/preview" + query);
      expect(response.status).toBe(status);
      expect(reads).toEqual([]);
    }
  });

  it("enqueues maintenance sync jobs with exact dry-run summary", async () => {
    const summary = maintenanceSummary();
    const enqueueMaintenanceSyncJob = vi.fn(async () => ({
      summary,
      job: jobSnapshot("job_maintenance"),
    }));
    const app = createAuthenticatedApp({ enqueueMaintenanceSyncJob }, ["google-shopping.manage"]);

    const response = await app.request("/maintenance/sync-jobs", {
      method: "POST",
      body: JSON.stringify({ mode: "dry-run", refreshWindowDays: 25, limit: 2 }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      summary: { total: 2 },
      job: { jobId: "job_maintenance", status: "queued" },
    });
    expect(enqueueMaintenanceSyncJob).toHaveBeenCalledWith(
      { mode: "dry-run", refreshWindowDays: 25, limit: 2 },
      context,
    );
  });

  it("returns diagnostics snapshots for security operators", async () => {
    const getDiagnosticsSnapshot = vi.fn(async () => diagnosticsSnapshot());
    const app = createAuthenticatedApp({ getDiagnosticsSnapshot }, ["google-shopping.manage"]);

    const response = await app.request("/diagnostics/snapshot?limit=50");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      totals: { rows: 1, disapproved: 1 },
      launchImpact: { p0: true },
      rows: [{ listingId: "lst_1", accountId: "acc_1" }],
    });
    expect(getDiagnosticsSnapshot).toHaveBeenCalledWith({ limit: 50 });
  });

  describe("the mounted diagnostics snapshot contract", () => {
    const mount = "/api/marketplace/google-shopping";
    const path = mount + "/diagnostics/snapshot";
    const authorized = ["google-shopping.manage"];

    it.each(diagnosticsSnapshotFixture.queries)("binds limit $limit for query $query", async ({ query, limit }) => {
      const db = recordingDb();
      const app = createAuthenticatedApp(createGoogleShoppingSyncRuntime({ db }), authorized, context, mount);

      const response = await app.request(path + query);
      expect(response.status).toBe(200);
      expect(db.queries).toHaveLength(1);
      expect(db.queries[0]?.values).toEqual([limit]);
      expect(db.queries[0]?.sql.replace(/\s+/g, " ")).toContain(
        "WHERE last_submitted_payload_hash IS NOT NULL AND delete_submitted_at IS NULL " +
          "ORDER BY COALESCE(last_diagnostic_at, 'epoch'::timestamptz) DESC, row_id ASC LIMIT $1",
      );
    });

    it.each([
      { permissions: null, status: 401 },
      { permissions: ["pricing.manage"], status: 403 },
    ])("returns $status before touching the projection", async ({ permissions, status }) => {
      const db = recordingDb();
      const app = createAuthenticatedApp(createGoogleShoppingSyncRuntime({ db }), permissions, context, mount);

      const response = await app.request(path + "?limit=50");
      expect(response.status).toBe(status);
      expect(db.queries).toEqual([]);
    });

    it("returns the exact projected body including legacy JSON and active-only signals", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date(diagnosticsSnapshotFixture.now));
        const db: PgQueryable = {
          query: async () => ({ rows: diagnosticsSnapshotFixture.rows }),
        };
        const app = createAuthenticatedApp(createGoogleShoppingSyncRuntime({ db }), authorized, context, mount);

        const response = await app.request(path + "?limit=50");
        expect(response.status).toBe(200);
        expect(await response.json()).toStrictEqual(diagnosticsSnapshotFixture.expected);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([
      { count: 4, p1: false, reasons: [] },
      { count: 5, p1: true, reasons: ["5 row(s) have active Merchant issues."] },
    ])("sets volume-only P1=$p1 when $count rows are approved with issues", async ({ count, p1, reasons }) => {
      const db: PgQueryable = {
        query: async () => ({
          rows: Array.from({ length: count }, (_, index) =>
            diagnosticsSnapshotRow({
              row_id: "feed:warning_" + index,
              listing_id: "lst_warning_" + index,
              diagnostic_status: "approved_with_issues",
              diagnostic_issues: [{ code: "missing_shipping", severity: "WARNING", known: true }],
            }),
          ),
        }),
      };
      const app = createAuthenticatedApp(createGoogleShoppingSyncRuntime({ db }), authorized, context, mount);
      const response = await app.request(path + "?limit=50");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        totals: { rows: count, approvedWithIssues: count },
        activeIssueSeverityCounts: { WARNING: count },
        unknownIssueCodeCount: 0,
        launchImpact: { p0: false, p1, reasons },
      });
    });
  });

  it("requires google-shopping.manage to inspect feed rows", async () => {
    const listFeedRows = vi.fn();
    const app = createAuthenticatedApp({ listFeedRows }, ["pricing.manage"]);

    const response = await app.request("/feed-rows?filter=failed");

    expect(response.status).toBe(403);
    expect(listFeedRows).not.toHaveBeenCalled();
  });

  it("lists feed rows for security operators with parsed filters", async () => {
    const listFeedRows = vi.fn(async () => feedRowListResponse());
    const app = createAuthenticatedApp({ listFeedRows }, ["google-shopping.manage"]);

    const response = await app.request("/feed-rows?filter=disapproved&search=lst_1&limit=25&refreshWindowDays=20");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      filter: "disapproved",
      rows: [{ listingId: "lst_1", diagnosticStatus: "disapproved" }],
    });
    expect(listFeedRows).toHaveBeenCalledWith({
      filter: "disapproved",
      search: "lst_1",
      limit: 25,
      refreshWindowDays: 20,
    });
  });

  describe("the mounted feed-row read contract", () => {
    const path = `${feedRowsRouteFixture.mountPath}/feed-rows`;
    it.each(feedRowsRouteFixture.queries)("$name", async ({ query, input }) => {
      const body = feedRowListResponse();
      const listFeedRows = vi.fn(async () => body);
      const app = createAuthenticatedApp(
        { listFeedRows },
        ["google-shopping.manage"],
        context,
        feedRowsRouteFixture.mountPath,
      );

      const response = await app.request(path + query);

      expect(response.status).toBe(200);
      expect(await response.json()).toStrictEqual(body);
      expect(listFeedRows.mock.calls).toStrictEqual([
        [{ search: undefined, limit: undefined, refreshWindowDays: undefined, ...input }],
      ]);
    });

    it.each(feedRowsRouteFixture.denials)("refuses $name before reading", async (fixture) => {
      const listFeedRows = vi.fn();
      const app = createAuthenticatedApp(
        { listFeedRows },
        fixture.permissions,
        fixture.hasContext ? context : null,
        feedRowsRouteFixture.mountPath,
      );

      const response = await app.request(`${path}?filter=failed&permission=google-shopping.manage`);

      expect(response.status).toBe(fixture.status);
      expect(await response.json()).toStrictEqual({ error: { code: fixture.code, message: t(fixture.messageKey) } });
      expect(listFeedRows).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["previewMaintenanceSync", "GET", "/maintenance/preview"],
    ["listFeedRows", "GET", "/feed-rows"],
    ["getDiagnosticsSnapshot", "GET", "/diagnostics/snapshot"],
    ["enqueueFullSyncJob", "POST", "/sync-jobs"],
    ["enqueueMaintenanceSyncJob", "POST", "/maintenance/sync-jobs"],
    ["enqueueDiagnosticsRefreshJob", "POST", "/diagnostics/refresh-jobs"],
  ])("answers a failure of %s as the host's own error", async (service, method, path) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = vi.fn().mockRejectedValue(new Error('relation "synthetic_table" does not exist'));
    const app = createAuthenticatedApp({ [service]: failing }, ["google-shopping.manage"]);

    const response = await app.request(path, { method });
    log.mockRestore();

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("synthetic_table");
    expect(failing).toHaveBeenCalledOnce();
  });

  it.each([
    ["GET", "/maintenance/preview?refreshWindowDays=750000", "Invalid time value"],
    ["GET", "/feed-rows?refreshWindowDays=750000", "Invalid time value"],
    ["GET", "/feed-rows?search=a%00b", "The search holds a character no row can have."],
    ["POST", "/maintenance/sync-jobs", "Invalid time value"],
  ])("refuses what no row can answer before reading: %s %s", async (method, path, message) => {
    const app = createAuthenticatedApp({}, ["google-shopping.manage"]);

    const response = await app.request(path, {
      method,
      ...(method === "POST" ? { body: JSON.stringify({ refreshWindowDays: 750_000 }) } : {}),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "validation_failed", message } });
  });

  it("enqueues diagnostics refresh jobs for security operators", async () => {
    const enqueueDiagnosticsRefreshJob = vi.fn(async () => jobSnapshot("job_diagnostics"));
    const app = createAuthenticatedApp({ enqueueDiagnosticsRefreshJob }, ["google-shopping.manage"]);

    const response = await app.request("/diagnostics/refresh-jobs", {
      method: "POST",
      body: JSON.stringify({ mode: "dry-run", batchSize: 25 }),
      headers: { "Content-Type": "application/json" },
    });

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ jobId: "job_diagnostics", status: "queued" });
    expect(enqueueDiagnosticsRefreshJob).toHaveBeenCalledWith({ mode: "dry-run", batchSize: 25 }, context);
  });
});

function row(overrides: Partial<GoogleShoppingFeedRowForSync> = {}): GoogleShoppingFeedRowForSync {
  return {
    rowId: "google-shopping:listing:lst_1",
    listingId: "lst_1",
    merchantOfferId: "cs-listing-lst_1",
    payload,
    payloadHash: "hash_1",
    eligibilityStatus: "eligible",
    exclusionReasons: [],
    syncStatus: "never-submitted",
    lastSubmittedPayloadHash: null,
    tombstoneStatus: "live",
    deleteSubmittedAt: null,
    ...overrides,
  };
}

function diagnosticsRow(overrides: Record<string, unknown> = {}) {
  return {
    rowId: "google-shopping:listing:lst_1",
    listingId: "lst_1",
    accountId: "acc_1",
    catalogItemId: "cit_1",
    productId: "prd_1",
    merchantOfferId: "cs-listing-lst_1",
    externalSellerId: "cs-account-acc_1",
    diagnosticIssues: [],
    ...overrides,
  };
}

function diagnostics(
  issues: readonly GoogleShoppingProductDiagnostics["issues"][number][],
): GoogleShoppingProductDiagnostics {
  return {
    productName: "accounts/[account]/products/product",
    destinationStatuses: [{ reportingContext: "FREE_LISTINGS", approvedCountries: ["US"] }],
    issues,
  };
}

function issue(overrides: Partial<GoogleShoppingProductDiagnostics["issues"][number]> = {}) {
  return {
    code: "invalid_gtin",
    severity: "DISAPPROVED",
    resolution: "merchant_action",
    attribute: "gtins",
    reportingContext: "FREE_LISTINGS",
    description: "Invalid GTIN",
    detail: "The value provided for the gtin attribute is not a valid GTIN.",
    documentation: "https://support.google.com/merchants/answer/6324461",
    applicableCountries: ["US"],
    ...overrides,
  };
}

function previousDiagnosticIssue(
  overrides: Partial<GoogleShoppingDiagnosticIssueSnapshot> = {},
): GoogleShoppingDiagnosticIssueSnapshot {
  return {
    code: "invalid_gtin",
    severity: "DISAPPROVED",
    resolution: "merchant_action",
    attribute: "gtins",
    reportingContext: "FREE_LISTINGS",
    description: "Invalid GTIN",
    detail: "The value provided for the gtin attribute is not a valid GTIN.",
    documentation: "https://support.google.com/merchants/answer/6324461",
    applicableCountries: ["US"],
    firstSeenAt: "2026-06-01T00:00:00.000Z",
    lastSeenAt: "2026-06-02T00:00:00.000Z",
    resolvedAt: null,
    known: true,
    ...overrides,
  };
}

async function runDiagnosticsRow(
  previousIssues: readonly GoogleShoppingDiagnosticIssueSnapshot[],
  currentDiagnostics: GoogleShoppingProductDiagnostics,
  previousIssueChunkSize: number,
) {
  const db = recordingDb();
  const client: GoogleShoppingSyncMerchantClient = {
    insertOrUpdateProductInput: vi.fn(),
    deleteProductInput: vi.fn(),
    getProcessedProductStatus: vi.fn(
      async (): Promise<GoogleShoppingSyncProviderResult> => ({
        status: "success",
        operation: "get-processed-product",
        attempts: 1,
        diagnostics: currentDiagnostics,
      }),
    ),
  };

  const outcome = await processGoogleShoppingDiagnosticsRow({
    db,
    row: diagnosticsRow({ diagnosticIssues: previousIssues }),
    mode: "live",
    merchantClient: client,
    jobContext: testJobContext(),
    previousIssueChunkSize,
  });

  return {
    outcome,
    persistedIssues: JSON.parse(String(db.queries.at(-1)?.values[3])) as GoogleShoppingDiagnosticIssueSnapshot[],
  };
}

function recordingDb(): PgQueryable & { queries: Array<{ sql: string; values: readonly unknown[] }> } {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  return {
    queries,
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values });
      return { rows: [], rowCount: 1 };
    },
  };
}

function mountMaintenancePreview(permissions: readonly string[] | null) {
  const reads: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: PgQueryable = {
    async query<Row = Record<string, unknown>>(sql: string, values: readonly unknown[] = []) {
      reads.push({ sql, values });
      const action = sql.includes("SELECT 'cleanup' AS action")
        ? "cleanup"
        : sql.includes("SELECT 'refresh' AS action")
          ? "refresh"
          : null;
      if (action === null) throw new Error("Unexpected maintenance query.");
      const rows = maintenancePreviewFixture.rows
        .filter((row) => row.action === action)
        .map((row) => ({
          ...row,
          last_accepted_at: row.last_accepted_at === null ? null : new Date(row.last_accepted_at),
        }));
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    },
  };
  const runtime = createGoogleShoppingSyncRuntime({ db });
  const app = createAuthenticatedApp(
    {
      previewMaintenanceSync: (input: Parameters<typeof runtime.previewMaintenanceSync>[0]) =>
        runtime.previewMaintenanceSync({ ...input, now: maintenancePreviewFixture.now }),
    },
    permissions,
    permissions === null ? null : context,
    "/api/marketplace/google-shopping",
  );
  return { app, reads };
}

function maintenanceDb(): PgQueryable & { queries: Array<{ sql: string; values: readonly unknown[] }> } {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  return {
    queries,
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values });
      if (sql.includes("tombstone_status <> 'live' OR eligibility_status <> 'eligible'")) {
        return {
          rows: [
            maintenanceCandidateRow({
              action: "cleanup",
              row_id: "google-shopping:listing:lst_cleanup",
              listing_id: "lst_cleanup",
              merchant_offer_id: "cs-listing-lst_cleanup",
              eligibility_status: "excluded",
              tombstone_status: "live",
              sync_status: "submitted",
            }),
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz")) {
        return {
          rows: [
            maintenanceCandidateRow({
              action: "refresh",
              row_id: "google-shopping:listing:lst_refresh",
              listing_id: "lst_refresh",
              merchant_offer_id: "cs-listing-lst_refresh",
              eligibility_status: "eligible",
              tombstone_status: "live",
              sync_status: "submitted",
            }),
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function diagnosticsSnapshotDb(): PgQueryable {
  return {
    query: async () => ({
      rows: [
        diagnosticsSnapshotRow({
          row_id: "google-shopping:listing:lst_1",
          listing_id: "lst_1",
          diagnostic_status: "disapproved",
          diagnostic_issues: [
            {
              code: "invalid_gtin",
              severity: "DISAPPROVED",
              resolution: "merchant_action",
              attribute: "gtins",
              reportingContext: "FREE_LISTINGS",
              description: "Invalid GTIN",
              detail: "Fix the GTIN.",
              documentation: "https://support.google.com/merchants/answer/6324461",
              applicableCountries: ["US"],
              firstSeenAt: now,
              lastSeenAt: now,
              resolvedAt: null,
              known: true,
            },
          ],
        }),
        diagnosticsSnapshotRow({
          row_id: "google-shopping:listing:lst_2",
          listing_id: "lst_2",
          diagnostic_status: "approved_with_issues",
          diagnostic_issues: [
            {
              code: "brand_new_policy_code",
              severity: "WARNING",
              resolution: "merchant_action",
              attribute: "image_link",
              reportingContext: "FREE_LISTINGS",
              description: "New provider warning",
              detail: "Review the warning.",
              documentation: null,
              applicableCountries: ["US"],
              firstSeenAt: now,
              lastSeenAt: now,
              resolvedAt: null,
              known: false,
            },
          ],
        }),
      ],
      rowCount: 2,
    }),
  };
}

function feedRowListDb(
  title: string | null = "Catalog Charizard",
): PgQueryable & { queries: Array<{ sql: string; values: readonly unknown[] }> } {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  return {
    queries,
    query: async (sql: string, values: readonly unknown[] = []) => {
      queries.push({ sql, values });
      if (sql.includes("COUNT(*)::integer AS total_rows")) {
        return {
          rows: [
            {
              total_rows: 3,
              attention_rows: "2",
              eligible_rows: 1,
              excluded_rows: 2,
              failed_rows: 1,
              disapproved_rows: 1,
              pending_delete_rows: 1,
              stale_rows: 1,
              nearing_refresh_rows: 1,
              pending_diagnostics_rows: 1,
            },
          ],
          rowCount: 1,
        };
      }

      return {
        rows: [feedRowListDbRow({ title })],
        rowCount: 1,
      };
    },
  };
}

function feedRowListDbRow(overrides: Record<string, unknown> = {}) {
  return {
    row_id: "google-shopping:listing:lst_1",
    listing_id: "lst_1",
    account_id: "acc_1",
    catalog_catalog_item_id: "cit_1",
    product_id: "prd_1",
    merchant_offer_id: "cs-listing-lst_1",
    external_seller_id: "cs-account-acc_1",
    canonical_url: "https://marketplace.chasesets.com/listings/charizard-lst_1",
    target_country: "US",
    content_language: "en",
    feed_label: "US",
    payload_hash: "hash_2",
    eligibility_status: "excluded",
    exclusion_reasons: ["missing-title", "not-crawlable"],
    image_eligibility_status: "excluded",
    image_exclusion_reasons: ["missing-image"],
    shipping_policy_url: "https://chasesets.com/policies/shipping",
    return_policy_url: "https://chasesets.com/policies/returns",
    return_policy_label: "chase-sets-standard-returns",
    sync_status: "failed",
    last_submitted_payload_hash: "hash_1",
    last_submitted_at: "2026-05-01T12:00:00.000Z",
    last_accepted_at: "2026-05-01T12:00:00.000Z",
    last_sync_attempted_at: now,
    last_sync_error_code: "google_merchant_rate_limited",
    last_sync_error_message: "Merchant API rate limit exhausted.",
    last_provider_operation: "insert-product-input",
    diagnostic_status: "disapproved",
    diagnostic_issues: [
      {
        code: "brand_new_policy_code",
        severity: "DISAPPROVED",
        resolution: "merchant_action",
        attribute: "gtins",
        reportingContext: "FREE_LISTINGS",
        description: "Invalid GTIN",
        detail: "Fix the GTIN.",
        documentation: null,
        applicableCountries: ["US"],
        firstSeenAt: now,
        lastSeenAt: now,
        resolvedAt: null,
        known: false,
      },
    ],
    last_diagnostic_at: now,
    tombstone_status: "live",
    delete_submitted_at: null,
    updated_at: now,
    ...overrides,
  };
}

function diagnosticsSnapshotRow(overrides: Record<string, unknown>) {
  return {
    row_id: "google-shopping:listing:lst_1",
    listing_id: "lst_1",
    account_id: "acc_1",
    catalog_catalog_item_id: "cit_1",
    product_id: "prd_1",
    merchant_offer_id: "cs-listing-lst_1",
    external_seller_id: "cs-account-acc_1",
    diagnostic_status: "unknown",
    diagnostic_destination_statuses: [{ reportingContext: "FREE_LISTINGS" }],
    last_diagnostic_at: now,
    diagnostic_issues: [],
    ...overrides,
  };
}

function testJobContext() {
  return {
    claimTtlMs: 120_000,
    throwIfCancelled: vi.fn(),
    renew: vi.fn(async () => undefined),
    checkpointProgress: vi.fn(async () => undefined),
  };
}

function createAuthenticatedApp(
  services: unknown,
  permissions: readonly string[] | null,
  requestContext: EventStoreContext | null = permissions ? context : null,
  mountPath = "/",
) {
  const app = new Hono<DiscoveryApiEnv>();
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set(
      "actor",
      permissions
        ? {
            sessionId: "ses_test",
            tenantId: "tnt_test",
            userId: "usr_test",
            accountId: "acc_ops",
            membershipId: "mem_test",
            roleKey: "platform-admin",
            permissions,
          }
        : null,
    );
    c.set("context", requestContext);
    await next();
  });
  app.route(mountPath, createGoogleShoppingSyncRoutes(services as GoogleShoppingSyncServices));
  return app;
}

function maintenanceSummary(): GoogleShoppingMaintenancePreview {
  return {
    mode: "dry-run",
    refreshWindowDays: 25,
    refreshCutoff: "2026-05-09T12:00:00.000Z",
    limit: 2,
    retentionDays: 90,
    cleanup: [
      {
        action: "cleanup",
        rowId: "google-shopping:listing:lst_cleanup",
        listingId: "lst_cleanup",
        merchantOfferId: "cs-listing-lst_cleanup",
        eligibilityStatus: "excluded",
        tombstoneStatus: "live",
        syncStatus: "submitted",
        payloadHash: "hash_cleanup",
        lastSubmittedPayloadHash: "hash_cleanup",
        lastSubmittedAt: "2026-05-01T00:00:00.000Z",
        lastAcceptedAt: null,
        deleteSubmittedAt: null,
      },
    ],
    refresh: [
      {
        action: "refresh",
        rowId: "google-shopping:listing:lst_refresh",
        listingId: "lst_refresh",
        merchantOfferId: "cs-listing-lst_refresh",
        eligibilityStatus: "eligible",
        tombstoneStatus: "live",
        syncStatus: "submitted",
        payloadHash: "hash_refresh",
        lastSubmittedPayloadHash: "hash_refresh",
        lastSubmittedAt: "2026-05-01T00:00:00.000Z",
        lastAcceptedAt: "2026-05-02T00:00:00.000Z",
        deleteSubmittedAt: null,
      },
    ],
    total: 2,
  };
}

function diagnosticsSnapshot() {
  return {
    generatedAt: now,
    totals: {
      rows: 1,
      approved: 0,
      disapproved: 1,
      pending: 0,
      approvedWithIssues: 0,
      unknown: 0,
    },
    activeIssueSeverityCounts: { DISAPPROVED: 1 },
    unknownIssueCodeCount: 0,
    launchImpact: {
      p0: true,
      p1: false,
      reasons: ["1 submitted Google Shopping row(s) are disapproved."],
    },
    rows: [
      {
        rowId: "google-shopping:listing:lst_1",
        listingId: "lst_1",
        accountId: "acc_1",
        catalogItemId: "cit_1",
        productId: "prd_1",
        merchantOfferId: "cs-listing-lst_1",
        externalSellerId: "cs-account-acc_1",
        diagnosticStatus: "disapproved",
        destinationStatuses: [{ reportingContext: "FREE_LISTINGS" }],
        lastDiagnosticAt: now,
        issues: [
          {
            code: "invalid_gtin",
            severity: "DISAPPROVED",
            resolution: "merchant_action",
            attribute: "gtins",
            reportingContext: "FREE_LISTINGS",
            description: "Invalid GTIN",
            detail: "Fix the GTIN.",
            documentation: "https://support.google.com/merchants/answer/6324461",
            applicableCountries: ["US"],
            firstSeenAt: now,
            lastSeenAt: now,
            resolvedAt: null,
            known: true,
          },
        ],
      },
    ],
  };
}

function feedRowListResponse() {
  return {
    generatedAt: now,
    filter: "disapproved",
    search: "lst_1",
    limit: 25,
    refreshWindowDays: 20,
    refreshCutoff: "2026-05-14T12:00:00.000Z",
    summary: {
      totalRows: 1,
      attentionRows: 1,
      eligibleRows: 1,
      excludedRows: 0,
      failedRows: 0,
      disapprovedRows: 1,
      pendingDeleteRows: 0,
      staleRows: 0,
      nearingRefreshRows: 0,
      pendingDiagnosticsRows: 0,
    },
    rows: [
      {
        rowId: "google-shopping:listing:lst_1",
        listingId: "lst_1",
        accountId: "acc_1",
        catalogItemId: "cit_1",
        productId: "prd_1",
        merchantOfferId: "cs-listing-lst_1",
        externalSellerId: "cs-account-acc_1",
        canonicalUrl: "https://marketplace.chasesets.com/listings/charizard-lst_1",
        targetCountry: "US",
        contentLanguage: "en",
        feedLabel: "US",
        eligibilityStatus: "eligible",
        exclusionReasons: [],
        imageEligibilityStatus: "eligible",
        imageExclusionReasons: [],
        syncStatus: "submitted",
        diagnosticStatus: "disapproved",
        activeIssueCount: 1,
        unknownIssueCodeCount: 0,
        blockingIssueCount: 1,
        remediationOwners: ["Ops / Google Merchant Center"],
        pendingDelete: false,
        stale: false,
        nearingRefresh: false,
        payloadHash: "hash_1",
        lastSubmittedPayloadHash: "hash_1",
        lastSubmittedAt: now,
        lastAcceptedAt: now,
        lastSyncAttemptedAt: now,
        lastSyncErrorCode: null,
        lastSyncErrorMessage: null,
        lastProviderOperation: "get-processed-product",
        deleteSubmittedAt: null,
        lastDiagnosticAt: now,
        shippingPolicyUrl: "https://chasesets.com/policies/shipping",
        returnPolicyUrl: "https://chasesets.com/policies/returns",
        returnPolicyLabel: "chase-sets-standard-returns",
        updatedAt: now,
      },
    ],
  };
}

function maintenanceCandidateRow(overrides: Record<string, unknown>) {
  return {
    payload_hash: "hash_1",
    last_submitted_payload_hash: "hash_1",
    last_submitted_at: "2026-05-01T00:00:00.000Z",
    last_accepted_at: null,
    delete_submitted_at: null,
    ...overrides,
  };
}

function jobSnapshot(jobId: string) {
  return {
    jobId,
    jobKind: "full-sync",
    status: "queued" as const,
    payload: {
      mode: "dry-run" as const,
      batchSize: 25,
      requestedByUserId: "usr_test",
      requestedForAccountId: "acc_ops",
    },
    progress: {
      phase: "queued" as const,
      completed: 0,
      total: 0,
      currentRowId: null,
      submitted: 0,
      skipped: 0,
      deleted: 0,
      failed: 0,
      excluded: 0,
      message: "Google Shopping full sync queued.",
    },
    result: null,
    errorMessage: null,
    eventContext: context,
    claimOwnerId: null,
    claimedUntil: null,
    createdAt: "2026-06-03T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    updatedAt: "2026-06-03T00:00:00.000Z",
  };
}

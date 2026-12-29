import { Hono } from "hono";
import { validationFailedResponse } from "@chase-sets/http/responses";
import { createDurableJobEventStream } from "@chase-sets/platform-runtime/durable-job-events";
import { t } from "@chase-sets/localization";
import type { DiscoveryApiEnv } from "../../../api";
import {
  toGoogleShoppingFullSyncJobStatus,
  type GoogleShoppingFeedRowFilter,
  type GoogleShoppingSyncMode,
  type GoogleShoppingSyncServices,
} from "./sync-job";

type AccessResult =
  | Readonly<{ response: Response; context: null }>
  | Readonly<{ response: null; context: NonNullable<DiscoveryApiEnv["Variables"]["context"]> }>;

export function createGoogleShoppingSyncRoutes(services: GoogleShoppingSyncServices) {
  const app = new Hono<DiscoveryApiEnv>();

  app.post("/sync-jobs", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const body = await c.req.json().catch(() => ({}));
    const mode = parseSyncMode((body as { mode?: unknown }).mode);
    const batchSize = parseBatchSize((body as { batchSize?: unknown }).batchSize);

    const job = await services.enqueueFullSyncJob({ mode, batchSize }, access.context);
    return c.json(toGoogleShoppingFullSyncJobStatus(job), 202);
  });

  app.get("/maintenance/preview", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const mode = parseSyncMode(c.req.query("mode"));
    const limit = parseBatchSize(c.req.query("limit"));
    const refreshWindowDays = parsePositiveInteger(c.req.query("refreshWindowDays"));

    const refusal = refuseUnanswerable({ refreshWindowDays });
    if (refusal) return c.json(validationFailedResponse(refusal), 400);

    const summary = await services.previewMaintenanceSync({ mode, limit, refreshWindowDays });
    return c.json(summary);
  });

  app.get("/feed-rows", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const filter = parseFeedRowFilter(c.req.query("filter"));
    const search = c.req.query("search")?.trim();
    const limit = parseBatchSize(c.req.query("limit"));
    const refreshWindowDays = parsePositiveInteger(c.req.query("refreshWindowDays"));

    const refusal = refuseUnanswerable({ refreshWindowDays, search });
    if (refusal) return c.json(validationFailedResponse(refusal), 400);

    return c.json(await services.listFeedRows({ filter, search, limit, refreshWindowDays }));
  });

  app.post("/maintenance/sync-jobs", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const body = await c.req.json().catch(() => ({}));
    const mode = parseSyncMode((body as { mode?: unknown }).mode);
    const limit = parseBatchSize((body as { limit?: unknown }).limit);
    const refreshWindowDays = parsePositiveInteger((body as { refreshWindowDays?: unknown }).refreshWindowDays);

    const refusal = refuseUnanswerable({ refreshWindowDays });
    if (refusal) return c.json(validationFailedResponse(refusal), 400);

    const result = await services.enqueueMaintenanceSyncJob({ mode, limit, refreshWindowDays }, access.context);
    return c.json(
      {
        summary: result.summary,
        job: result.job ? toGoogleShoppingFullSyncJobStatus(result.job) : null,
      },
      result.job ? 202 : 200,
    );
  });

  app.get("/diagnostics/snapshot", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const limit = parseBatchSize(c.req.query("limit"));

    return c.json(await services.getDiagnosticsSnapshot({ limit }));
  });

  app.post("/diagnostics/refresh-jobs", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const body = await c.req.json().catch(() => ({}));
    const mode = parseSyncMode((body as { mode?: unknown }).mode);
    const batchSize = parseBatchSize((body as { batchSize?: unknown }).batchSize);

    const job = await services.enqueueDiagnosticsRefreshJob({ mode, batchSize }, access.context);
    return c.json(toGoogleShoppingFullSyncJobStatus(job), 202);
  });

  app.get("/sync-jobs/:jobId", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const job = await services.getFullSyncJob(c.req.param("jobId"));
    if (!job) {
      return c.json(
        { error: { code: "not_found", message: t("discovery.googleShoppingOperations.api.syncJob.notFound") } },
        404,
      );
    }

    return c.json(toGoogleShoppingFullSyncJobStatus(job));
  });

  app.get("/sync-jobs/:jobId/events", async (c) => {
    const access = requireGoogleShoppingSyncAccess(c);
    if (access.response) {
      return access.response;
    }

    const jobId = c.req.param("jobId");
    const job = await services.getFullSyncJob(jobId);
    if (!job) {
      return c.json(
        { error: { code: "not_found", message: t("discovery.googleShoppingOperations.api.syncJob.notFound") } },
        404,
      );
    }

    return createDurableJobEventStream({
      request: c.req.raw,
      signal: c.req.raw.signal,
      streamLimitKey: `google-shopping:${access.context.audit.forAccountId}`,
      loadEvents: async (afterSequence) =>
        (await services.listFullSyncJobEvents(jobId, afterSequence)).map((event) => ({
          sequence: event.sequence,
          eventName: event.eventName,
          data: event.job,
        })),
      loadCurrentSnapshot: async () => {
        const current = await services.getFullSyncJob(jobId);
        return current ? toGoogleShoppingFullSyncJobStatus(current) : null;
      },
      waitForEvents: (_afterSequence, signal) => services.waitForFullSyncJobEvents(jobId, signal),
      isTerminal: (event) => event.data.status === "completed" || event.data.status === "failed",
      isTerminalSnapshot: (snapshot) => snapshot.status === "completed" || snapshot.status === "failed",
    });
  });

  return app;
}

const FIRST_CUTOFF = Date.parse("0001-01-01T00:00:00Z");

/** What no row can answer: a window that starts before the first year, and text PostgreSQL cannot hold. */
function refuseUnanswerable(input: Readonly<{ refreshWindowDays?: number; search?: string }>): string | null {
  const cutoff = Date.now() - (input.refreshWindowDays ?? 0) * 24 * 60 * 60 * 1000;
  if (cutoff < FIRST_CUTOFF) return "Invalid time value";
  return input.search?.includes("\0") ? "The search holds a character no row can have." : null;
}

function requireGoogleShoppingSyncAccess(c: {
  get(key: "actor"): DiscoveryApiEnv["Variables"]["actor"];
  get(key: "context"): DiscoveryApiEnv["Variables"]["context"];
}): AccessResult {
  const actor = c.get("actor");
  if (!actor) {
    return {
      context: null,
      response: Response.json(
        {
          error: { code: "authentication_required", message: t("discovery.googleShoppingOperations.api.authRequired") },
        },
        { status: 401 },
      ),
    };
  }

  if (!actor.permissions.includes("google-shopping.manage")) {
    return {
      context: null,
      response: Response.json(
        {
          error: {
            code: "authorization_forbidden",
            message: t("discovery.googleShoppingOperations.api.accessRequired"),
          },
        },
        { status: 403 },
      ),
    };
  }

  const context = c.get("context");
  if (!context) {
    return {
      context: null,
      response: Response.json(
        {
          error: {
            code: "authentication_required",
            message: t("discovery.googleShoppingOperations.api.authContextRequired"),
          },
        },
        { status: 401 },
      ),
    };
  }

  return { context, response: null };
}

function parseSyncMode(value: unknown): GoogleShoppingSyncMode {
  return value === "live" ? "live" : "dry-run";
}

function parseFeedRowFilter(value: unknown): GoogleShoppingFeedRowFilter {
  return value === "eligible" ||
    value === "excluded" ||
    value === "failed" ||
    value === "disapproved" ||
    value === "pending-delete" ||
    value === "nearing-refresh" ||
    value === "stale" ||
    value === "pending-diagnostics"
    ? value
    : "all";
}

function parseBatchSize(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

function parsePositiveInteger(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

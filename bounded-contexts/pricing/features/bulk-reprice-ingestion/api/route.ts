import { Hono, type Context } from "hono";
import { createDurableJobEventStream } from "@chase-sets/platform-runtime/durable-job-events";
import type { PricingApiEnv } from "../../../api";
import { buildBulkRepriceCsvTemplate } from "../domain/csv";
import { t } from "../ui/localization/translator";
import {
  BulkRepriceAttemptConflictError,
  BulkRepriceIngestionDomainError,
  toBulkRepriceJobStatus,
  type BulkRepriceIngestionServices,
} from "./runtime";

function requireBulkRepriceAccess(c: { get(key: "actor"): PricingApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("pricing.features.bulkRepriceIngestion.api.route.authentication.required"),
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      ),
    };
  }

  if (!actor.permissions.includes("listings.manage")) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authorization_forbidden",
            message: t("pricing.features.bulkRepriceIngestion.api.route.forbidden"),
          },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    };
  }

  return { actor, response: null };
}

/** Answers a refusal in its own words. Any other error goes to the host, which logs it and answers a general 500. */
function refusalResponse(c: Context<PricingApiEnv>, error: unknown) {
  if (error instanceof BulkRepriceAttemptConflictError) {
    return c.json({ error: { code: "attempt_conflict", message: error.message } }, 409);
  }
  if (error instanceof BulkRepriceIngestionDomainError) {
    return c.json({ error: { code: "validation_failed", message: error.message } }, 400);
  }
  throw error;
}

type BulkRepriceJsonRowInput = Readonly<{ sellerSku?: unknown; listingId?: unknown; newPriceAmount?: unknown }>;

async function parseCreateJobRequest(
  c: Context<PricingApiEnv>,
): Promise<Readonly<{ csvText?: string; rows?: readonly BulkRepriceJsonRowInput[]; sourceFilename: string | null }>> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const formData = await c.req.formData();
    const file = formData.get("file");
    const uploadedFile = file instanceof File ? file : null;
    const csvText = uploadedFile ? await uploadedFile.text() : String(formData.get("csvText") ?? "");
    const sourceFilename = uploadedFile
      ? uploadedFile.name
      : String(formData.get("sourceFilename") ?? "").trim() || null;
    return { csvText, sourceFilename };
  }

  const body = (await c.req.json().catch(() => ({}))) as Readonly<{
    csvText?: unknown;
    rows?: readonly (BulkRepriceJsonRowInput | null)[];
    sourceFilename?: unknown;
  }>;
  return {
    csvText: typeof body.csvText === "string" ? body.csvText : undefined,
    rows: Array.isArray(body.rows) ? body.rows.map((row) => row ?? {}) : undefined,
    sourceFilename: typeof body.sourceFilename === "string" ? body.sourceFilename : null,
  };
}

export function createBulkRepriceIngestionRoutes(services: BulkRepriceIngestionServices) {
  const app = new Hono<PricingApiEnv>();

  // The policy flag gates the whole mounted route tree, including the CSV
  // template and read endpoints. Disabled means the removable on-ramp is not
  // an addressable product surface, not merely that writes happen to fail.
  app.use("*", async (c, next) => {
    const policy = await services.resolvePolicy();
    if (!policy.enabled) {
      return c.notFound();
    }
    await next();
  });

  // Whether bulk reprice is on: the tree answers this only while the flag is on (404 otherwise),
  // so a surface can hide its links and its page instead of offering a form that fails.
  app.get("/", (c) => {
    if (!c.get("actor")) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("pricing.features.bulkRepriceIngestion.api.route.authentication.required"),
          },
        },
        401,
      );
    }
    return c.json({ enabled: true });
  });

  app.get("/template.csv", (c) =>
    c.body(buildBulkRepriceCsvTemplate(), 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="chase-sets-bulk-reprice-template.csv"',
    }),
  );

  app.post("/", async (c) => {
    const access = requireBulkRepriceAccess(c);
    if (access.response) {
      return access.response;
    }

    const rateLimit = await services.checkCreateJobRateLimit(access.actor.accountId);
    if (rateLimit.limited) {
      return c.json(
        {
          error: {
            code: "rate_limited",
            message: t("pricing.features.bulkRepriceIngestion.api.route.rate.limited"),
          },
        },
        429,
        { "Retry-After": String(rateLimit.retryAfterSeconds) },
      );
    }

    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("pricing.features.bulkRepriceIngestion.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const body = await parseCreateJobRequest(c).catch(() => null);
    if (!body) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("pricing.features.bulkRepriceIngestion.api.route.request.failed"),
          },
        },
        400,
      );
    }

    try {
      const job = await services.enqueueJob(
        {
          accountId: access.actor.accountId,
          csvText: body.csvText,
          rows: body.rows,
          sourceFilename: body.sourceFilename,
          idempotencyKey: c.req.header("Idempotency-Key") || undefined,
        },
        context,
      );
      return c.json(toBulkRepriceJobStatus(job), 202);
    } catch (error) {
      return refusalResponse(c, error);
    }
  });

  app.get("/jobs/:jobId", async (c) => {
    const access = requireBulkRepriceAccess(c);
    if (access.response) {
      return access.response;
    }

    const job = await services.getJob(c.req.param("jobId"));
    if (!job || job.payload.accountId !== access.actor.accountId) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("pricing.features.bulkRepriceIngestion.api.route.job.not.found"),
          },
        },
        404,
      );
    }

    return c.json(toBulkRepriceJobStatus(job));
  });

  app.get("/jobs/:jobId/events", async (c) => {
    const access = requireBulkRepriceAccess(c);
    if (access.response) {
      return access.response;
    }

    const jobId = c.req.param("jobId");
    const job = await services.getJob(jobId);
    if (!job || job.payload.accountId !== access.actor.accountId) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("pricing.features.bulkRepriceIngestion.api.route.job.not.found"),
          },
        },
        404,
      );
    }

    return createDurableJobEventStream({
      request: c.req.raw,
      signal: c.req.raw.signal,
      streamLimitKey: `account:${access.actor.accountId}`,
      loadEvents: async (afterSequence) => {
        const events = await services.listJobEvents(jobId, afterSequence);
        const isEnded = (status: string) => status === "completed" || status === "failed";
        // The stored event keeps the state of the moment the job ended. Later results change the counts, so an ended
        // job's event answers what a read of the job does.
        const ended = events.some((event) => isEnded(event.job.status)) ? await services.getJob(jobId) : null;
        return events.map((event) => ({
          sequence: event.sequence,
          eventName: event.eventName,
          data: ended && isEnded(event.job.status) ? toBulkRepriceJobStatus(ended) : event.job,
        }));
      },
      loadCurrentSnapshot: async () => {
        const current = await services.getJob(jobId);
        return current && current.payload.accountId === access.actor.accountId ? toBulkRepriceJobStatus(current) : null;
      },
      waitForEvents: (_afterSequence, signal) => services.waitForJobEvents(jobId, signal),
      isTerminal: (event) => event.data.status === "completed" || event.data.status === "failed",
      isTerminalSnapshot: (snapshot) => snapshot.status === "completed" || snapshot.status === "failed",
    });
  });

  app.post("/jobs/:jobId/cancel", async (c) => {
    const access = requireBulkRepriceAccess(c);
    if (access.response) {
      return access.response;
    }

    try {
      const job = await services.cancelJob(c.req.param("jobId"), access.actor.accountId);
      return c.json(toBulkRepriceJobStatus(job));
    } catch (error) {
      return refusalResponse(c, error);
    }
  });

  app.get("/jobs/:jobId/results.csv", async (c) => {
    const access = requireBulkRepriceAccess(c);
    if (access.response) {
      return access.response;
    }

    const job = await services.getJob(c.req.param("jobId"));
    if (!job || job.payload.accountId !== access.actor.accountId) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("pricing.features.bulkRepriceIngestion.api.route.job.not.found"),
          },
        },
        404,
      );
    }

    const csv = await services.getResultsCsv(c.req.param("jobId"));
    return c.body(csv, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="bulk-reprice-${c.req.param("jobId")}-results.csv"`,
    });
  });

  return app;
}

import { Hono, type Context, type Next } from "hono";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { t } from "../ui/localization/translator";
import {
  ScopeSyncBatchBlockedPreviewError,
  ScopeSyncBatchOverlapError,
  ScopeSyncBatchStalePreviewError,
  type ScopeSyncBatchBudget,
  type ScopeSyncBatchSelection,
} from "../domain/batch";
import type { ScopeSyncBatchServices } from "./runtime";
import { HeldSetExportError } from "../domain/held-set-export";
import { readHeldSetExportUpload } from "./held-set-upload";
import type { ResolvedActor } from "@chase-sets/auth-context";
import { resolvePublicRequestOrigin } from "@chase-sets/platform-runtime/http";
import { CountAcquisitionRefused, CountPeriodCapRefused } from "../domain/count-acquisition";
import { z } from "zod";

type Env = { Variables: { context: EventStoreContext; actor: ResolvedActor | null } };
// Count commands need a same-origin platform-admin with Catalog access.
async function adminCountAccess(c: Context<Env>, next: Next) {
  c.header("Cache-Control", "no-store");
  const actor = c.get("actor");
  if (!actor) return c.json({ error: { code: "unauthenticated" } }, 401);
  if (
    actor.roleKey !== "platform-admin" ||
    !actor.permissions.includes(c.req.method === "GET" ? "catalog.view" : "catalog.manage")
  )
    return c.json({ error: { code: "forbidden" } }, 403);
  if (
    c.req.method !== "GET" &&
    (c.req.header("origin") !== resolvePublicRequestOrigin(c.req.raw) ||
      c.req.header("sec-fetch-site") === "cross-site")
  )
    return c.json({ error: { code: "forbidden" } }, 403);
  await next();
}

export function scopeSyncBatchRoutes(services: ScopeSyncBatchServices) {
  const app = new Hono<Env>();
  app.use("/counts/*", adminCountAccess);
  app.onError((error, c) => {
    if (error instanceof CountPeriodCapRefused)
      return c.json({ error: { code: error.code, message: error.message, decision: error.decision } }, 409);
    if (error instanceof CountAcquisitionRefused)
      return c.json({ error: { code: error.code, message: error.message } }, 409);
    if (error instanceof ScopeSyncBatchOverlapError)
      return c.json({ error: { code: error.code, message: error.message, batchId: error.batchId } }, 409);
    if (error instanceof z.ZodError) return c.json({ error: { code: "invalid-count-request" } }, 400);
    throw error;
  });
  app.post("/counts/quote", async (c) => {
    const body = z
      .object({ selection: z.unknown(), cap: z.number().int().min(0).max(10_000).optional() })
      .strict()
      .parse(await c.req.json());
    try {
      return c.json(
        await services.quoteCounts({
          selection: parseSelection(body.selection),
          cap: body.cap,
          context: c.get("context"),
        }),
      );
    } catch (error) {
      if (error instanceof CountAcquisitionRefused && error.quoteReason)
        return c.json({ error: { code: error.code, message: error.message, reason: error.quoteReason } }, 409);
      throw error;
    }
  });
  app.post("/counts/acquire", async (c) => {
    const { periodReserve, ...body } = z
      .object({
        quoteId: z.uuid(),
        fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        admission: z.literal("whole-quote").optional(),
        // Validated by the staging period gate, which refuses an invalid reserve as unknown U.
        periodReserve: z.unknown().optional(),
      })
      .strict()
      .parse(await c.req.json());
    return c.json(
      await services.acquireCounts({
        ...body,
        ...(periodReserve === undefined
          ? {}
          : { periodAuthority: { kind: "reserve" as const, reserve: periodReserve } }),
        context: c.get("context"),
      }),
    );
  });
  app.get("/counts/quote/:quoteId", async (c) => {
    const quoteId = z.uuid().parse(c.req.param("quoteId"));
    const query = z
      .object({ view: z.literal("preparation").optional() })
      .strict()
      .parse(c.req.query());
    return c.json(await services.getCountQuote({ quoteId, ...query, context: c.get("context") }));
  });

  app.post("/resolve-held-sets", async (c) => {
    try {
      const bytes = await readHeldSetExportUpload(c.req.raw);
      return c.json(await services.resolveHeldSets({ bytes, context: c.get("context") }));
    } catch (error) {
      if (error instanceof HeldSetExportError) {
        return c.json(
          { error: { code: error.code, message: error.message } },
          error.code === "upload-too-large" ? 413 : 400,
        );
      }
      throw error;
    }
  });

  app.post("/preview", async (c) => {
    const body = await c.req.json<unknown>();
    const request = parsePreviewRequest(body);
    return c.json(await services.preview({ ...request, context: c.get("context") }));
  });

  app.post("/confirm", async (c) => {
    try {
      const body = await c.req.json<unknown>();
      const request = parseConfirmRequest(body);
      return c.json(await services.confirm({ ...request, context: c.get("context") }), 202);
    } catch (error) {
      if (error instanceof ScopeSyncBatchStalePreviewError || error instanceof ScopeSyncBatchBlockedPreviewError) {
        return c.json(
          {
            error: { code: error.code, message: error.message },
            currentPreview: error.currentPreview,
          },
          409,
        );
      }
      throw error;
    }
  });

  app.get("/:batchId", async (c) => {
    const batch = await services.get({ batchId: c.req.param("batchId"), context: c.get("context") });
    return batch
      ? c.json(batch)
      : c.json(
          { error: { code: "not_found", message: t("catalog.features.scopeSyncBatches.api.route.not.found") } },
          404,
        );
  });

  // Stops the batch's imports only. A candidate promotion is its own job:
  // POST /source-observations/merge-candidate-bulk-jobs/:jobId/cancel.
  app.post("/:batchId/cancel", async (c) => {
    const batch = await services.cancel({ batchId: c.req.param("batchId"), context: c.get("context") });
    return batch
      ? c.json(batch)
      : c.json(
          { error: { code: "not_found", message: t("catalog.features.scopeSyncBatches.api.route.not.found") } },
          404,
        );
  });
  app.post("/:batchId/resume", async (c) => {
    const batch = await services.resume({ batchId: c.req.param("batchId"), context: c.get("context") });
    return batch
      ? c.json(batch)
      : c.json(
          { error: { code: "not_found", message: t("catalog.features.scopeSyncBatches.api.route.not.found") } },
          404,
        );
  });
  app.post("/:batchId/units/:scopeRecordId/retry", async (c) => {
    const batch = await services.retryUnit({
      batchId: c.req.param("batchId"),
      scopeRecordId: c.req.param("scopeRecordId"),
      context: c.get("context"),
    });
    return batch
      ? c.json(batch)
      : c.json(
          { error: { code: "not_found", message: t("catalog.features.scopeSyncBatches.api.route.not.found") } },
          404,
        );
  });

  return app;
}

export function parsePreviewRequest(input: unknown): {
  selection: ScopeSyncBatchSelection;
  budget?: Partial<ScopeSyncBatchBudget> | null;
  importAgain: boolean;
} {
  const body = record(input, t("catalog.features.scopeSyncBatches.api.route.request.body.required"));
  if (body.importAgain !== undefined && typeof body.importAgain !== "boolean")
    throw new Error(t("catalog.features.scopeSyncBatches.api.route.import.again.invalid"));
  return {
    selection: parseSelection(body.selection),
    budget: optionalRecord(body.budget) as Partial<ScopeSyncBatchBudget>,
    importAgain: body.importAgain === true,
  };
}

export function parseConfirmRequest(input: unknown) {
  const request = parsePreviewRequest(input);
  const body = record(input, t("catalog.features.scopeSyncBatches.api.route.request.body.required"));
  const planFingerprint = stringValue(
    body.planFingerprint,
    t("catalog.features.scopeSyncBatches.api.route.plan.fingerprint.required"),
  );
  // The plan fingerprint is the same for every preview of an unchanged plan, so the preview's time tells a repeated
  // confirm from a new choice to import again.
  const previewedAt = request.importAgain ? Date.parse(optionalString(body.previewedAt) ?? "") : undefined;
  if (Number.isNaN(previewedAt))
    throw new Error(t("catalog.features.scopeSyncBatches.api.route.previewed.at.required"));
  return {
    ...request,
    planFingerprint,
    previewedAt: previewedAt === undefined ? undefined : new Date(previewedAt).toISOString(),
  };
}

export function parseSelection(input: unknown): ScopeSyncBatchSelection {
  const selection = record(input, t("catalog.features.scopeSyncBatches.api.route.selection.required"));
  if (selection.mode === "ids") {
    if (!Array.isArray(selection.scopeRecordIds)) {
      throw new Error(t("catalog.features.scopeSyncBatches.api.route.scope.record.ids.must.be.array"));
    }
    return {
      mode: "ids",
      scopeRecordIds: selection.scopeRecordIds.map((id) =>
        stringValue(id, t("catalog.features.scopeSyncBatches.api.route.scope.record.id.required")),
      ),
    };
  }
  if (selection.mode === "matching-scope") {
    const query = optionalRecord(selection.query);
    const scopeKind = optionalString(query.scopeKind);
    if (scopeKind && !["product-line", "series", "expansion", "set"].includes(scopeKind)) {
      throw new Error(t("catalog.features.scopeSyncBatches.api.route.scope.kind.invalid"));
    }
    return {
      mode: "matching-scope",
      query: {
        productDomain: optionalString(query.productDomain),
        scopeKind: scopeKind as "product-line" | "series" | "expansion" | "set" | null,
        languageCode: optionalString(query.languageCode),
      },
    };
  }
  throw new Error(t("catalog.features.scopeSyncBatches.api.route.selection.mode.invalid"));
}

function record(input: unknown, message: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error(message);
  return input as Record<string, unknown>;
}

function optionalRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function stringValue(input: unknown, message: string): string {
  if (typeof input !== "string" || !input.trim()) throw new Error(message);
  return input.trim();
}

function optionalString(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

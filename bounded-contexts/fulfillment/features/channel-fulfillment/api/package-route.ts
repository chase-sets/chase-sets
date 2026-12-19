import { Hono } from "hono";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { FulfillmentApiEnv } from "../../../api";

type Service = Readonly<{
  pack: (
    actor: ResolvedActor,
    context: EventStoreContext,
    input: Readonly<{
      packageId: string;
      attempt: string;
      expectedVersion: number;
      mode: "all" | "line";
      counts?: Readonly<Record<string, number>>;
    }>,
  ) => Promise<unknown>;
  dispatch: (
    actor: ResolvedActor,
    context: EventStoreContext,
    input: Readonly<{ packageId: string; attempt: string; expectedVersion: number; idempotencyKey: string }>,
  ) => Promise<unknown>;
  retryTracking?: (
    actor: ResolvedActor,
    context: EventStoreContext,
    input: Readonly<{
      packageId: string;
      recordId: string;
      attempt: string;
      expectedVersion: number;
      attemptKey: string;
    }>,
  ) => Promise<unknown>;
}>;

function requestBody(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function expectedVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function attempt(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

function idempotency(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

export function createChannelPackageRoutes(service: Service | undefined) {
  const app = new Hono<FulfillmentApiEnv>();
  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!actor.permissions.includes("fulfillment.view"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    if (!service) return c.json({ error: { code: "package_shipping_unavailable" } }, 503);
    c.header("Cache-Control", "private, no-store");
    return next();
  });

  app.post("/:packageId/pack", async (c) => {
    const actor = c.get("actor")!;
    if (!actor.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const context = c.get("context");
    const body = await c.req.json().catch(() => null);
    if (!context || !requestBody(body) || !attempt(body.attempt) || !expectedVersion(body.expectedVersion))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const mode = body.mode ?? "all";
    if (mode !== "all" && mode !== "line") return c.json({ error: { code: "validation_failed" } }, 400);
    const counts = body.counts;
    if (
      counts !== undefined &&
      (!requestBody(counts) || Object.values(counts).some((value) => !Number.isSafeInteger(value)))
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      return c.json(
        await service!.pack(actor, context, {
          packageId: c.req.param("packageId"),
          attempt: body.attempt,
          expectedVersion: body.expectedVersion,
          mode,
          counts: counts as Record<string, number> | undefined,
        }),
      );
    } catch (error) {
      return c.json({ error: { code: error instanceof Error ? error.message : "package_pack_failed" } }, 409);
    }
  });

  app.post("/:packageId/dispatch", async (c) => {
    const actor = c.get("actor")!;
    if (!actor.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const context = c.get("context");
    const body = await c.req.json().catch(() => null);
    if (
      !context ||
      !requestBody(body) ||
      !attempt(body.attempt) ||
      !expectedVersion(body.expectedVersion) ||
      !idempotency(body.idempotencyKey)
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      return c.json(
        await service!.dispatch(actor, context, {
          packageId: c.req.param("packageId"),
          attempt: body.attempt,
          expectedVersion: body.expectedVersion,
          idempotencyKey: body.idempotencyKey,
        }),
      );
    } catch (error) {
      return c.json({ error: { code: error instanceof Error ? error.message : "package_dispatch_failed" } }, 409);
    }
  });

  app.post("/:packageId/write-back/:recordId/retry", async (c) => {
    const actor = c.get("actor")!;
    if (!actor.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const context = c.get("context");
    if (!service?.retryTracking) return c.json({ error: { code: "package_shipping_unavailable" } }, 503);
    const body = await c.req.json().catch(() => null);
    if (
      !context ||
      !requestBody(body) ||
      !attempt(body.attempt) ||
      !expectedVersion(body.expectedVersion) ||
      !idempotency(body.attemptKey)
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    try {
      return c.json(
        await service!.retryTracking(actor, context, {
          packageId: c.req.param("packageId"),
          recordId: c.req.param("recordId"),
          attempt: body.attempt,
          expectedVersion: body.expectedVersion,
          attemptKey: body.attemptKey,
        }),
      );
    } catch (error) {
      return c.json({ error: { code: error instanceof Error ? error.message : "tracking_retry_failed" } }, 409);
    }
  });
  return app;
}

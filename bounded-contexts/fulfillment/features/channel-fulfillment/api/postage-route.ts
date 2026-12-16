import { Hono, type Context } from "hono";
import type { FulfillmentApiEnv } from "../../../api";
import { t } from "../ui/localization/translator";
import type { createChannelPostage } from "./postage";

type Postage = ReturnType<typeof createChannelPostage>;

const recordId = /^cfr_[a-f0-9]{64}$/;
const attemptId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digestValue = /^[a-f0-9]{64}$/;
const cursorValue = /^[a-f0-9]{128}$/;

function body(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  return Object.keys(record).every((key) => keys.includes(key)) && keys.every((key) => key in record) ? record : null;
}

function recordIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 100 &&
    new Set(value).size === value.length &&
    value.every((id) => typeof id === "string" && recordId.test(id))
  );
}

/** The orders a seller chose to ship on their own: absent, or record ids. */
function separateIds(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.length <= 100 && value.every((id) => typeof id === "string" && recordId.test(id)))
  );
}

/** A body with exactly `keys`, plus `separate` when sent. */
function selection(input: unknown, keys: readonly string[]) {
  return body(input, [...keys, "separate"]) ?? body(input, keys);
}

function writer(c: Context<FulfillmentApiEnv>) {
  const actor = c.get("actor")!;
  const context = c.get("context");
  if (
    !context ||
    context.audit.performedByUserId !== actor.userId ||
    context.audit.forAccountId !== actor.accountId ||
    context.tenantId !== actor.tenantId
  )
    return null;
  return { actor, context };
}

function failure(c: Context<FulfillmentApiEnv>, error: string | undefined, extra: Record<string, unknown> = {}) {
  switch (error) {
    case "sources_unavailable":
    case "rates_unavailable":
      c.header("Retry-After", "5");
      return c.json(
        {
          error: {
            code: error,
            message: t("fulfillment.features.channelFulfillment.postage.ratesUnavailable"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.ratesUnavailableAction"),
          },
        },
        503,
      );
    case "too_many":
      return c.json(
        {
          error: {
            code: error,
            message: t("fulfillment.features.channelFulfillment.postage.tooMany"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.tooManyAction"),
          },
        },
        400,
      );
    case "rates_changed":
    case "cannot_buy":
      return c.json(
        {
          error: {
            code: error,
            message: t("fulfillment.features.channelFulfillment.postage.reviewChanged"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.reviewChangedAction"),
          },
          ...extra,
        },
        409,
      );
    default:
      return c.json(
        {
          error: {
            code: "selection_unavailable",
            message: t("fulfillment.features.channelFulfillment.postage.stale"),
            nextAction: t("fulfillment.features.channelFulfillment.picks.refresh"),
          },
        },
        409,
      );
  }
}

/** Reviews and buys USPS labels for a seller's selected channel orders as one batch. */
export function createChannelPostageRoutes(postage: Postage | undefined) {
  const app = new Hono<FulfillmentApiEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!actor.permissions.includes("fulfillment.view"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    if (!postage) return failure(c, "sources_unavailable");
    return next();
  });
  app.post("/ready", async (c) => {
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const sent = await c.req.json().catch(() => null);
    const input = body(sent, ["cursor"]) ?? body(sent, []);
    if (!input || ("cursor" in input && (typeof input.cursor !== "string" || !cursorValue.test(input.cursor))))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.ready(scope.actor, scope.context, input.cursor as string | undefined);
    if (!result) return failure(c, "sources_unavailable");
    if ("error" in result)
      return failure(c, result.error === "pick_summary_catching_up" ? "sources_unavailable" : "selection_unavailable");
    return c.json(result);
  });
  app.post("/preview", async (c) => {
    const input = selection(await c.req.json().catch(() => null), ["recordIds"]);
    if (!input || !recordIds(input.recordIds) || !separateIds(input.separate))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.preview(c.get("actor")!, input.recordIds, input.separate ?? []);
    if ("error" in result) return failure(c, result.error);
    return c.json(result);
  });
  app.post("/buy", async (c) => {
    if (!c.get("actor")!.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input = selection(await c.req.json().catch(() => null), ["recordIds", "attempt", "digest"]);
    if (
      !input ||
      !recordIds(input.recordIds) ||
      !separateIds(input.separate) ||
      typeof input.attempt !== "string" ||
      !attemptId.test(input.attempt) ||
      typeof input.digest !== "string" ||
      !digestValue.test(input.digest)
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.buy(scope.actor, scope.context, {
      recordIds: input.recordIds,
      attempt: input.attempt,
      digest: input.digest,
      separate: input.separate ?? [],
    });
    if ("error" in result) return failure(c, result.error, "preview" in result ? { preview: result.preview } : {});
    return c.json(result);
  });
  app.post("/batch", async (c) => {
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input = body(await c.req.json().catch(() => null), ["attempt"]);
    if (!input || typeof input.attempt !== "string" || !attemptId.test(input.attempt))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.batch(scope.actor, scope.context, input.attempt);
    if (!result) return c.json({ error: { code: "not_found" } }, 404);
    return c.json(result);
  });
  app.post("/documents", async (c) => {
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input = body(await c.req.json().catch(() => null), ["attempt"]);
    if (!input || typeof input.attempt !== "string" || !attemptId.test(input.attempt))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.documents(scope.actor, scope.context, input.attempt);
    if (!result) return c.json({ error: { code: "not_found" } }, 404);
    if ("error" in result) return failure(c, result.error);
    return c.json(result);
  });
  app.post("/check", async (c) => {
    if (!c.get("actor")!.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input = body(await c.req.json().catch(() => null), ["attempt", "recordId"]);
    if (
      !input ||
      typeof input.attempt !== "string" ||
      !attemptId.test(input.attempt) ||
      typeof input.recordId !== "string" ||
      !recordId.test(input.recordId)
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.check(scope.actor, scope.context, input.attempt, input.recordId);
    if (!result) return c.json({ error: { code: "not_found" } }, 404);
    return c.json(result);
  });
  return app;
}

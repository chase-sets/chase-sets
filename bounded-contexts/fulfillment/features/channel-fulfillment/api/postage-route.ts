import { Hono, type Context } from "hono";
import type { FulfillmentApiEnv } from "../../../api";
import { channelPostageServices, weighedOunces, type ChannelPostageService } from "../domain/postage";
import { t } from "../ui/localization/translator";
import { labelSheetPartPackages, labelSheetSizes, type LabelSheetSize } from "./label-sheets";
import type { PostageProviderMode } from "@chase-sets/postage-labels";
import type { createChannelPostage } from "./postage";
import { maxPostageOrders } from "./postage-contract";

type Postage = ReturnType<typeof createChannelPostage>;

const recordId = /^cfr_[a-f0-9]{64}$/;
const attemptId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digestValue = /^[a-f0-9]{64}$/;
const cursorValue = /^[a-f0-9]{128}$/;
const postageModes = ["test", "production"] as const satisfies readonly PostageProviderMode[];
/** How many label sheets of each size and mode the largest batch prints as. */
const maxSheetParts = Math.ceil(maxPostageOrders / labelSheetPartPackages);

function body(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  return Object.keys(record).every((key) => keys.includes(key)) && keys.every((key) => key in record) ? record : null;
}

function recordIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= maxPostageOrders &&
    new Set(value).size === value.length &&
    value.every((id) => typeof id === "string" && recordId.test(id))
  );
}

/** The orders a seller chose to ship on their own: absent, or record ids. */
function separateIds(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= maxPostageOrders &&
      value.every((id) => typeof id === "string" && recordId.test(id)))
  );
}

/**
 * What the seller's scale read for packages, by each package's first order: absent, or at most one
 * weight per order a review takes, in ounces to the tenth, above zero and at most 70 pounds.
 */
function weightsOf(value: unknown): value is Record<string, number> | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= maxPostageOrders &&
    entries.every(([id, ounces]) => recordId.test(id) && typeof ounces === "number" && weighedOunces(ounces) === ounces)
  );
}

/** The service a seller chose for packages, by each package's first order: absent, or USPS services sold here. */
function servicesOf(value: unknown): value is Record<string, ChannelPostageService> | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= maxPostageOrders &&
    entries.every(
      ([id, service]) => recordId.test(id) && channelPostageServices.includes(service as ChannelPostageService),
    )
  );
}

/** What a seller may choose about the packages of their selection. */
const choices = ["separate", "weights", "services"] as const;

/** A body with exactly `keys`, plus any of `optional` when sent: the seller's `choices` by default. */
function selection(input: unknown, keys: readonly string[], optional: readonly string[] = choices) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  return keys.every((key) => key in record) &&
    Object.keys(record).every((key) => keys.includes(key) || optional.includes(key))
    ? record
    : null;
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
    case "labels_unavailable":
      c.header("Retry-After", "5");
      return c.json(
        {
          error: {
            code: error,
            message: t("fulfillment.features.channelFulfillment.postage.sheetUnavailable"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.sheetUnavailableAction"),
          },
        },
        503,
      );
    case "no_labels":
      return c.json(
        {
          error: {
            code: error,
            message: t("fulfillment.features.channelFulfillment.postage.sheetEmpty"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.sheetEmptyAction"),
          },
        },
        404,
      );
    case "not_voidable":
      return c.json(
        {
          error: {
            code: error,
            message: t("fulfillment.features.channelFulfillment.postage.notVoidable"),
            nextAction: t("fulfillment.features.channelFulfillment.postage.notVoidableAction"),
          },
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
    // A review keeps the rates it gets, as the seller who asked, so it runs in their own context.
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const sent = await c.req.json().catch(() => null);
    // An attempt alone asks for the review it kept when the wallet could not cover it.
    const kept = body(sent, ["attempt"]);
    if (kept) {
      if (typeof kept.attempt !== "string" || !attemptId.test(kept.attempt))
        return c.json({ error: { code: "validation_failed" } }, 400);
      const resumed = await postage!.resume(scope.actor, scope.context, kept.attempt);
      if (!resumed) return c.json({ error: { code: "not_found" } }, 404);
      if ("error" in resumed) return failure(c, resumed.error);
      return c.json(resumed);
    }
    const input = selection(sent, ["recordIds"], [...choices, "attempt"]);
    if (
      !input ||
      !recordIds(input.recordIds) ||
      !separateIds(input.separate) ||
      !weightsOf(input.weights) ||
      !servicesOf(input.services) ||
      (input.attempt !== undefined && (typeof input.attempt !== "string" || !attemptId.test(input.attempt)))
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await postage!.preview(
      scope.actor,
      scope.context,
      input.recordIds,
      input.separate ?? [],
      input.weights ?? {},
      input.attempt as string | undefined,
      input.services ?? {},
    );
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
      !weightsOf(input.weights) ||
      !servicesOf(input.services) ||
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
      weights: input.weights ?? {},
      services: input.services ?? {},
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
  app.post("/labels", async (c) => {
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input = selection(await c.req.json().catch(() => null), ["attempt", "size", "mode"], ["part"]);
    if (
      !input ||
      typeof input.attempt !== "string" ||
      !attemptId.test(input.attempt) ||
      !labelSheetSizes.includes(input.size as LabelSheetSize) ||
      !postageModes.includes(input.mode as PostageProviderMode) ||
      (input.part !== undefined &&
        (!Number.isSafeInteger(input.part) || (input.part as number) < 1 || (input.part as number) > maxSheetParts))
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    const size = input.size as LabelSheetSize;
    const mode = input.mode as PostageProviderMode;
    const part = (input.part as number | undefined) ?? 1;
    const result = await postage!.labels(scope.actor, scope.context, input.attempt, size, mode, part);
    if (!result) return c.json({ error: { code: "not_found" } }, 404);
    if ("error" in result) return failure(c, result.error);
    return c.body(new Uint8Array(result.pdf), 200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="labels-${size}-${mode}${part > 1 ? `-${part}` : ""}.pdf"`,
      "X-Label-Count": String(result.count),
    });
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
  app.post("/void", async (c) => {
    if (!c.get("actor")!.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const scope = writer(c);
    if (!scope) return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input = selection(await c.req.json().catch(() => null), ["attempt", "recordId"], ["withoutRefund"]);
    if (
      !input ||
      typeof input.attempt !== "string" ||
      !attemptId.test(input.attempt) ||
      typeof input.recordId !== "string" ||
      !recordId.test(input.recordId) ||
      (input.withoutRefund !== undefined && typeof input.withoutRefund !== "boolean")
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    const {
      attempt,
      recordId: id,
      withoutRefund,
    } = input as { attempt: string; recordId: string; withoutRefund?: boolean };
    const result = await postage!.void(scope.actor, scope.context, attempt, id, withoutRefund);
    if (!result) return c.json({ error: { code: "not_found" } }, 404);
    if ("error" in result) return failure(c, result.error);
    return c.json(result);
  });
  return app;
}

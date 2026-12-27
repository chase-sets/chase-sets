import { Hono } from "hono";
import type { FulfillmentApiEnv } from "../../../api";
import type { createChannelPickReader } from "../read-model/pick-orders";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PickAccess } from "../read-model/pick-queue";
import { pickSorts, type PickSelection, type PickSort } from "./pick-contract";
import type { createPickSession } from "./pick-session";
import { t } from "../ui/localization/translator";

function isSelection(input: unknown): input is PickSelection {
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).some((key) => key !== "recordIds" && key !== "counts" && key !== "sort") ||
    ("sort" in input && !pickSorts.some((sort) => sort === input.sort)) ||
    !("recordIds" in input) ||
    !Array.isArray(input.recordIds) ||
    !input.recordIds.length ||
    input.recordIds.length > 100 ||
    new Set(input.recordIds).size !== input.recordIds.length ||
    !input.recordIds.every((id) => typeof id === "string" && /^cfr_[a-f0-9]{64}$/.test(id))
  )
    return false;
  if (!("counts" in input)) return true;
  return (
    Array.isArray(input.counts) &&
    input.counts.length <= 50000 &&
    input.counts.every(
      (count: unknown) =>
        !!count &&
        typeof count === "object" &&
        Object.keys(count).length === 3 &&
        "rowId" in count &&
        typeof count.rowId === "string" &&
        /^[a-f0-9]{64}$/.test(count.rowId) &&
        "pickedQuantity" in count &&
        Number.isSafeInteger(count.pickedQuantity) &&
        "shortageQuantity" in count &&
        Number.isSafeInteger(count.shortageQuantity),
    )
  );
}

export function createChannelPickRoutes(
  reader: ReturnType<typeof createChannelPickReader> & {
    session?: ReturnType<typeof createPickSession>;
    /** How this person last chose to sort their lists. */
    sort?: (access: PickAccess, context: EventStoreContext) => Promise<PickSort | undefined>;
  },
) {
  const app = new Hono<FulfillmentApiEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!actor.permissions.includes("fulfillment.view"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    return next();
  });
  app.get("/ready", async (c) => {
    const cursor = c.req.query("cursor");
    if (cursor !== undefined && !/^[a-f0-9]{128}$/.test(cursor))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await reader.listReady(c.get("actor")!, cursor);
    if (!result) return c.json({ error: { code: "pick_sources_unavailable" } }, 503);
    if ("error" in result && result.error === "pick_summary_catching_up") {
      c.header("Retry-After", "3");
      return c.json({ error: { code: result.error } }, 503);
    }
    if ("error" in result)
      return c.json(
        { error: { code: result.error, message: t("fulfillment.features.channelFulfillment.picks.refresh") } },
        409,
      );
    return c.json(result);
  });
  app.post("/session", async (c) => {
    const actor = c.get("actor")!;
    const context = c.get("context");
    if (
      !context ||
      context.audit.performedByUserId !== actor.userId ||
      context.audit.forAccountId !== actor.accountId ||
      context.tenantId !== actor.tenantId
    )
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const request: unknown = await c.req.json().catch(() => null);
    if (!request || typeof request !== "object" || Array.isArray(request))
      return c.json({ error: { code: "validation_failed" } }, 400);
    const { revision, replace, ...selection } = request as Record<string, unknown>;
    const writing = revision !== undefined;
    if (writing && !actor.permissions.includes("fulfillment.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    if (
      !isSelection(selection) ||
      (revision !== undefined && (typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision))) ||
      writing !== (selection.counts !== undefined) ||
      (replace !== undefined && (replace !== true || !writing))
    )
      return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await reader.session?.(actor, context, selection, revision, replace === true);
    if (!result) return c.json({ error: { code: "pick_sources_unavailable" } }, 503);
    if ("error" in result) {
      if (result.error === "invalid_counts")
        return c.json(
          {
            error: {
              code: result.error,
              message: t("fulfillment.features.channelFulfillment.picks.counts"),
              nextAction: t("fulfillment.features.channelFulfillment.picks.checkCounts"),
            },
          },
          400,
        );
      return c.json(
        {
          error: {
            code: result.error,
            message:
              result.error === "progress_changed"
                ? t("fulfillment.features.channelFulfillment.picks.changed")
                : result.error === "rows_changed"
                  ? t("fulfillment.features.channelFulfillment.picks.rowsChanged")
                  : result.error === "selection_in_use"
                    ? t("fulfillment.features.channelFulfillment.picks.inUse")
                    : t("fulfillment.features.channelFulfillment.picks.stale"),
            nextAction:
              result.error === "selection_in_use"
                ? t("fulfillment.features.channelFulfillment.picks.resumeSaved")
                : t("fulfillment.features.channelFulfillment.picks.refresh"),
          },
        },
        409,
      );
    }
    return c.json(result);
  });
  app.post("/preview", async (c) => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!isSelection(input)) return c.json({ error: { code: "validation_failed" } }, 400);
    const actor = c.get("actor")!;
    const context = c.get("context");
    const sort = input.sort ?? (context ? await reader.sort?.(actor, context) : undefined);
    const result = await reader.select(actor, { ...input, sort });
    if (!result) return c.json({ error: { code: "pick_sources_unavailable" } }, 503);
    if ("error" in result) {
      const invalid = result.error === "invalid_counts";
      return c.json(
        {
          error: {
            code: result.error,
            message: invalid
              ? t("fulfillment.features.channelFulfillment.picks.counts")
              : t("fulfillment.features.channelFulfillment.picks.stale"),
            nextAction: invalid
              ? t("fulfillment.features.channelFulfillment.picks.checkCounts")
              : t("fulfillment.features.channelFulfillment.picks.refresh"),
          },
        },
        invalid ? 400 : 409,
      );
    }
    return c.json(result);
  });
  return app;
}

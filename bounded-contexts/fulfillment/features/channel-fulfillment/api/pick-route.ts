import { Hono } from "hono";
import type { FulfillmentApiEnv } from "../../../api";
import type { createChannelPickReader } from "../read-model/pick-orders";
import type { PickSelection } from "./pick-contract";
import { t } from "../ui/localization/translator";

function isSelection(input: unknown): input is PickSelection {
  if (
    !input ||
    typeof input !== "object" ||
    Object.keys(input).some((key) => key !== "recordIds" && key !== "counts" && key !== "detail") ||
    ("detail" in input && (typeof input.detail !== "string" || !/^(?:all|[a-f0-9]{64})$/.test(input.detail))) ||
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

export function createChannelPickRoutes(reader: ReturnType<typeof createChannelPickReader>) {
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
    if ("error" in result && result.error === "pick_summary_unavailable")
      return c.json({ error: { code: result.error } }, 503);
    if ("error" in result)
      return c.json(
        { error: { code: result.error, message: t("fulfillment.features.channelFulfillment.picks.refresh") } },
        409,
      );
    return c.json(result);
  });
  app.post("/preview", async (c) => {
    const input: unknown = await c.req.json().catch(() => null);
    if (!isSelection(input)) return c.json({ error: { code: "validation_failed" } }, 400);
    const result = await reader.select(c.get("actor")!, input);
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

import { Hono, type Context } from "hono";
import type { FulfillmentApiEnv } from "../../../api";
import { t } from "../ui/localization/translator";
import type { ChannelShippingPreferencesService } from "./shipping-preferences";

const prefix = "fulfillment.features.channelFulfillment.shippingPreferences";
type Refusal = "validation_failed" | "over_limit" | "preferences_changed" | "sources_unavailable";

const refusals = {
  validation_failed: [400, "invalid", "invalidAction"],
  over_limit: [400, "overLimit", "overLimitAction"],
  preferences_changed: [409, "changed", "changedAction"],
  sources_unavailable: [503, "unavailable", "unavailableAction"],
} as const satisfies Record<Refusal, readonly [number, string, string]>;

/** What a refused save says, the same for the page and an agent. */
export function shippingPreferencesRefusal(code: Refusal, field?: string) {
  const [status, message, nextAction] = refusals[code];
  return {
    status,
    error: {
      code,
      message: t(`${prefix}.${message}`),
      nextAction: t(`${prefix}.${nextAction}`),
      ...(field ? { field } : {}),
    },
  };
}

/** How a seller packs and sends their channel orders: one choice for the whole account. */
export function createChannelShippingPreferencesRoutes(services: ChannelShippingPreferencesService) {
  const app = new Hono<FulfillmentApiEnv>();
  const refuse = (c: Context<FulfillmentApiEnv>, code: Refusal, field?: string) => {
    const { status, error } = shippingPreferencesRefusal(code, field);
    if (status === 503) c.header("Retry-After", "5");
    return c.json({ error }, status);
  };
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    if (!actor.permissions.includes("fulfillment.view"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    return next();
  });
  app.get("/", async (c) => {
    const view = await services.read(c.get("actor")!.accountId);
    return view ? c.json(view) : refuse(c, "sources_unavailable");
  });
  app.put("/", async (c) => {
    const actor = c.get("actor")!;
    const context = c.get("context");
    if (
      !actor.permissions.includes("fulfillment.manage") ||
      !context ||
      context.audit.performedByUserId !== actor.userId ||
      context.audit.forAccountId !== actor.accountId ||
      context.tenantId !== actor.tenantId
    )
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const input: unknown = await c.req.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) return refuse(c, "validation_failed");
    const { version, preferences, ...rest } = input as Record<string, unknown>;
    if (typeof version !== "number" || Object.keys(rest).length) return refuse(c, "validation_failed");
    const result = await services.save(context, { version, preferences });
    return "error" in result ? refuse(c, result.error, result.field) : c.json(result);
  });
  return app;
}

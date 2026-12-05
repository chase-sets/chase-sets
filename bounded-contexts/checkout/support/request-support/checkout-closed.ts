import type { MiddlewareHandler } from "hono";
import { t } from "@chase-sets/localization";
import type { preflightPaymentStart } from "@chase-sets/payments/server";
import type { CheckoutApiEnv } from "../../api";

const accountPrefix = "/api/marketplace/account";
const closedPosts = new Set([
  `${accountPrefix}/checkout-sessions`,
  `${accountPrefix}/purchases/checkout`,
  `${accountPrefix}/purchases/checkout/preview`,
  `${accountPrefix}/payments`,
  `${accountPrefix}/checkout/recover`,
]);

export function createCheckoutClosedMiddleware(
  checkoutClosed: boolean,
  ports: Readonly<{
    preflightPaymentStart: typeof preflightPaymentStart;
    logInfo: (message: string, fields: Readonly<Record<string, unknown>>) => void;
  }>,
): MiddlewareHandler<CheckoutApiEnv> {
  return async (c, next) => {
    const route = c.req.path;
    const closed =
      (c.req.method === "POST" && closedPosts.has(route)) ||
      (c.req.method !== "GET" && route.startsWith(`${accountPrefix}/checkout-sessions/`));
    if (!checkoutClosed || !closed) return next();
    if (route === `${accountPrefix}/payments` || route === `${accountPrefix}/checkout/recover`) {
      const access = ports.preflightPaymentStart(c, c.req.raw);
      if (access.response) return access.response;
    }
    const actor = c.get("actor");
    // Anonymous requests retain the owning route's authentication response.
    if (!actor) return next();

    ports.logInfo("checkout_closed_refusal", {
      type: "checkout_closed_refusal",
      route,
      method: c.req.method,
      actorKind: actor.roleKey,
    });
    return c.json(
      {
        error: { code: "checkout_closed", message: t("checkout.support.request.checkout.closed.until.public.launch") },
      },
      503,
    );
  };
}

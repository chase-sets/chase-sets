import { actsAsPlatformAdmin } from "@chase-sets/auth-context";
import { Hono } from "hono";
import type { FulfillmentApiEnv } from "../../../api";
import type { UnshippedOrders } from "../read-model/unshipped-orders";

/** What a seller still has to ship, for an operator about to close the account. Counts only. */
export function createUnshippedOrderRoutes(
  services: Readonly<{ unshippedOrders: (sellerAccountId: string) => Promise<UnshippedOrders | null> }>,
) {
  const app = new Hono<FulfillmentApiEnv>();
  app.get("/:accountId/unshipped-orders", async (c) => {
    c.header("Cache-Control", "private, no-store");
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    // An account's owner holds accounts.manage for their own account, so the role is checked too.
    if (!actsAsPlatformAdmin(actor) || !actor.permissions.includes("accounts.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const orders = await services.unshippedOrders(c.req.param("accountId"));
    return orders ? c.json(orders) : c.json({ error: { code: "unshipped_orders_unavailable" } }, 503);
  });
  return app;
}

import { permissionAwaitsEmailVerification } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import type { MarketplaceApiEnv } from "../../../api";

/** Reading an account's Offers, and changing them. */
export function requireOfferAccess(
  c: {
    get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"];
  },
  permission: "offers.view" | "offers.manage",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("marketplace.features.offers.api.route.authentication.required"),
          },
        }),
        {
          status: 401,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  if (!actor.permissions.includes(permission)) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: { code: "authorization_forbidden", message: t("marketplace.features.offers.api.route.forbidden") },
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }

  return { actor, response: null };
}

/**
 * A buyer changing their own Offers: their lifecycle, their Offer Policy, or how they are paid for.
 * Submitting and re-pricing need only a signed-in account, so an owner whose `offers.manage` Auth
 * withholds until their email is verified may still make these changes to what they submitted; a role
 * without `offers.manage` may not.
 */
export function requireOfferLifecycleAccess(c: { get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (actor && permissionAwaitsEmailVerification(actor, "offers.manage")) {
    return { actor, response: null };
  }
  return requireOfferAccess(c, "offers.manage");
}

/** The same two rules for a group of routes: `offers.view` to read, the lifecycle rule for every command. */
export function refuseOfferAccess(c: {
  get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"];
  req: Readonly<{ method: string }>;
}): Response | null {
  const reads = c.req.method === "GET" || c.req.method === "HEAD";
  return (reads ? requireOfferAccess(c, "offers.view") : requireOfferLifecycleAccess(c)).response;
}

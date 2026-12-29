import { permissionAwaitsEmailVerification } from "@chase-sets/auth-context";
import { t } from "@chase-sets/localization";
import type { MarketplaceApiEnv } from "../../../api";
import type { MarketplaceMutationKind } from "../../mutation-recovery/domain/contracts";

function requireSignedInAccount(c: { get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"] }) {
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

  return { actor, response: null };
}

/** Reading an account's Offers, and changing them. */
export function requireOfferAccess(
  c: { get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"] },
  permission: "offers.view" | "offers.manage",
) {
  const signedIn = requireSignedInAccount(c);
  if (signedIn.response) {
    return signedIn;
  }

  if (!signedIn.actor.permissions.includes(permission)) {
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

  return signedIn;
}

/**
 * Submitting an Offer: any signed-in person, and an agent that may change Offers. A guest at checkout registers or
 * signs in first, the answer Checkout gives a guest who starts an Offer.
 */
export function requireOfferSubmitAccess(c: { get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"] }) {
  const actor = c.get("actor");
  if (actor?.roleKey === "guest-buyer") {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "account_registration_required",
            message: t("marketplace.features.offers.api.route.account.registration.required"),
          },
        }),
        {
          status: 403,
          headers: { "Content-Type": "application/json" },
        },
      ),
    };
  }
  return actor?.agentGrant ? requireOfferAccess(c, "offers.manage") : requireSignedInAccount(c);
}

/**
 * A buyer changing their own Offers: their price, their lifecycle, their Offer Policy, or how they are
 * paid for. A person submits with only a signed-in account, so an owner whose `offers.manage` Auth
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

/** What became of an Offer command is told only to someone who may send that command. */
export function refuseOfferAttemptAccess(
  c: { get(key: "actor"): MarketplaceApiEnv["Variables"]["actor"] },
  kind: MarketplaceMutationKind,
): Response | null {
  switch (kind) {
    case "offer.submit":
      return requireOfferSubmitAccess(c).response;
    case "offer.accept":
    case "offer.decline":
      return requireOfferAccess(c, "offers.manage").response;
    case "offer.update-price":
    case "offer-policy.command":
    case "offer-payment-authorization.command":
      return requireOfferLifecycleAccess(c).response;
    default:
      return null;
  }
}

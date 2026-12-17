import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createCommercialTermsResolver } from "@chase-sets/commercial-terms/server";
import type {
  SellerCheckoutReadinessOwner,
  SellerCheckoutReadinessReader,
  SellerCheckoutReadinessResult,
  SellerShippingSetupServices,
  SellerShippingOrigin,
  SellerShippingOriginResolution,
} from "@chase-sets/fulfillment/server";
import type { SellerCheckoutRiskReader, SellerCheckoutRiskResult } from "@chase-sets/settlement/server";
import type { CheckoutServices } from "./support/runtime-support/services";
import { createAccountCartRoutes, createGuestCartRoutes } from "./features/cart/api/route";
import {
  createAccountCommandAttemptRoutes,
  createGuestCommandAttemptRoutes,
} from "./features/command-attempts/api/route";
import { createAccountSellListRoutes, createGuestSellListRoutes } from "./features/sell-list/api/route";
import { createAccountCheckoutSessionRoutes } from "./features/sessions/api/route";
import { createCheckoutSupportLookupRoutes } from "./features/support-lookup/api/route";

export type CheckoutApiEnv = AuthenticatedApiEnv;

export type CheckoutSellerCheckoutOwners = Readonly<{
  readRisk: SellerCheckoutRiskReader;
  readFulfillment: SellerCheckoutReadinessReader;
  resolveOrigin: SellerShippingSetupServices["resolveOrigin"];
  invalidateAnonymousOwner: SellerShippingSetupServices["invalidateAnonymousOwner"];
}>;
export type {
  SellerCheckoutReadinessOwner,
  SellerCheckoutReadinessResult,
  SellerCheckoutRiskResult,
  SellerShippingOrigin,
  SellerShippingOriginResolution,
};

export function createCheckoutCommercialTermsResolver(db: PgQueryable) {
  return createCommercialTermsResolver({ db });
}

export function buildCheckoutApi(services: CheckoutServices) {
  const app = new Hono<CheckoutApiEnv>();

  app.route(
    "/account",
    createAccountCartRoutes(
      services.cart,
      services.checkoutObservabilityTelemetry,
      services.sessions.firstPreviewShippingAddress,
    ),
  );
  app.route(
    "/account",
    createAccountCommandAttemptRoutes({
      lookupCartAttempt: services.cart.lookupCartAttempt,
      lookupEntryAttempt: services.sessions.lookupEntryAttempt,
      lookupSellListAttempt: services.sellList.lookupSellListAttempt,
    }),
  );
  app.route("/account", createAccountSellListRoutes(services.sellList, services.checkoutObservabilityTelemetry));
  app.route("/account", createAccountCheckoutSessionRoutes(services.sessions, services.checkoutObservabilityTelemetry));
  app.route(
    "/guest",
    createGuestCartRoutes(services.cart, services.checkoutObservabilityTelemetry, services.rateLimitPolicyResolver),
  );
  app.route(
    "/guest",
    createGuestCommandAttemptRoutes({
      lookupCartAttempt: services.cart.lookupCartAttempt,
      lookupSellListAttempt: services.sellList.lookupSellListAttempt,
    }),
  );
  app.route("/guest", createGuestSellListRoutes(services.sellList, services.rateLimitPolicyResolver));
  app.route("/support", createCheckoutSupportLookupRoutes(services.supportLookup));

  return app;
}

import { Hono } from "hono";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createCommercialTermsResolver,
  quoteLockedMarketplaceFeeTerms,
  type CommercialTermsResolver,
} from "@chase-sets/commercial-terms/server";
import type { MarketplaceServices } from "./support/runtime-support/services";
import { createPublicListingRoutes, createAccountListingRoutes } from "./features/listings/api/route";
import { createListingGatePolicyRoutes } from "./features/listings/api/listing-gate-policy-route";
import { createAccountOfferMatchRoutes, createAccountSubmittedOfferRoutes } from "./features/offers/api/route";
import { createMarketplaceReportRoutes } from "./features/reports/api/route";
import { createListingEvidencePolicyRoutes } from "./features/listing-evidence-policy/api/route";
import { createSellerAttentionQueueRoutes } from "./features/seller-desk/api/route";
import { createUnlistedStockRoutes } from "./features/unlisted-stock/api/route";
import { createSameEarningsRoutes } from "./features/same-earnings/api/route";
import { createBuyerOfferPolicyRoutes } from "./features/offer-policy/api/route";
import { createOfferPaymentAuthorizationRoutes } from "./features/offer-payment-authorization/api/route";
import { createMarketplaceMutationRecoveryRoutes } from "./features/mutation-recovery/api/route";
import {
  createOfferPaymentConsentActivationRoutes,
  type OfferPaymentConsentActivationRouteOptions,
} from "./features/offer-payment-consent/api/activation-route";

export type MarketplaceApiEnv = AuthenticatedApiEnv;

export type { CommercialTermsResolver };
export { quoteLockedMarketplaceFeeTerms };

export function createMarketplaceCommercialTermsResolver(db: PgQueryable): CommercialTermsResolver {
  return createCommercialTermsResolver({ db });
}

export function buildMarketplaceApi(
  services: MarketplaceServices,
  activationOptions: Omit<OfferPaymentConsentActivationRouteOptions, "deploymentEnvironment"> = {},
) {
  const app = new Hono<MarketplaceApiEnv>();
  app.route("/", createMarketplaceMutationRecoveryRoutes(services.mutationRecovery));
  app.route("/account/offer-policies", createBuyerOfferPolicyRoutes(services.buyerOfferPolicies));
  app.route("/account/offer-payment", createOfferPaymentAuthorizationRoutes(services.offerPaymentAuthorization));

  app.route("/account", createAccountSubmittedOfferRoutes(services.offers));
  app.route("/account", createAccountListingRoutes(services.listings, services.rateLimitPolicyResolver));
  app.route("/account", createAccountOfferMatchRoutes(services.offers));
  app.route("/account/seller-attention-queue", createSellerAttentionQueueRoutes(services.sellerAttentionQueue));
  app.route("/account/unlisted-stock", createUnlistedStockRoutes(services.unlistedStock));
  app.route("/account/same-earnings", createSameEarningsRoutes(services.sameEarnings));
  app.route("/", createPublicListingRoutes(services.listings, services.rateLimitPolicyResolver));
  app.route("/", createMarketplaceReportRoutes(services.reports));
  app.route("/listing-gate-policy", createListingGatePolicyRoutes(services.policies));
  app.route("/listing-evidence-policy", createListingEvidencePolicyRoutes(services.listingEvidencePolicies));
  app.route(
    "/",
    createOfferPaymentConsentActivationRoutes(services.policies, {
      ...activationOptions,
      deploymentEnvironment: services.deploymentEnvironment,
    }),
  );

  return app;
}

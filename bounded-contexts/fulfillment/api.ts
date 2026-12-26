import { Hono } from "hono";
import { createChannelPickRoutes } from "./features/channel-fulfillment/api/pick-route";
import { createChannelPostageRoutes } from "./features/channel-fulfillment/api/postage-route";
import { createChannelShippingPreferencesRoutes } from "./features/channel-fulfillment/api/shipping-preferences-route";
import { createChannelPackageRoutes } from "./features/channel-fulfillment/api/package-route";
import { createUnshippedOrderRoutes } from "./features/channel-fulfillment/api/unshipped-orders-route";
import type { AuthenticatedApiEnv } from "@chase-sets/auth-context";
import type { FulfillmentServices } from "./support/runtime-support/services";
import {
  createAccountShipmentRoutes,
  createAccountSaleShipmentRoutes,
  createPostageProviderWebhookRoutes,
} from "./features/shipments/api/route";
import { createReturnIntakeRoutes } from "./features/return-shipments/api/route";
import { createSellerShippingSetupRoutes } from "./features/seller-checkout-readiness/api/route";

export type FulfillmentApiEnv = AuthenticatedApiEnv;

export function buildFulfillmentApi(services: FulfillmentServices) {
  const app = new Hono<FulfillmentApiEnv>();

  app.route("/account", createAccountShipmentRoutes(services.shipments));
  app.route("/account", createAccountSaleShipmentRoutes(services.shipments));
  app.route("/account/sales/channel-picks", createChannelPickRoutes(services.channelFulfillment.picks));
  app.route("/account/sales/channel-postage", createChannelPostageRoutes(services.channelFulfillment.postage));
  app.route(
    "/account/sales/channel-postage/packages",
    createChannelPackageRoutes(services.channelFulfillment.packageShipping),
  );
  app.route(
    "/account/sales/channel-shipping-preferences",
    createChannelShippingPreferencesRoutes(services.channelFulfillment.shippingPreferences),
  );
  app.route("/operations/return-intake", createReturnIntakeRoutes(services.returnShipments));
  app.route("/operations/accounts", createUnshippedOrderRoutes(services.channelFulfillment));
  app.route("/", createSellerShippingSetupRoutes(services.sellerShippingSetup));

  return app;
}

export function buildFulfillmentProviderWebhookApi(services: FulfillmentServices) {
  const app = new Hono();

  app.route("/", createPostageProviderWebhookRoutes(services.shipments));

  return app;
}

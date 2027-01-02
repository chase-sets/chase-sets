import { Hono } from "hono";
import { historyRoutes } from "./features/tcgplayer-orders/api/history-route";
import { automaticSalesRoutes } from "./features/tcgplayer-orders/api/absorption-route";
import { saleEarningsRoutes } from "./features/sale-earnings/api/route";
import { marketCoverageRoutes } from "./features/connector-feed/api/market-coverage";
import { createEbayConnectionRoutes } from "./features/ebay-connection/api/route";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { ChannelsServices } from "./support/runtime-support/services";
import { channelConnectionRoutes, type ChannelConnectionRouteOptions } from "./features/connections/api/route";
import { createOutboundOperationRoutes } from "./features/outbound-sync/api/route";
import { channelListingCompositionRoutes } from "./features/listing-composition/api/route";
import { listingsToFixRoutes } from "./features/listings-to-fix/api/route";
import { createManualSyncRoutes } from "./features/manual-sync/api/route";
import type { ManualSyncServices } from "./features/manual-sync/api/runtime";
import { createConnectionAttentionRoutes } from "./features/connection-attention/api/route";
import { createChannelDriftRoutes } from "./features/reconciliation/api/route";
import { createSellerConnectorRoutes } from "./features/connector-feed/api/routes";
import type { ConnectorIdentity, ConnectorAuditReason } from "./features/connector-feed/domain/contracts";
import type { ReceiptLookupServiceActor } from "@chase-sets/auth-context";

export type ChannelsActor = Readonly<{
  accountId: string;
  permissions: readonly string[];
}>;

export type ChannelsApiEnv = {
  Variables: {
    actor: ChannelsActor;
    receiptLookupServiceActor: ReceiptLookupServiceActor | null;
    context: EventStoreContext;
    connectorIdentity: ConnectorIdentity | null;
    connectorReason: ConnectorAuditReason;
    connectorOutcome: "accepted" | "refused" | null;
  };
};

export function buildChannelsApi(
  services: Omit<ChannelsServices, "manualSync"> &
    Readonly<{
      manualSync?: ManualSyncServices;
    }>,
  options: ChannelConnectionRouteOptions = {},
) {
  const app = new Hono<ChannelsApiEnv>();

  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required", message: "authentication_required" } }, 401);
    const permission = c.req.method === "GET" || c.req.method === "HEAD" ? "channels.view" : "channels.manage";
    if (!actor.permissions.includes(permission)) {
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    }
    await next();
  });

  if (services.ebayConnection)
    app.route(
      "/ebay",
      createEbayConnectionRoutes(
        services.ebayConnection,
        services.ebaySellerSetup,
        services.ebayOrders,
        services.ebayNewListings,
        services.ebayListingLabels,
        services.ebayListingStock,
        services.ebayListingPhotos,
        services.ebayCardOrigins,
      ),
    );
  app.route(
    "/connections",
    channelConnectionRoutes(services.connections, {
      ...options,
      ebayEnvironment: services.ebayConnection?.environment ?? null,
    }),
  );
  app.route("/connections", createConnectionAttentionRoutes(services.connectionAttention));
  app.route("/connections", createChannelDriftRoutes(services.reconciliation));
  app.route("/connections", createSellerConnectorRoutes(services.connectorFeed));
  app.route("/connections", marketCoverageRoutes(services.db));
  app.route("/connections", automaticSalesRoutes(services.db));
  app.route("/connections", createOutboundOperationRoutes(services.connections, services.outboundSync));
  app.route("/publication", channelListingCompositionRoutes(services.listingComposition));
  app.route("/listings-to-fix", listingsToFixRoutes(services.db));
  app.route("/order-history", historyRoutes(services.db));
  app.route("/sale-earnings", saleEarningsRoutes(services.saleEarnings));
  if (services.manualSync) app.route("/connections", createManualSyncRoutes(services.manualSync));
  return app;
}

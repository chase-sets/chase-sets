import type { createAgentWebhookOrderResolvers } from "@chase-sets/auth/server";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readShipmentOrderId } from "@chase-sets/fulfillment/server";
import { readOrderBuyer } from "@chase-sets/ordering/server";

/** What an order update for an agent platform asks other contexts: whose order it is, and which order a shipment is for. */
export function createAgentWebhookOrderLookups(
  pools: Readonly<Record<"ordering" | "fulfillment", PgTransactionalPool>>,
): Parameters<typeof createAgentWebhookOrderResolvers>[0]["ordering"] {
  const orders = createPostgresEventStore({ pool: pools.ordering });
  const shipments = createPostgresEventStore({ pool: pools.fulfillment });
  return {
    resolveOrderRecipient: (orderId) => readOrderBuyer(orders, orderId),
    resolveShipmentOrderId: (shipmentId) => readShipmentOrderId(shipments, shipmentId),
  };
}

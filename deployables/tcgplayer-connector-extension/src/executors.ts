import {
  createReadyToShipCanaryExecutor,
  createTcgplayerLiveExportExecutor,
  createTcgplayerShipWithoutTrackingExecutor,
  createTcgplayerStagedImportExecutor,
  createTcgplayerTrackingWriteBackExecutor,
  tcgplayerStagedImportRunSettlement,
  type ConnectorExecutor,
} from "@chase-sets/channels/client";
import { connectorHostRegistry } from "./host-registry";

/**
 * The seller's automatic Staged inventory changes. The executor is built on the qualified host from the
 * recorded founder-session qualification alone, and only while that record decodes with its read authority.
 * A record that does not decode registers nothing, so the connector neither advertises nor claims listing
 * changes. Every request it sends goes through the coordinator's shared TCGplayer request budget.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
function stagedImportExecutors(
  clock: Parameters<typeof createTcgplayerStagedImportExecutor>[0]["clock"],
): readonly ConnectorExecutor[] {
  try {
    return [createTcgplayerStagedImportExecutor({ clock, settle: tcgplayerStagedImportRunSettlement })];
  } catch {
    return [];
  }
}

export const connectorExecutors = (
  ports: Parameters<typeof createTcgplayerLiveExportExecutor>[0],
): readonly ConnectorExecutor[] => {
  // Tracking write-back is registered (and so advertised) only when the orders host is declared.
  const orders = connectorHostRegistry.find((host) => "endpoint" in host && host.endpoint === "orders");
  const seller = connectorHostRegistry.find((host) => "endpoint" in host && host.endpoint === "seller");
  const messages = connectorHostRegistry.find((host) => "endpoint" in host && host.endpoint === "messages");
  return [
    createTcgplayerLiveExportExecutor(ports),
    ...(orders
      ? [
          createTcgplayerTrackingWriteBackExecutor({
            ...ports,
            providerOrigin: orders.origin,
            sellerOrigin: seller?.origin,
            messageOrigin: messages?.origin,
            messageAccess: ports.messageAccess,
          }),
        ]
      : []),
    ...(orders ? [createTcgplayerShipWithoutTrackingExecutor({ ...ports, providerOrigin: orders.origin })] : []),
    ...stagedImportExecutors(ports.clock),
    createReadyToShipCanaryExecutor(),
  ];
};

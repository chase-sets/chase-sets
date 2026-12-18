import {
  createReadyToShipCanaryExecutor,
  createTcgplayerLiveExportExecutor,
  createTcgplayerShipWithoutTrackingExecutor,
  createTcgplayerTrackingWriteBackExecutor,
  type ConnectorExecutor,
} from "@chase-sets/channels/client";
import { connectorHostRegistry } from "./host-registry";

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
    createReadyToShipCanaryExecutor(),
  ];
};

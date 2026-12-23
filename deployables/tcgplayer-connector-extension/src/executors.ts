import {
  createReadyToShipCanaryExecutor,
  createRecordedTcgplayerMoveToLiveStage,
  createTcgplayerLiveExportExecutor,
  createTcgplayerShipWithoutTrackingExecutor,
  createTcgplayerStagedImportExecutor,
  createTcgplayerTrackingWriteBackExecutor,
  tcgplayerStagedImportRunSettlement,
  type ConnectorExecutor,
} from "@chase-sets/channels/client";
import { connectorHostRegistry } from "./host-registry";

/**
 * The seller's automatic inventory changes: each batch is staged, proven in Staged, moved to Live and proven on
 * Live. The executor is built on the qualified host from the two recorded founder-session qualifications alone.
 * If either does not decode, or they do not belong together, nothing is registered, so the connector neither
 * advertises nor claims listing changes rather than leaving uploads in Staged. Every request it sends goes
 * through the coordinator's shared TCGplayer request budget.
 * Issues: https://github.com/chase-sets/chase-sets/issues/12625 and
 * https://github.com/chase-sets/chase-sets/issues/12495
 */
const stagedImportExecutor = (
  clock: Parameters<typeof createTcgplayerStagedImportExecutor>[0]["clock"],
): ConnectorExecutor =>
  createTcgplayerStagedImportExecutor({
    clock,
    settle: tcgplayerStagedImportRunSettlement,
    moveToLive: createRecordedTcgplayerMoveToLiveStage(),
  });

/** The executor, or nothing when building it refuses one of the records it depends on. */
export function registerWhenQualified(build: () => ConnectorExecutor): readonly ConnectorExecutor[] {
  try {
    return [build()];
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
    ...registerWhenQualified(() => stagedImportExecutor(ports.clock)),
    createReadyToShipCanaryExecutor(),
  ];
};

import {
  createReadyToShipCanaryExecutor,
  createTcgplayerLiveExportExecutor,
  createTcgplayerTrackingWriteBackExecutor,
  type ConnectorExecutor,
} from "@chase-sets/channels/client";
import { tcgplayerOrderManagementOrigin } from "./host-registry";

export const connectorExecutors = (
  ports: Parameters<typeof createTcgplayerLiveExportExecutor>[0],
): readonly ConnectorExecutor[] => [
  createTcgplayerLiveExportExecutor(ports),
  createTcgplayerTrackingWriteBackExecutor({
    ...ports,
    providerOrigin: tcgplayerOrderManagementOrigin,
  }),
  createReadyToShipCanaryExecutor(),
];

/// <reference types="vite/client" />
import {
  createConnectorBackground,
  createConnectorOperationCoordinator,
  createConnectorRetentionStore,
  createTcgplayerScheduler,
  type ConnectorExecutor,
  type ConnectorExecutorPorts,
} from "@chase-sets/channels/client";
import { chromeStorage } from "./adapters/chrome-storage";
import { chromeSession } from "./adapters/chrome-session";
import { chromeAlarms } from "./adapters/chrome-alarms";
import { chromeIdentity } from "./adapters/chrome-identity";
import { chromeAction, optionalHosts } from "./adapters/chrome-action";
import { chromeRuntime } from "./adapters/chrome-runtime";
import { chromeIndexedDB } from "./adapters/chrome-indexeddb";
import { connectorTransport } from "./adapters/connector-transport";
import { connectorHostRegistry } from "./host-registry";

export function composeConnectorBackground({
  executors: register,
  extensionId,
  redirectUri,
}: Readonly<{
  executors: (ports: ConnectorExecutorPorts) => readonly ConnectorExecutor[];
  extensionId?: string;
  redirectUri?: string;
}>) {
  const session = chromeSession();
  const alarms = chromeAlarms();
  const database = chromeIndexedDB();
  const orders = optionalHosts(connectorHostRegistry, "order-history", 2);
  const messaging = optionalHosts(connectorHostRegistry, "buyer-messages", 1);
  const grant = optionalHosts(
    connectorHostRegistry,
    ["order-history", "sku-resolution", "market-evidence", "buyer-messages"],
    5,
  );
  const skuReads = optionalHosts(connectorHostRegistry, "sku-resolution", 1);
  // Market evidence also needs the seller endpoint, so its access covers every optional origin.
  const readAccess = optionalHosts(connectorHostRegistry, ["order-history", "sku-resolution", "market-evidence"], 4);
  const clock = { now: () => Date.now(), monotonic: () => performance.now() };
  const platformOrigin = import.meta.env.VITE_PLATFORM_API_URL;
  const request = connectorTransport({
    platformOrigin,
    hostRegistry: connectorHostRegistry,
    permissionRegistry: ["identity", "storage", "alarms"],
  });
  let serverTime = clock.now();
  const stampedRequest = async (requestInput: Request, options?: Parameters<typeof request>[1]) => {
    const response = await request(requestInput, options);
    const stamp = response.headers.get("X-Channel-Server-Time");
    if (stamp && Number.isFinite(Date.parse(stamp))) serverTime = Date.parse(stamp);
    return response;
  };
  const retentionStore = createConnectorRetentionStore({
    ...database,
    session,
    clock,
    scheduleDeadline: (when) => alarms.create("connector-retention-deadline", { when }),
  });
  const executors = register({ retentionStore, clock, messageAccess: messaging.access });
  const scheduler = createTcgplayerScheduler({
    ...database,
    now: clock.now,
    storeStandIn: connectorHostRegistry.find(({ origin }) => origin.startsWith("http://127.0.0.1:"))?.origin,
    request: stampedRequest,
    serverNow: () => serverTime,
    wait: (ms, signal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const timer = setTimeout(resolve, ms);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
  });
  const coordinator = createConnectorOperationCoordinator({
    ...database,
    executors,
    platformOrigin,
    storeStandIn: connectorHostRegistry.find(({ origin }) => origin.startsWith("http://127.0.0.1:"))?.origin,
    request: stampedRequest,
    clock,
    historyAccess: orders.access,
    skuAccess: skuReads.access,
    marketEvidenceAccess: readAccess.access,
    buyerMessagesAccess: messaging.access,
    scheduler,
  });
  const background = createConnectorBackground({
    storage: chromeStorage(),
    session,
    alarms,
    identity: chromeIdentity(),
    action: chromeAction(readAccess, messaging, grant),
    runtime: chromeRuntime(),
    sweep: retentionStore,
    transport: {
      platformOrigin,
      clientId: import.meta.env.VITE_CONNECTOR_CLIENT_ID,
      ...(extensionId ? { extensionId } : {}),
      ...(redirectUri ? { redirectUri } : {}),
      request,
      coordinate: coordinator.coordinate,
    },
    clock,
  });
  return { background, retentionStore, scheduler };
}

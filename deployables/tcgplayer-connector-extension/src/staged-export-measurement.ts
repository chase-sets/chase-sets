import { measureStagedExportOnce } from "@chase-sets/channels/client";
import { chromeStorage } from "./adapters/chrome-storage";
import { connectorTransport } from "./adapters/connector-transport";
import { connectorHostRegistry } from "./host-registry";

// Standalone diagnostic entry only. Loading it neither boots the connector nor starts a request.
Object.defineProperty(globalThis, "measureStagedExport", {
  value: async () => {
    try {
      return await navigator.locks.request("connector-staged-export-measurement", async () => {
        const hosts: readonly string[] = chrome.runtime.getManifest().host_permissions ?? [];
        const store = connectorHostRegistry.find((host) => !host.optional)?.origin;
        if (!store || hosts.length !== 2 || !hosts.includes(store + "/*")) return null;
        const platformOrigin = hosts.find((host) => host !== store + "/*")?.slice(0, -2);
        if (!platformOrigin) return null;
        return measureStagedExportOnce({
          runtimeId: chrome.runtime.id,
          indexedDB,
          storage: chromeStorage(),
          request: connectorTransport({
            platformOrigin,
            hostRegistry: connectorHostRegistry,
            permissionRegistry: ["identity", "storage", "alarms"],
          }),
          now: Date.now,
          wait: (ms, signal) =>
            new Promise<void>((resolve, reject) => {
              signal.throwIfAborted();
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
      });
    } catch {
      return null;
    }
  },
});

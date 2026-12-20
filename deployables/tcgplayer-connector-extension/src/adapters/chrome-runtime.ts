import type { ConnectorBackgroundPorts } from "@chase-sets/channels/client";
import { chromeListener } from "./chrome-listener";

export function chromeRuntime(): ConnectorBackgroundPorts["runtime"] {
  return {
    id: chrome.runtime.id,
    onInstalled: (listener) => {
      chrome.runtime.onInstalled.addListener(chromeListener(listener));
    },
    onStartup: (listener) => {
      chrome.runtime.onStartup.addListener(chromeListener(listener));
    },
    // No product page or command sender: the reserved commands stay test-only.
    onMessage: () => {},
  };
}

/**
 * One reference-counted keepalive per worker. Chrome ends an extension service worker 30 seconds after its
 * last event or extension API call, and an in-flight fetch does not count. While any holder needs the worker,
 * `ping` (an extension API call) runs every 20 seconds. Each acquire returns its own idempotent release.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12625
 */
export function createKeepAlive(ping: () => Promise<unknown>) {
  let holders = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return () => {
    holders += 1;
    timer ??= setInterval(
      () =>
        void Promise.resolve()
          .then(ping)
          .catch(() => undefined),
      20_000,
    );
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--holders === 0) {
        clearInterval(timer);
        timer = undefined;
      }
    };
  };
}

/** The worker's keepalive: `chrome.runtime.getPlatformInfo()` needs no permission. */
export function chromeKeepAlive() {
  return createKeepAlive(() => chrome.runtime.getPlatformInfo());
}

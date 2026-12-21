import type { ConnectorBackgroundPorts } from "@chase-sets/channels/client";
import { chromeListener } from "./chrome-listener";

type ExternalListener = Parameters<NonNullable<ConnectorBackgroundPorts["runtime"]["onMessageExternal"]>>[0];
/** Chrome's own external-message listener: true keeps `respond` open for a later answer. */
export type ExternalReceiver = (
  message: unknown,
  sender: chrome.runtime.MessageSender,
  respond: (response?: unknown) => void,
) => boolean;

/**
 * The worker's one external-message listener. The connector answers the connection page's pairing
 * request; any other message goes to `unclaimed` (the platform profile's operator handoff) or gets
 * no answer. A failed answer is a refusal, never an error's text.
 */
export function chromeExternalMessages(listener: ExternalListener, unclaimed?: ExternalReceiver): ExternalReceiver {
  return (message, sender, respond) => {
    const answer = listener(message, {
      ...(sender.id === undefined ? {} : { id: sender.id }),
      ...(sender.origin === undefined ? {} : { origin: sender.origin }),
      ...(sender.url === undefined ? {} : { url: sender.url }),
      ...(sender.frameId === undefined ? {} : { frameId: sender.frameId }),
      hasTab: sender.tab !== undefined,
      ...(sender.documentLifecycle === undefined ? {} : { documentLifecycle: sender.documentLifecycle }),
    });
    if (answer === null) return unclaimed ? unclaimed(message, sender, respond) : false;
    void answer.then(
      (reply) => respond(reply),
      () => respond({ outcome: "refused" }),
    );
    return true;
  };
}

export function chromeRuntime(unclaimedExternal?: ExternalReceiver): ConnectorBackgroundPorts["runtime"] {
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
    onMessageExternal: (listener) => {
      chrome.runtime.onMessageExternal.addListener(chromeExternalMessages(listener, unclaimedExternal));
    },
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

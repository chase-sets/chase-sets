import {
  createOperatorBackground,
  createSetNamesObservationDispatcher,
  type OperatorAdapters,
} from "@chase-sets/catalog/client";
import { createTcgplayerSealedFetch, fetchTcgplayerSetNames } from "./platform-operator-transport";
import { composeConnectorBackground } from "./compose";
import { connectorExecutors } from "./executors";
import { chromeStorage } from "./adapters/chrome-storage";
import { connectorHostRegistry } from "./host-registry";
import { lastFailureText } from "./last-failure";
const operatorExtensionId = "ghemdloifdkoadnapmigabiekchlholm";

const observationAlarm = "catalog-observation-poll";
const platformAdminOrigins = new Set(["https://admin.staging.chasesets.com", "https://admin.chasesets.com"]);

const composed = composeConnectorBackground({
  executors: connectorExecutors,
  extensionId: operatorExtensionId,
  redirectUri: `https://${operatorExtensionId}.chromiumapp.org/ucp/oauth/callback`,
  // The connector answers the marketplace connection page's pairing request. Every other external
  // message is the operator handoff's, which admits only the admin origins.
  unclaimedExternal: (message, sender, respond) => {
    if (sender.origin && !platformAdminOrigins.has(sender.origin)) {
      respond({ outcome: "refused" });
      return true;
    }
    void operator
      .receiveHandoff(
        message,
        {
          id: sender.id,
          url: sender.url,
          origin: sender.origin,
          frameId: sender.frameId,
          hasTab: sender.tab !== undefined,
        },
        chrome.runtime.id,
      )
      .then(respond);
    return true;
  },
});
const { background, scheduler, keepAlive } = composed;
const catalogProviderHosts = new Map([
  ["https://mp-search-api.tcgplayer.com", "mp-search-api"],
  ["https://mpapi.tcgplayer.com", "mpapi"],
  ["https://infinite-api.tcgplayer.com", "infinite-api"],
  ["https://mpgateway.tcgplayer.com", "mpgateway"],
]);
// Catalog polls and answers go straight to the paired admin host; TCGplayer reads share the seller work's throttle.
const connectorRequest = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const request = new Request(input, init);
  const { origin } = new URL(request.url);
  if (platformAdminOrigins.has(origin)) return fetch(input, init);
  const host = catalogProviderHosts.get(origin);
  if (!host) throw new Error("platform-tcgplayer-host-refused");
  const signal = request.signal;
  return scheduler.run(
    "platform",
    "catalog",
    host,
    signal,
    (forward) => forward(request),
    undefined,
    async (providerRequest, options) => {
      // The throttle's last check, directly before the fetch: it also marks the request as sent.
      if (options?.beforeSend && !(await options.beforeSend())) throw new Error("platform-tcgplayer-request-expired");
      return fetch(providerRequest, { credentials: "omit", redirect: "error", cache: "no-store" });
    },
  );
};
const dispatchSetNames = createSetNamesObservationDispatcher((productLineId) =>
  fetchTcgplayerSetNames(productLineId, connectorRequest),
);
const adapters: OperatorAdapters = {
  storage: {
    restrictToTrustedContexts: () => chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
    async read(key) {
      return (await chrome.storage.local.get(key))[key];
    },
    async write(key, value) {
      await chrome.storage.local.set({ [key]: value });
    },
  },
  async badge(required) {
    await chrome.action.setBadgeText({ text: required ? "!" : "" });
  },
  fetch: connectorRequest,
  dispatchObservationRequest: (_environment, request, post) => dispatchSetNames(request, post),
  setNames: (productLineId) => fetchTcgplayerSetNames(productLineId, connectorRequest),
  sealedProducts: createTcgplayerSealedFetch(connectorRequest),
  // The same keepalive the connector's staged imports hold, so one timer serves both.
  keepAlive,
  providerReadsArePaced: true,
};
const operator = createOperatorBackground(adapters);
// This profile replaces the separately packaged operator extension in place. It keeps the
// operator storage boundary, so version-1 grants are read by the same Catalog background;
// unsupported records remain Update required through the existing fail-closed reader.
void background.boot();

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (
    !message ||
    typeof message !== "object" ||
    !("type" in message) ||
    message.type !== "connector-status" ||
    sender.id !== chrome.runtime.id ||
    sender.url !== `chrome-extension://${chrome.runtime.id}/popup.html` ||
    sender.origin !== `chrome-extension://${chrome.runtime.id}` ||
    sender.tab
  )
    return false;
  // The words are chosen here: the popup's page cannot share a module with this worker, which must stay one file.
  void background.status().then((status) => {
    respond({ ok: true, status, lastFailure: lastFailureText(status.lastFailure) });
  });
  return true;
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (
    !message ||
    typeof message !== "object" ||
    !("type" in message) ||
    message.type !== "request-optional-hosts" ||
    sender.id !== chrome.runtime.id ||
    sender.url !== `chrome-extension://${chrome.runtime.id}/popup.html` ||
    sender.origin !== `chrome-extension://${chrome.runtime.id}` ||
    sender.tab
  )
    return false;
  void chrome.permissions
    .request({
      origins: [
        "https://sp-api.tcgplayer.com/*",
        "https://order-management-api.tcgplayer.com/*",
        "https://messages-api.tcgplayer.com/*",
        "https://store.tcgplayer.com/*",
      ],
    })
    .then((granted) => respond({ ok: granted }));
  return true;
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (
    !message ||
    typeof message !== "object" ||
    !("type" in message) ||
    message.type !== "start-pairing" ||
    sender.id !== chrome.runtime.id ||
    sender.url !== `chrome-extension://${chrome.runtime.id}/popup.html` ||
    sender.origin !== `chrome-extension://${chrome.runtime.id}` ||
    sender.tab
  )
    return false;
  void background.command({ type: "start-pairing" }).then((status) => respond({ ok: true, status }));
  return true;
});

async function ensureObservationAlarm() {
  if (!(await chrome.alarms.get(observationAlarm)))
    await chrome.alarms.create(observationAlarm, { periodInMinutes: 5 });
}
const restoreObservationAlarm = () => void ensureObservationAlarm().catch(() => undefined);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === observationAlarm) void operator.pollObservations();
});
chrome.runtime.onInstalled.addListener(restoreObservationAlarm);
chrome.runtime.onStartup.addListener(restoreObservationAlarm);
restoreObservationAlarm();
chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (
    message &&
    typeof message === "object" &&
    "type" in message &&
    (message.type === "connector-status" ||
      message.type === "start-pairing" ||
      message.type === "request-optional-hosts")
  )
    return false;
  const attribution = { id: sender.id, url: sender.url, origin: sender.origin, hasTab: sender.tab !== undefined };
  void operator
    .receiveSetNames(message, attribution, chrome.runtime.id)
    .then(async (result) => result ?? operator.receive(message, attribution, chrome.runtime.id))
    .then(respond);
  return true;
});

export { background, operator };

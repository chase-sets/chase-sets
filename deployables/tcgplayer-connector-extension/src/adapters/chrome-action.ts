import type { buildConnectorManifest, ConnectorBackgroundPorts, ConnectorStatus } from "@chase-sets/channels/client";
import { chromeListener } from "./chrome-listener";

type Hosts = Parameters<typeof buildConnectorManifest>[0]["hostRegistry"];
const prompt = "Allow Chase Sets to read your TCGplayer orders";
export function optionalHosts(hosts: Hosts, purpose: NonNullable<Hosts[number]["optional"]>, expectedCount: number) {
  const origins = hosts.filter((host) => host.optional === purpose).map((host) => host.origin + "/*");
  async function access() {
    if (origins.length !== expectedCount || !chrome.permissions) return undefined;
    return (await chrome.permissions.contains({ origins })) ? ("granted" as const) : ("required" as const);
  }
  return { access, request: async () => origins.length === expectedCount && chrome.permissions.request({ origins }) };
}

const badges = {
  unpaired: "",
  "pairing-pending": "...",
  "paired-idle": "ON",
  paused: "II",
  unpairing: "...",
  revoked: "!",
  "cleanup-pending": "!",
  "re-pair-required": "!",
  "upgrade-required": "!",
} satisfies Record<ConnectorStatus["state"], string>;

export function chromeAction(orders = optionalHosts([], "order-history", 2)): ConnectorBackgroundPorts["action"] {
  let displayed: string | undefined;
  return {
    onClicked: (listener) => {
      chrome.action.onClicked.addListener(
        chromeListener(async () => {
          if (displayed === prompt) {
            if (await orders.request()) {
              displayed = "paired-idle";
              await chrome.action.setTitle({ title: displayed });
            } else {
              displayed = "paired-idle";
              await chrome.storage.session.set({ orderHistoryDeclined: true });
              await chrome.action.setTitle({ title: displayed });
              await listener();
            }
            return;
          }
          await listener();
        }),
      );
    },
    setBadge: ({ state, stagedHold }) => chrome.action.setBadgeText({ text: stagedHold ? "!" : badges[state] }),
    setTitle: async ({ state, stagedHold, needsHistoryAccess }) => {
      // A suspended MV3 worker loses memory, but Chrome retains the action title.
      const resume = state === "paired-idle" && (displayed ?? (await chrome.action.getTitle?.({}))) === prompt;
      displayed = stagedHold
        ? [stagedHold.summary, stagedHold.nextAction].filter(Boolean).join(" ")
        : state === "paired-idle" &&
            (needsHistoryAccess || resume) &&
            (await orders.access()) === "required" &&
            !(await chrome.storage.session.get(["orderHistoryDeclined"])).orderHistoryDeclined
          ? prompt
          : state;
      await chrome.action.setTitle({ title: displayed });
    },
    openPage: async (url) => {
      await chrome.tabs.create({ url });
    },
  };
}

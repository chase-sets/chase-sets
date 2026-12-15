import type { ConnectorBackgroundPorts, ConnectorStatus } from "@chase-sets/channels/client";
import { chromeListener } from "./chrome-listener";
import { connectorHostRegistry } from "../host-registry";

const origins = connectorHostRegistry
  .filter(
    (host) =>
      host.optional &&
      ["https://sp-api.tcgplayer.com", "https://order-management-api.tcgplayer.com"].includes(host.origin),
  )
  .map((host) => host.origin + "/*");
const prompt = "Allow Chase Sets to read your TCGplayer orders";
export async function historyAccess() {
  if (origins.length !== 2 || !chrome.permissions) return undefined;
  return (await chrome.permissions.contains({ origins })) ? ("granted" as const) : ("required" as const);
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

export function chromeAction(): ConnectorBackgroundPorts["action"] {
  return {
    onClicked: (listener) => {
      chrome.action.onClicked.addListener(
        chromeListener(async () => {
          if (chrome.action.getTitle && (await chrome.action.getTitle({})) === prompt) {
            if (await chrome.permissions.request({ origins })) await chrome.action.setTitle({ title: "paired-idle" });
            return;
          }
          await listener();
        }),
      );
    },
    setBadge: ({ state, stagedHold }) => chrome.action.setBadgeText({ text: stagedHold ? "!" : badges[state] }),
    setTitle: async ({ state, stagedHold }) =>
      chrome.action.setTitle({
        title: stagedHold
          ? [stagedHold.summary, stagedHold.nextAction].filter(Boolean).join(" ")
          : state === "paired-idle" && (await historyAccess()) === "required"
            ? prompt
            : state,
      }),
    openPage: async (url) => {
      await chrome.tabs.create({ url });
    },
  };
}

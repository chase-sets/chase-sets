import type { ConnectorBackgroundPorts, ConnectorStatus } from "@chase-sets/channels/client";
import { chromeListener } from "./chrome-listener";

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
      chrome.action.onClicked.addListener(chromeListener(listener));
    },
    setBadge: ({ state, stagedHold }) => chrome.action.setBadgeText({ text: stagedHold ? "!" : badges[state] }),
    setTitle: ({ state, stagedHold }) =>
      chrome.action.setTitle({
        title: stagedHold ? [stagedHold.summary, stagedHold.nextAction].filter(Boolean).join(" ") : state,
      }),
    openPage: async (url) => {
      await chrome.tabs.create({ url });
    },
  };
}

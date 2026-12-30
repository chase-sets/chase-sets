import type { buildConnectorManifest, ConnectorBackgroundPorts, ConnectorStatus } from "@chase-sets/channels/client";
import { chromeListener } from "./chrome-listener";
import { lastFailureText } from "../last-failure";

type Hosts = Parameters<typeof buildConnectorManifest>[0]["hostRegistry"];
const prompt =
  "Allow Chase Sets to read your TCGplayer orders, card details and market prices, and send buyers their tracking";
/** The toolbar title while Chase Sets refuses the pairing's work: what stopped and where to fix it. */
export const workRefusedTitle =
  "Chase Sets isn't giving this browser work, so TCGplayer sync has stopped. Open your TCGplayer connection on Chase Sets and pair this browser's extension again.";
type Purpose = NonNullable<Hosts[number]["optional"]>;
/** Several purposes share one grant, so the seller answers one browser prompt for all of them. */
export function optionalHosts(hosts: Hosts, purpose: Purpose | readonly Purpose[], expectedCount: number) {
  const purposes: readonly Purpose[] = typeof purpose === "string" ? [purpose] : purpose;
  const origins = [
    ...new Set(hosts.filter((host) => host.optional && purposes.includes(host.optional)).map((host) => host.origin)),
  ].map((origin) => origin + "/*");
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

export function chromeAction(
  orders = optionalHosts([], "order-history", 2),
  messaging = optionalHosts([], "buyer-messages", 1),
  grant = orders,
): ConnectorBackgroundPorts["action"] {
  let displayed: string | undefined;
  let useAccessPage = false;
  const showAccessPage = async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL("order-access.html") });
  };
  return {
    onClicked: (listener) => {
      // The access page can grant permission while this worker is still warm.
      chrome.storage.session.onChanged?.addListener(({ orderHistoryPrompt }) => {
        if (displayed === prompt && orderHistoryPrompt?.oldValue && !orderHistoryPrompt.newValue) {
          displayed = undefined;
          useAccessPage = false;
        }
      });
      chrome.action.onClicked.addListener(
        chromeListener(async () => {
          if (displayed === prompt && !useAccessPage) {
            // Chrome requires the native request to precede every await.
            const requested = grant.request();
            if (!(await requested)) {
              const orderRequired = (await orders.access()) === "required";
              if (orderRequired) {
                useAccessPage = true;
                await chrome.storage.session.set({ orderHistoryDeclined: true });
                await showAccessPage();
              }
              return;
            }
            displayed = "paired-idle";
            await chrome.storage.session.remove(["orderHistoryPrompt", "orderHistoryDeclined"]);
            await chrome.action.setTitle({ title: displayed });
            return;
          }
          // A cold worker cannot recover its last prompt synchronously. Give
          // the seller a fresh gesture rather than losing it across an await.
          if (
            displayed === prompt ||
            (displayed === undefined && (await chrome.storage.session.get(["orderHistoryPrompt"])).orderHistoryPrompt)
          ) {
            await showAccessPage();
            return;
          }
          await listener();
        }),
      );
    },
    setBadge: ({ state, stagedHold, workRefused, lastFailure }) =>
      chrome.action.setBadgeText({ text: stagedHold || workRefused || lastFailure ? "!" : badges[state] }),
    setTitle: async ({ state, stagedHold, needsHistoryAccess, workRefused, lastFailure }) => {
      // A refused pairing gets no work, so it has nothing to ask TCGplayer access for.
      const paired = state === "paired-idle" && !stagedHold && !workRefused;
      const supported = paired && ((await orders.access()) === "required" || (await messaging.access()) === "required");
      const session = chrome.permissions
        ? await chrome.storage.session.get(["orderHistoryPrompt", "orderHistoryDeclined"])
        : {};
      const show = supported && (needsHistoryAccess ?? session.orderHistoryPrompt);
      useAccessPage = Boolean(show && session.orderHistoryDeclined);
      // The refusal comes first: a hold it was told about earlier cannot be acted on until it pairs again.
      // The access prompt stays ahead of the last failure, because the next click answers it.
      displayed = workRefused
        ? workRefusedTitle
        : stagedHold
          ? [stagedHold.summary, stagedHold.nextAction].filter(Boolean).join(" ")
          : show
            ? prompt
            : (lastFailureText(lastFailure) ?? state);
      if (show && !session.orderHistoryPrompt) await chrome.storage.session.set({ orderHistoryPrompt: true });
      if (!show && session.orderHistoryPrompt)
        await chrome.storage.session.remove(["orderHistoryPrompt", "orderHistoryDeclined"]);
      await chrome.action.setTitle({ title: displayed });
    },
    openPage: async (url) => {
      await chrome.tabs.create({ url });
    },
  };
}

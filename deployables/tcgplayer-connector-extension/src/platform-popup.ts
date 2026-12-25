import { createStatusRelay, frameHeight, popupFrame, readCatalog } from "./platform-popup-view";

const popupFrameElement = document.querySelector<HTMLIFrameElement>("iframe");
if (!popupFrameElement) throw new Error("platform-popup-frame-refused");
const frame = popupFrameElement;
const frameWindow = frame.contentWindow as Window | null;
if (!frameWindow) throw new Error("platform-popup-frame-refused");
frame.width = String(popupFrame.width);
frame.height = String(popupFrame.initialHeight);

const actions = ["refresh", "start-pairing", "request-optional-hosts", "ready", "resize"];
function trusted(event: MessageEvent<unknown>): event is MessageEvent<{ action: string; height?: unknown }> {
  const data = event.data;
  return (
    event.source === frameWindow &&
    event.origin === "null" &&
    typeof data === "object" &&
    data !== null &&
    "action" in data &&
    typeof data.action === "string" &&
    actions.includes(data.action)
  );
}

// The sandboxed page may not be listening yet when the first status is ready; it says when it is.
const relay = createStatusRelay((payload) => frameWindow!.postMessage(payload, "*"));

async function load() {
  let seller: unknown;
  try {
    seller = await chrome.runtime.sendMessage({ type: "connector-status" });
  } catch {
    seller = { ok: false };
  }
  const catalog = await readCatalog((message) => chrome.runtime.sendMessage(message));
  relay.publish({ seller, catalog });
}

window.addEventListener("message", (event) => {
  if (!trusted(event)) return;
  const { action } = event.data;
  if (action === "ready") relay.ready();
  else if (action === "resize") {
    const height = frameHeight(event.data.height);
    if (height !== null) frame.height = String(height);
  } else if (action === "start-pairing") void chrome.runtime.sendMessage({ type: "start-pairing" }).then(load, load);
  else if (action === "request-optional-hosts")
    void chrome.runtime.sendMessage({ type: "request-optional-hosts" }).then(load, load);
  else void load();
});
void load();

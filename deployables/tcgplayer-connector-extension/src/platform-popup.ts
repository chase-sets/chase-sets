const popupFrame = document.querySelector<HTMLIFrameElement>("iframe");
if (!popupFrame) throw new Error("platform-popup-frame-refused");
const frameWindow = popupFrame.contentWindow as Window | null;
if (!frameWindow) throw new Error("platform-popup-frame-refused");

function trusted(event: MessageEvent<unknown>): boolean {
  const data = event.data;
  return (
    event.source === frameWindow &&
    event.origin === "null" &&
    typeof data === "object" &&
    data !== null &&
    "action" in data &&
    (data.action === "refresh" || data.action === "start-pairing" || data.action === "request-optional-hosts")
  );
}

async function load() {
  let seller: unknown;
  try {
    seller = await chrome.runtime.sendMessage({ type: "connector-status" });
  } catch {
    seller = { ok: false };
  }
  let catalog: unknown[];
  try {
    catalog = await Promise.all(
      ["staging", "production"].map((environment) => chrome.runtime.sendMessage({ action: "status", environment })),
    );
  } catch {
    catalog = [{ state: "unavailable" }, { state: "unavailable" }];
  }
  frameWindow!.postMessage({ seller, catalog }, "*");
}

window.addEventListener("message", (event) => {
  if (!trusted(event)) return;
  if (event.data.action === "start-pairing") void chrome.runtime.sendMessage({ type: "start-pairing" }).then(load);
  else if (event.data.action === "request-optional-hosts")
    void chrome.runtime.sendMessage({ type: "request-optional-hosts" }).then(load);
  else void load();
});

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.dataset.action === "start-pairing") void chrome.runtime.sendMessage({ type: "start-pairing" }).then(load);
  else if (target.dataset.action === "request-optional-hosts")
    void chrome.runtime.sendMessage({ type: "request-optional-hosts" }).then(load);
});
void load();

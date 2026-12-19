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
    data.action === "refresh"
  );
}

async function load() {
  let seller: unknown;
  try {
    seller = await chrome.runtime.sendMessage({ type: "status" });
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
  if (trusted(event)) void load();
});
void load();

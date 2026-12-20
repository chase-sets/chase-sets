const seller = document.querySelector<HTMLElement>("#seller");
const catalog = document.querySelector<HTMLElement>("#catalog");
const refresh = document.querySelector<HTMLButtonElement>("#refresh");
const pair = document.querySelector<HTMLButtonElement>("#pair");
const permissions = document.querySelector<HTMLButtonElement>("#permissions");

function closedStatus(value: unknown): string {
  if (!value || typeof value !== "object") return "Unavailable";
  if ("ok" in value && value.ok === true && "status" in value && value.status && typeof value.status === "object") {
    const state = (value.status as { state?: unknown }).state;
    return typeof state === "string" ? state : "Unavailable";
  }
  if ("state" in value && typeof value.state === "string") return value.state;
  return "Unavailable";
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.origin !== "chrome-extension://" + location.host) return;
  const data = event.data;
  if (!data || typeof data !== "object" || !("seller" in data) || !("catalog" in data) || !Array.isArray(data.catalog))
    return;
  if (seller) seller.textContent = closedStatus(data.seller);
  if (catalog)
    catalog.textContent = data.catalog
      .slice(0, 2)
      .map((value: unknown, index: number) => `${index ? "production" : "staging"}: ${closedStatus(value)}`)
      .join(" · ");
});

refresh?.addEventListener("click", () =>
  window.parent.postMessage({ action: "refresh" }, "chrome-extension://" + location.host),
);
pair?.addEventListener("click", () =>
  window.parent.postMessage({ action: "start-pairing" }, "chrome-extension://" + location.host),
);
permissions?.addEventListener("click", () =>
  window.parent.postMessage({ action: "request-optional-hosts" }, "chrome-extension://" + location.host),
);

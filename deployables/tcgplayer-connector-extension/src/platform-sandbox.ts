import { catalogFailures, catalogState, sellerView } from "./platform-popup-view";

const parentOrigin = "chrome-extension://" + location.host;
const seller = document.querySelector<HTMLElement>("#seller");
const sellerDetail = document.querySelector<HTMLElement>("#seller-detail");
const catalog = document.querySelector<HTMLElement>("#catalog");
const catalogDetail = document.querySelector<HTMLElement>("#catalog-detail");
const refresh = document.querySelector<HTMLButtonElement>("#refresh");
const pair = document.querySelector<HTMLButtonElement>("#pair");
const permissions = document.querySelector<HTMLButtonElement>("#permissions");

function reportHeight() {
  window.parent.postMessage({ action: "resize", height: document.documentElement.scrollHeight }, parentOrigin);
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.origin !== parentOrigin) return;
  const data = event.data;
  if (!data || typeof data !== "object" || !("seller" in data) || !("catalog" in data) || !Array.isArray(data.catalog))
    return;
  const view = sellerView(data.seller);
  if (seller) seller.textContent = view.state;
  if (sellerDetail) {
    sellerDetail.textContent = view.detail ?? "";
    sellerDetail.hidden = view.detail === null;
  }
  if (pair) pair.hidden = !view.canPair;
  if (catalog)
    catalog.textContent = data.catalog
      .slice(0, 2)
      .map((value: unknown, index: number) => `${index ? "production" : "staging"}: ${catalogState(value)}`)
      .join(" · ");
  if (catalogDetail) {
    const failures = catalogFailures(data.catalog);
    catalogDetail.textContent = failures.join("\n");
    catalogDetail.hidden = failures.length === 0;
  }
  reportHeight();
});

refresh?.addEventListener("click", () => window.parent.postMessage({ action: "refresh" }, parentOrigin));
pair?.addEventListener("click", () => window.parent.postMessage({ action: "start-pairing" }, parentOrigin));
permissions?.addEventListener("click", () =>
  window.parent.postMessage({ action: "request-optional-hosts" }, parentOrigin),
);
// The popup may have posted the status before this listener existed: ask for it again.
window.parent.postMessage({ action: "ready" }, parentOrigin);
reportHeight();

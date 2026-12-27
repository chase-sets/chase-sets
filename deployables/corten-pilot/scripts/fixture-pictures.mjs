import { fileURLToPath } from "node:url";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const svg = (path) => ({ path: at(path), contentType: "image/svg+xml" });

/**
 * A stand-in for a picture the marketplace's local fixtures name on the development image host, or
 * null for any other address. A raster the repository does not carry becomes a card back.
 */
export function fixturePicture(address) {
  const url = new URL(address);
  // Every promoted catalog picture is the one approved face the landing page already carries.
  if (url.origin === "https://assets.chasesets.com") return { path: at("../public/static/home/bulbasaur-166.webp") };
  if (url.origin === "https://cdn.example" && /_t\.jpg$/.test(url.pathname)) return svg("./fixtures/halo-front.svg");
  if (url.origin !== "http://localhost:7753") return null;
  const name = url.pathname.match(/^\/fake-cdn\/(halo-front|halo-back|orbit|nebula|lunar|eclipse)\.svg$/)?.[1];
  if (name) return svg(`./fixtures/${name}.svg`);
  if (url.pathname === "/fake-cdn/assets/product-image-placeholder.svg") {
    return svg("../marketplace/fake-cdn/assets/product-image-placeholder.svg");
  }
  if (/^\/fake-cdn\/.+\.(png|webp)$/.test(url.pathname)) {
    return { path: at("../marketplace/fake-cdn/assets/pokemon-card-back.png"), contentType: "image/png" };
  }
  return null;
}

/** Runs in the page as Stripe.js: the calls the pilot's secure steps make, drawing a labeled box. */
function stripe() {
  const element = () => {
    const box = document.createElement("div");
    box.textContent = "Stripe’s payment fields load here";
    Object.assign(box.style, { padding: "2rem 1rem", border: "1px dashed currentColor", textAlign: "center" });
    const heard = {};
    return {
      on: (event, then) => (heard[event] = then),
      mount(target) {
        target.append(box);
        setTimeout(() => heard.ready?.());
      },
      unmount: () => box.remove(),
      destroy: () => box.remove(),
    };
  };
  window.Stripe = () => ({
    elements: () => ({ create: element }),
    confirmPayment: async () => ({}),
    initCheckoutElementsSdk: () => ({
      createPaymentElement: element,
      loadActions: async () => ({ type: "success", actions: {} }),
    }),
  });
}

/** Stripe.js for a local page, or null for any other address. Nothing entered here goes anywhere. */
export function stripeStandIn(address) {
  if (new URL(address).href !== "https://js.stripe.com/endive/stripe.js") return null;
  return { contentType: "text/javascript", body: `(${stripe})();` };
}

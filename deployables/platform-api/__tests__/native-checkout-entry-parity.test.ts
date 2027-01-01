import { describeParity } from "./native-parity/spec";

const entry = () => import("./native-parity/checkout-entry");
const cancels = () => import("./native-parity/checkout-cancels");

describeParity(
  "the native host begins, previews and cancels a checkout, and quotes a cart",
  async () => (await import("./native-parity/checkout-subject")).checkoutEntry,
  {
    "every caller": async () => (await entry()).callers,
    "checkouts of a cart": async () => (await entry()).ofCarts,
    "carts that are full": async () => (await entry()).full,
    "cards that are bought at once": async () => (await entry()).atOnceBought,
    "checkouts of an Offer": async () => (await entry()).ofOffers,
    "what a cart costs delivered": async () => (await entry()).quotes,
    "what a checkout would come to": async () => (await cancels()).previews,
    "checkouts that are cancelled": async () => (await cancels()).cancels,
    "a cancel while the TypeScript API confirms": async () => (await cancels()).duringConfirms,
    "a marketplace that is closed": async () => (await cancels()).closed,
    "everything stored": async () => (await cancels()).kept,
    "many at once": async () => (await cancels()).crowds,
    "hosts that die": async () => (await cancels()).failures,
  },
);

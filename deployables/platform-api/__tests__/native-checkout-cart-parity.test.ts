import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/checkout-cart-changes");

describeParity(
  "the native host changes carts",
  async () => (await import("./native-parity/checkout-subject")).checkout,
  {
    "every caller who changes a cart": async () => (await changes()).writers,
    "lines that are added": async () => (await changes()).added,
    "lines that change": async () => (await changes()).changed,
    "carts an account has claimed": async () => (await changes()).claimed,
    "a guest's cart taken into an account's": async () => (await changes()).merged,
    "how much a guest may add": async () => (await changes()).limited,
    "everything stored": async () => (await changes()).kept,
    "changes at once": async () => (await changes()).crowds,
    "a host that dies at a change": async () => (await changes()).failures,
    "carts taken over at once, and by a host that dies": async () => (await changes()).taken,
  },
);

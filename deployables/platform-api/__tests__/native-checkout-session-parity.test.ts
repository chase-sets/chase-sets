import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/checkout-session-changes");

describeParity(
  "the native host takes a buyer's choices for a checkout",
  async () => (await import("./native-parity/checkout-subject")).checkout,
  {
    "every caller who chooses": async () => (await changes()).writers,
    "what is chosen": async () => (await changes()).choices,
    "checkouts with a history": async () => (await changes()).histories,
    "a marketplace that is closed": async () => (await changes()).closed,
    "everything stored": async () => (await changes()).kept,
    "choices at once": async () => (await changes()).crowds,
    "a host that dies at a choice": async () => (await changes()).failures,
  },
);

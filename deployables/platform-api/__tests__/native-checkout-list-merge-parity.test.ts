import { describeParity } from "./native-parity/spec";

const merge = () => import("./native-parity/checkout-list-merge");

describeParity(
  "the native host takes a guest's Sell List into an account's",
  async () => (await import("./native-parity/checkout-subject")).checkout,
  {
    "every caller who takes a list": async () => (await merge()).callers,
    "lists of every kind": async () => (await merge()).every,
    "lists nobody may take": async () => (await merge()).refused,
    "everything stored": async () => (await merge()).kept,
    "one list at once": async () => (await merge()).crowds,
    "a host that dies as it takes one": async () => (await merge()).failures,
  },
);

import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/checkout-list-changes");

describeParity(
  "the native host changes Sell Lists",
  async () => (await import("./native-parity/checkout-subject")).checkout,
  {
    "every caller who changes a list": async () => (await changes()).writers,
    "lines that are added": async () => (await changes()).added,
    "lines for an Offer": async () => (await changes()).offered,
    "lines that are taken out": async () => (await changes()).removed,
    "lists with a history": async () => (await changes()).remembered,
    "what a seller confirmed": async () => (await changes()).confirmations,
    "how much a guest may add": async () => (await changes()).limited,
    "everything stored": async () => (await changes()).kept,
    "changes at once": async () => (await changes()).crowds,
    "a host that dies at a change": async () => (await changes()).failures,
  },
);

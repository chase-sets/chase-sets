import { describeParity } from "./native-parity/spec";

const postage = () => import("./native-parity/fulfillment-postage");

describeParity(
  "the native host shows and drops label batches",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentPostage,
  {
    "how a label stands": async () => (await postage()).standing,
    "what a seller confirmed": async () => (await postage()).kept,
    "what a request may say": async () => (await postage()).asked,
    "labels that are dropped": async () => (await postage()).dropped,
    "orders to choose from": async () => (await postage()).choosing,
    "batches to go on with": async () => (await postage()).goingOn,
    "a host without an account": async () => (await postage()).withoutAccount,
    "hosts that die": async () => (await postage()).dropsCut,
    "many at once": async () => (await postage()).dropsAtOnce,
    "everything stored": async () => (await postage()).stored,
  },
  { TZ: "UTC" },
);

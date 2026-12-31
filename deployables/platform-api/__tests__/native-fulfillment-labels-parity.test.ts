import { describeParity } from "./native-parity/spec";

const labels = () => import("./native-parity/fulfillment-labels");

describeParity(
  "the native host buys and voids labels",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentLabels,
  {
    "labels that are bought": async () => (await labels()).bought,
    "what a body may say": async () => (await labels()).bodies,
    "labels the carrier does not sell": async () => (await labels()).unsold,
    "labels that are given back": async () => (await labels()).voided,
    "shipments in every state": async () => (await labels()).everyState,
    "keys that were used": async () => (await labels()).keys,
    "purchases that were not finished": async () => (await labels()).unfinished,
    "orders whose payment is disputed": async () => (await labels()).disputed,
    "every caller": async () => (await labels()).callers,
    "a host without an account": async () => (await labels()).withoutAccount,
    "labels of a channel's orders": async () => (await import("./native-parity/fulfillment-postage")).droppedForATest,
    "everything stored": async () => (await labels()).stored,
    "hosts that die": async () => (await labels()).cut,
    "orders that are held once the purchase is stored": async () => (await labels()).overtaken,
    "a database that is away for a moment": async () => (await labels()).away,
    "many at once": async () => (await labels()).atOnce,
  },
  // The end of a purchase's target is a date as the process writes it.
  { TZ: "UTC" },
);

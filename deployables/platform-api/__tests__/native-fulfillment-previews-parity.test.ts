import { describeParity } from "./native-parity/spec";

const previews = () => import("./native-parity/fulfillment-previews");
const subject = () => import("./native-parity/fulfillment-subject");

describeParity(
  "the native host reviews labels before they are bought",
  async () => (await subject()).fulfillmentLabels,
  {
    "an address only its channel has": async () => (await previews()).unconnected,
    "packages and their prices": async () => (await previews()).offered,
    "orders that get no label": async () => (await previews()).excluded,
    "prices the carrier does not give": async () => (await previews()).unpriced,
    "prices that take long": async () => (await previews()).slow,
    "another label": async () => (await previews()).another,
    "what a request may say": async () => (await previews()).asked,
    "what cannot be read": async () => (await previews()).unread,
    "the largest selection": async () => (await previews()).largest,
    "a seller's own preferences": async () => (await previews()).preferred,
    "hosts that die": async () => (await previews()).cut,
    "many at once": async () => (await previews()).crowd,
    "everything stored": async () => (await previews()).stored,
  },
  { TZ: "UTC" },
);

describeParity(
  "the native host reviews labels that a wallet pays for",
  async () => (await subject()).fulfillmentLive,
  {
    "what a wallet pays for": async () => (await previews()).paid,
    "everything stored": async () => (await previews()).stored,
  },
  { TZ: "UTC" },
);

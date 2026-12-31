import { describeParity } from "./native-parity/spec";

const purchases = () => import("./native-parity/fulfillment-purchases");
const subject = () => import("./native-parity/fulfillment-subject");

describeParity(
  "the native host buys the labels a seller confirmed",
  async () => (await subject()).fulfillmentLabels,
  {
    "an address only its channel has": async () => (await purchases()).unconnected,
    "labels as they were reviewed": async () => (await purchases()).bought,
    "a review that is another by now": async () => (await purchases()).differing,
    "what the carrier says": async () => (await purchases()).answered,
    "orders that changed since": async () => (await purchases()).since,
    "purchases that were left": async () => (await purchases()).unfinished,
    "another label": async () => (await purchases()).another,
    "a carrier that takes long": async () => (await purchases()).slow,
    "a confirmation in parts": async () => (await purchases()).longest,
    "what a request may say": async () => (await purchases()).asked,
    "hosts that die": async () => (await purchases()).cut,
    "many at once": async () => (await purchases()).crowd,
    "everything stored": async () => (await purchases()).stored,
  },
  { TZ: "UTC" },
);

describeParity(
  "the native host buys labels that a wallet pays for",
  async () => (await subject()).fulfillmentLive,
  {
    "what a wallet pays for": async () => (await purchases()).paid,
    "hosts that die": async () => (await purchases()).paidCut,
    "many at once": async () => (await purchases()).paidAtOnce,
    "everything stored": async () => (await purchases()).stored,
  },
  { TZ: "UTC" },
);

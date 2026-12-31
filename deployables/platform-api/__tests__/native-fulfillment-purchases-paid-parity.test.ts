import { describeParity } from "./native-parity/spec";

const purchases = () => import("./native-parity/fulfillment-purchases");
const subject = () => import("./native-parity/fulfillment-subject");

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

import { describeParity } from "./native-parity/spec";

const returns = () => import("./native-parity/fulfillment-return-labels");
const subject = () => import("./native-parity/fulfillment-subject");

describeParity(
  "the native host charges and returns what a return label costs",
  async () => (await subject()).fulfillmentLive,
  {
    "what a wallet pays for": async () => (await returns()).paid,
    "labels that go back": async () => (await returns()).refunded,
    "money that is held and charged once": async () => (await returns()).paidOnce,
    "everything stored": async () => (await returns()).stored,
  },
  { TZ: "UTC" },
);

import { describeParity } from "./native-parity/spec";

const purchases = () => import("./native-parity/fulfillment-purchases");
const subject = () => import("./native-parity/fulfillment-subject");
const voids = () => import("./native-parity/fulfillment-voids");

describeParity(
  "the native host charges and returns what a label costs",
  async () => (await subject()).fulfillmentLive,
  {
    "labels that are found": async () => (await voids()).charged,
    "labels that go back": async () => (await voids()).refunded,
    "everything stored": async () => (await purchases()).stored,
  },
  { TZ: "UTC" },
);

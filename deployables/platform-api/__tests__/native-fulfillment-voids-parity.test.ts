import { describeParity } from "./native-parity/spec";

const purchases = () => import("./native-parity/fulfillment-purchases");
const subject = () => import("./native-parity/fulfillment-subject");
const voids = () => import("./native-parity/fulfillment-voids");

describeParity(
  "the native host checks and voids the labels of a batch",
  async () => (await subject()).fulfillmentLabels,
  {
    "an address only its channel has": async () => (await voids()).unconnected,
    "what the carrier says of a label": async () => (await voids()).checked,
    "purchases that were left": async () => (await voids()).standing,
    "labels that go back": async () => (await voids()).voided,
    "labels that stay": async () => (await voids()).unvoided,
    "what a request may say": async () => (await voids()).asked,
    "hosts that die": async () => (await voids()).cut,
    "many at once": async () => (await voids()).crowd,
    "everything stored": async () => (await purchases()).stored,
  },
  { TZ: "UTC" },
);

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

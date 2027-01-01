import { describeParity } from "./native-parity/spec";

const returns = () => import("./native-parity/fulfillment-return-labels");
const subject = () => import("./native-parity/fulfillment-subject");

describeParity(
  "the native host buys, checks and voids return labels",
  async () => (await subject()).fulfillmentLabels,
  {
    "what is bought": async () => (await returns()).buying,
    "what has no return": async () => (await returns()).blocked,
    "orders by their number": async () => (await returns()).found,
    "purchases that were left": async () => (await returns()).standing,
    "what the carrier says": async () => (await returns()).answered,
    "labels that go back": async () => (await returns()).voided,
    "labels that stay": async () => (await returns()).unvoided,
    "what a request may say": async () => (await returns()).asked,
    "hosts that die": async () => (await returns()).cut,
    "many at once": async () => (await returns()).crowd,
    "everything stored": async () => (await returns()).stored,
  },
  { TZ: "UTC" },
);

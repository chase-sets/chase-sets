import { describeParity } from "./native-parity/spec";

const sheets = () => import("./native-parity/fulfillment-sheets");

describeParity(
  "the native host puts the labels of a batch on sheets",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentLabels,
  {
    "every kind of label": async () => (await sheets()).kinds,
    "labels that cannot be had": async () => (await sheets()).missing,
    "large sheets": async () => (await sheets()).large,
    "what a request may say": async () => (await sheets()).asked,
    "a host without an account": async () => (await sheets()).withoutAccount,
    "everything stored": async () => (await sheets()).stored,
  },
);

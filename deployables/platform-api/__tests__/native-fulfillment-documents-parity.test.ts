import { describeParity } from "./native-parity/spec";

const documents = () => import("./native-parity/fulfillment-documents");

describeParity(
  "the native host tells the packing slips of label batches",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillmentPostage,
  {
    "how a label stands": async () => (await documents()).standing,
    "packages that were sent": async () => (await documents()).sent,
    "where a label goes and comes from": async () => (await documents()).addresses,
    "the cards of a slip": async () => (await documents()).cards,
    "more than a sheet": async () => (await documents()).many,
    "what a request may say": async () => (await documents()).asked,
    "what cannot be read": async () => (await documents()).unread,
    "a review where no labels are sold": async () => (await import("./native-parity/fulfillment-previews")).unsold,
    "labels where none are sold": async () => (await import("./native-parity/fulfillment-purchases")).unsold,
    "return labels where none are sold": async () => (await import("./native-parity/fulfillment-return-labels")).unsold,
    "a host without an account": async () => (await documents()).withoutAccount,
    "everything stored": async () => (await documents()).stored,
  },
);

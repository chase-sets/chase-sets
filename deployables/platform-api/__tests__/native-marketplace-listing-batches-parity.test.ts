import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-listing-batches");
const forms = () => import("./native-parity/marketplace-listing-forms");

/** What a seller changes of many listings at once, and what a form says before it is sent, on databases of their own. */
describeParity(
  "the native host stores what a seller changes of many listings",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await writes()).batchCallers,
    "batches that are refused": async () => (await writes()).batchRefusals,
    "forms that are refused": async () => (await forms()).formRefusals,
    "listings that go off sale together": async () => (await writes()).offTogether,
    "prices of many listings": async () => (await writes()).pricedTogether,
    "prices that are not taken": async () => (await writes()).pricesNotTaken,
    "prices at the pace a policy sets": async () => (await writes()).pricesPaced,
    "batches others decide on": async () => (await writes()).batchesDecidedOn,
    "forms before they are sent": async () => (await forms()).formsPrepared,
    "forms a browser kept": async () => (await forms()).formsKept,
    "batches that are sent again": async () => (await forms()).batchesRetried,
    "batches nobody can read": async () => (await forms()).batchesDamaged,
    "batches behind another": async () => (await writes()).batchesHeldUp,
    "batches that broke off": async () => (await forms()).batchesBroken,
    "everything stored": async () => (await forms()).batchesStored,
    "many at once": async () => (await forms()).batchRaces,
  },
);

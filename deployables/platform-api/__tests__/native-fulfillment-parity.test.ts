import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/fulfillment-reads");
const changes = () => import("./native-parity/fulfillment-changes");
const returns = () => import("./native-parity/fulfillment-returns");
const settings = () => import("./native-parity/fulfillment-settings");

describeParity(
  "the native host answers for Fulfillment",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillment,
  {
    "what was bought and sold": async () => (await reads()).lists,
    "one shipment": async () => (await reads()).details,
    "what a buyer is not told": async () => (await reads()).buyers,
    "what needs the seller": async () => (await reads()).needingTheSeller,
    "packing slips": async () => (await reads()).slips,
    "what became of a change": async () => (await settings()).recoveries,
    "how channels ship": async () => (await settings()).preferences,
    "where a seller ships from": async () => (await settings()).setups,
    "what waits at a facility": async () => (await returns()).queues,
    "what a parcel is": async () => (await returns()).resolved,
    "every caller on every route": async () => (await reads()).callers,
    "every caller at a facility": async () => (await returns()).staff,
    "what only the native host refuses": async () => (await reads()).refused,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "reads that wait for handled events alone": async () => (await changes()).handledEvents,
    "reads after what the TypeScript API writes": async () => (await settings()).afterChanges,
    "a return after a correction": async () => (await returns()).corrected,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

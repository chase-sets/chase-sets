import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/inventory-reads");
const files = () => import("./native-parity/inventory-file-reads");
const changes = () => import("./native-parity/inventory-changes");
const handled = () => import("./native-parity/inventory-handled");

describeParity(
  "the native host answers for Inventory",
  async () => (await import("./native-parity/inventory-subject")).inventory,
  {
    "a seller's stock and where it is": async () => (await reads()).stock,
    "what a card can be stocked as": async () => (await reads()).catalog,
    "what came back": async () => (await reads()).returnsAndRestock,
    "what became of a change": async () => (await reads()).results,
    "the listings of a channel": async () => (await reads()).links,
    "how long money is away": async () => (await reads()).money,
    "files that were imported": async () => (await files()).imports,
    "a seller's own record": async () => (await files()).switching,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "reads that wait for handled events alone": async () => (await handled()).handledEvents,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/inventory-reads");
const files = () => import("./native-parity/inventory-file-reads");
const exported = () => import("./native-parity/inventory-exports");
const changes = () => import("./native-parity/inventory-changes");
const locations = () => import("./native-parity/inventory-locations");
const adjustments = () => import("./native-parity/inventory-adjustments");
const sales = () => import("./native-parity/inventory-offline-sales");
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
    "imports that somebody watches": async () => (await files()).streams,
    "a seller's own record": async () => (await files()).switching,
    "files that a seller saves": async () => (await exported()).exports,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "reads that wait for handled events alone": async () => (await handled()).handledEvents,
    "relayed requests": async () => (await changes()).relayed,
    "changes nobody may make": async () => (await locations()).refused,
    "a change of a place by every caller": async () => (await locations()).callers,
    "places that are added, told anew and put away": async () => (await locations()).changed,
    "receipts that are damaged": async () => (await locations()).damaged,
    "changes that wait for each other": async () => (await locations()).heldUp,
    "changes that are cut off": async () => (await locations()).failures,
    "changes of stock nobody may make": async () => (await adjustments()).refused,
    "a change of stock by every caller": async () => (await adjustments()).callers,
    "more, less and what it cost": async () => (await adjustments()).changed,
    "less than orders need": async () => (await adjustments()).kept,
    "stock others decide on": async () => (await adjustments()).decided,
    "a certified card on one item": async () => (await adjustments()).certified,
    "receipts of stock that are damaged": async () => (await adjustments()).damaged,
    "changes of stock that wait for each other": async () => (await adjustments()).heldUp,
    "changes of stock that are cut off": async () => (await adjustments()).failures,
    "sales nobody may record": async () => (await sales()).refused,
    "a sale by every caller": async () => (await sales()).callers,
    "sales outside Chase Sets": async () => (await sales()).sold,
    "sales of what orders need": async () => (await sales()).kept,
    "sales of stock others decide on": async () => (await sales()).decided,
    "sales that are damaged": async () => (await sales()).damaged,
    "sales that wait for each other": async () => (await sales()).heldUp,
    "sales that are cut off": async () => (await sales()).failures,
    "everything stored": async () => (await changes()).stored,
    "changes at one time": async () => (await locations()).races,
    "changes of stock at one time": async () => (await adjustments()).races,
    "sales at one time": async () => (await sales()).races,
  },
);

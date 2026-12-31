import { describeParity } from "./native-parity/spec";

const detach = () => import("./native-parity/catalog-detach");

describeParity(
  "the native host decides what a promotion decides",
  async () => (await import("./native-parity/catalog-promotions-subject")).catalogPromotions,
  {
    "every caller who takes keys from an item": async () => (await detach()).callers,
    "a list of keys that is none": async () => (await detach()).asked,
    "keys that leave an item": async () => (await detach()).taken,
    "a key that several cards have": async () => (await detach()).shared,
    "keys that stay where they are": async () => (await detach()).kept,
    "keys taken twice at once": async () => (await detach()).overtaken,
    "everything stored": async () => (await detach()).stored,
    "histories that nobody can read": async () => (await detach()).unread,
  },
);

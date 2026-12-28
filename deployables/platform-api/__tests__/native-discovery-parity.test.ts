import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/discovery-reads");
const changes = () => import("./native-parity/discovery-changes");

describeParity(
  "the native host answers for Discovery",
  async () => (await import("./native-parity/discovery-subject")).discovery,
  {
    listings: async () => (await reads()).listings,
    "sellers and their listings": async () => (await reads()).sellers,
    "sellers' reviews": async () => (await reads()).reviews,
    "the sitemap": async () => (await reads()).sitemap,
    categories: async () => (await reads()).categories,
    items: async () => (await reads()).items,
    "what a seller sees beside an item": async () => (await reads()).overlays,
    "an account's own lists": async () => (await reads()).lists,
    "every caller on every route": async () => (await reads()).callers,
    "what only the native host refuses": async () => (await reads()).refused,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

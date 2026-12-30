import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/discovery-reads");
const search = () => import("./native-parity/discovery-search");
const shopping = () => import("./native-parity/discovery-shopping");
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
    "what somebody types": async () => (await search()).suggestions,
    "what a search puts in a cart": async () => (await search()).previews,
    "the printings of items": async () => (await search()).variants,
    "items like another": async () => (await search()).similar,
    sets: async () => (await search()).sets,
    "what a seller sees beside an item": async () => (await reads()).overlays,
    "an account's own lists": async () => (await reads()).lists,
    "what goes to Google": async () => (await shopping()).shoppingRows,
    "what there is to do for Google": async () => (await shopping()).shoppingMaintenance,
    "what Google says": async () => (await shopping()).shoppingDiagnostics,
    "the jobs that send it": async () => (await shopping()).shoppingJobs,
    "jobs that somebody watches": async () => (await shopping()).shoppingStreams,
    "every caller on every route": async () => (await reads()).callers,
    "what only the native host refuses": async () => (await reads()).refused,
    "rows nobody can read": async () => (await changes()).unread,
    "what goes to Google and cannot be read": async () => (await shopping()).shoppingUnread,
    "words that stand for others": async () => (await changes()).vocabulary,
    "an index nobody can read": async () => (await changes()).damaged,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

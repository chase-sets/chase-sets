import { describeParity } from "./native-parity/spec";
import { woken } from "./native-parity/woken";

const reads = () => import("./native-parity/discovery-reads");
const search = () => import("./native-parity/discovery-search");
const items = () => import("./native-parity/discovery-item-search");
const shopping = () => import("./native-parity/discovery-shopping");
const changes = () => import("./native-parity/discovery-changes");
const alerts = () => import("./native-parity/discovery-alerts");
const guests = () => import("./native-parity/discovery-guest-alerts");
const jobs = () => import("./native-parity/discovery-shopping-jobs");

const heard = woken("discovery", (client) => client.query("LISTEN discovery_google_shopping_sync_job_events"));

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
    "the sets of cards": async () => (await import("./native-parity/discovery-card-sets")).cardSets,
    "items like another": async () => (await search()).similar,
    sets: async () => (await search()).sets,
    "how a search is answered": async () => (await items()).modes,
    "what a search is held to": async () => (await items()).filters,
    "a search, page after page": async () => (await items()).pages,
    "who says what words mean": async () => (await items()).provider,
    "who searches": async () => (await items()).sessions,
    "what a search needs": async () => (await items()).settings,
    "a search nobody can read": async () => (await items()).unread,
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
    "every caller who changes an alert": async () => (await alerts()).writers,
    "alerts that are set": async () => (await alerts()).created,
    "alerts that change": async () => (await alerts()).changed,
    "every caller as a guest": async () => (await guests()).writers,
    "what guests keep": async () => (await guests()).guests,
    "every caller who asks for a job": async () => (await jobs()).writers,
    "jobs that are asked for": async () => (await jobs()).requested(heard),
    "everything stored": async () => (await changes()).stored,
    "searches at once": async () => (await items()).crowds,
    "searches at once over few connections": async () => (await items()).few,
    "alerts at once": async () => (await alerts()).crowds,
    "guests at once": async () => (await guests()).crowds,
    "jobs at once": async () => (await jobs()).crowds,
    "a host that dies at an alert": async () => (await alerts()).failures,
    "a host that dies at what a guest keeps": async () => (await guests()).failures,
    "a host that dies at a job": async () => (await jobs()).failures,
  },
);

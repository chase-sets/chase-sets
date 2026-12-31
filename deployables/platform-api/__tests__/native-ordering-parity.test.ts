import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/ordering-reads");
const changes = () => import("./native-parity/ordering-changes");
const cleanup = () => import("./native-parity/ordering-cleanup");

describeParity(
  "the native host answers for Ordering",
  async () => (await import("./native-parity/ordering-subject")).ordering,
  {
    "purchases and sales": async () => (await reads()).lists,
    "one order": async () => (await reads()).details,
    "accepted offers": async () => (await reads()).acceptedOffers,
    "postage policies": async () => (await reads()).postagePolicies,
    "every caller on every route": async () => (await reads()).callers,
    "what only the native host refuses": async () => (await reads()).refused,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "reads after an offer was accepted": async () => (await changes()).afterAnOffer,
    "what may be reviewed": async () => (await changes()).reviewOutcomes,
    "relayed requests": async () => (await changes()).relayed,
    "what became of an order's stock": async () => (await cleanup()).cleanups,
    "who may ask what became of it": async () => (await cleanup()).cleanupRefusals,
    "everything stored": async () => (await changes()).stored,
  },
);

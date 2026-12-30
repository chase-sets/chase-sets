import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/checkout-reads");
const carts = () => import("./native-parity/checkout-carts");
const sessions = () => import("./native-parity/checkout-sessions");
const changes = () => import("./native-parity/checkout-changes");

describeParity(
  "the native host answers for Checkout",
  async () => (await import("./native-parity/checkout-subject")).checkout,
  {
    "a cart": async () => (await carts()).readCarts,
    "whether a cart can be bought": async () => (await carts()).judgeCarts,
    "a Sell List": async () => (await reads()).lists,
    "what a seller needs to confirm it": async () => (await reads()).sellers,
    "an Offer beside the seller's Listing": async () => (await reads()).matches,
    "what a payment came to": async () => (await reads()).payments,
    "what became of a command": async () => (await reads()).attempts,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "what a write has applied itself": async () => (await carts()).appliedInline,
    "how long a read waits": async () => (await changes()).ownLimits,
    "reads that wait for handled events alone": async () => (await changes()).handledEvents,
    "a checkout session": async () => (await sessions()).read,
    "what support looks up": async () => (await sessions()).support,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

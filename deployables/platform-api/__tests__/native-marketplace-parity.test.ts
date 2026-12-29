import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/marketplace-reads");
const changes = () => import("./native-parity/marketplace-changes");

describeParity(
  "the native host answers for Marketplace",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "a seller's listings": async () => (await reads()).lists,
    "one listing and its evidence": async () => (await reads()).details,
    "what a listing was offered for": async () => (await reads()).prices,
    "what became of a command": async () => (await reads()).commands,
    "what can be listed": async () => (await reads()).stock,
    "whether a seller sells": async () => (await reads()).seller,
    "what anyone may read": async () => (await reads()).open,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "another policy and no photos": async () => (await changes()).settings,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

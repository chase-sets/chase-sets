import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/marketplace-reads");
const changes = () => import("./native-parity/marketplace-changes");
const offers = () => import("./native-parity/marketplace-offer-reads");
const offerChanges = () => import("./native-parity/marketplace-offer-changes");
const metrics = () => import("./native-parity/marketplace-metrics");
const unlisted = () => import("./native-parity/marketplace-unlisted");
const policies = () => import("./native-parity/marketplace-policies");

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
    "a buyer's offers": async () => (await offers()).submissions,
    "what a seller could fill": async () => (await offers()).matched,
    "how a seller does": async () => (await metrics()).sellerMetrics,
    "what is not listed": async () => (await unlisted()).unlistedStock,
    "every caller on every route": async () => (await reads()).callers,
    "every caller on every route of offers": async () => (await offers()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "offers nobody can read": async () => (await offerChanges()).unreadOffers,
    "what a listing must show": async () => (await policies()).evidencePolicies,
    "another policy and no photos": async () => (await changes()).settings,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

import { limits } from "./native-parity/marketplace-limits";
import { describeParity } from "./native-parity/spec";

const reviews = () => import("./native-parity/marketplace-review-writes");
const states = () => import("./native-parity/marketplace-review-states");
const reports = () => import("./native-parity/marketplace-review-reports");
const policies = () => import("./native-parity/marketplace-policy-changes");
const together = () => import("./native-parity/marketplace-review-races");

/** What Marketplace is told, on databases of their own. */
describeParity(
  "the native host stores what Marketplace is told",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller on every route": async () => (await reviews()).callers,
    "reviews that are refused": async () => (await reviews()).refusals,
    "reviews and what follows": async () => (await reviews()).written,
    "reviews that are taken back": async () => (await reviews()).withdrawn,
    "reviews support looks at": async () => (await states()).supported,
    "reviews as they were left": async () => (await states()).histories,
    "attempts nobody can read": async () => (await states()).damaged,
    "reviews that are reported": async () => (await reports()).reported,
    "reports nobody can read": async () => (await reports()).damaged,
    "changes behind another": async () => (await together()).heldUp,
    "changes that broke off": async () => (await together()).failures,
    "everyone who would change a policy": async () => (await policies()).writers,
    "limits that are none": async () => (await policies()).gateRefusals,
    "limits that change": async () => (await policies()).gateChanges,
    "drafts that are refused": async () => (await policies()).draftRefusals,
    "drafts of every form": async () => (await policies()).draftsMade,
    "back to an older policy": async () => (await policies()).rollbacks,
    "policies behind another": async () => (await policies()).policiesTogether,
    "everything stored": async () => (await states()).stored,
    "many at once": async () => (await together()).races,
    "many policies at once": async () => (await policies()).policyRaces,
    "more than an account may send": async () => (await together()).limited,
  },
  limits,
);

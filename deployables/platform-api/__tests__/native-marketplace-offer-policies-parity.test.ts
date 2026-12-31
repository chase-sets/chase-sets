import { limits } from "./native-parity/marketplace-offer-limits";
import { describeParity } from "./native-parity/spec";

const writes = () => import("./native-parity/marketplace-offer-policy-writes");
const attempts = () => import("./native-parity/marketplace-attempts");

/** What buyers let their offers follow, on databases of their own. */
describeParity(
  "the native host stores what buyers let their offers follow",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await writes()).policyCallers,
    "changes that are refused": async () => (await writes()).policyRefusals,
    "terms that do not fit": async () => (await writes()).unfitting,
    "policies from first to last": async () => (await writes()).policyLives,
    "prices of every kind": async () => (await writes()).pricesHeld,
    "what changes before a buyer allows it": async () => (await writes()).overtaken,
    "as many offers as there may be": async () => (await writes()).manyOffers,
    "policies nobody can read": async () => (await writes()).policiesDamaged,
    "changes behind another": async () => (await writes()).policiesHeldUp,
    "changes that broke off": async () => (await writes()).policiesBroken,
    "what became of them": async () => (await attempts()).became(["offer-policy.command"]),
    "everything stored": async () => (await writes()).policiesStored,
    "many at once": async () => (await writes()).policyRaces,
  },
  limits,
);

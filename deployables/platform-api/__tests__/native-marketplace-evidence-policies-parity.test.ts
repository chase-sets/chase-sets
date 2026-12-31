import { describeParity } from "./native-parity/spec";

const steps = () => import("./native-parity/marketplace-evidence-steps");

/** What becomes of a draft of the policy of evidence, on databases of their own. */
describeParity(
  "the native host puts a policy of evidence in force",
  async () => (await import("./native-parity/marketplace-subject")).marketplace,
  {
    "every caller": async () => (await steps()).stepCallers,
    "drafts that are checked": async () => (await steps()).draftsChecked,
    "steps that are refused": async () => (await steps()).stepRefusals,
    "from a draft to its end": async () => (await steps()).draftLives,
    "steps beside another change": async () => (await steps()).stepsHeldUp,
    "steps that broke off": async () => (await steps()).stepsBroken,
    "everything stored": async () => (await steps()).stepsStored,
    "many at once": async () => (await steps()).stepRaces,
  },
);

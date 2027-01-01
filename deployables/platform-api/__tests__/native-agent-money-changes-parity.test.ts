import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-money-changes");

describeParity(
  "the native host lets an operator's agent settle what waits as the TypeScript API does",
  async () => (await import("./native-parity/agent-money-subject")).agentWallets,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    "facts that wait": async () => (await changes()).keptFacts,
    holds: async () => (await changes()).holds,
    "databases that fail": async () => (await changes()).failures,
    "everything stored": async () => (await changes()).kept,
    "many at once": async () => (await changes()).crowds,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

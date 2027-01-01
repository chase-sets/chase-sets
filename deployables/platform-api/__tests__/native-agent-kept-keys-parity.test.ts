import { describeParity } from "./native-parity/spec";

const keys = () => import("./native-parity/agent-kept-keys");

describeParity(
  "the native host makes a change once under an agent's key as the TypeScript API does",
  async () => (await import("./native-parity/agent-calls-subject")).agentCalls,
  {
    "every caller": async () => (await keys()).everybody,
    "calls that do not fit": async () => (await keys()).misfits,
    "calls that are repeated": async () => (await keys()).repeated,
    "keys that were used": async () => (await keys()).known,
    "a key without a place": async () => (await keys()).places,
    "databases that fail": async () => (await keys()).failures,
    "everything stored": async () => (await keys()).stored,
    "many at once, and a host that dies": async () => (await keys()).crowds,
    logs: async () => (await keys()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

import { describeParity } from "./native-parity/spec";

const identity = () => import("./native-parity/agent-identity");

describeParity(
  "the native host lets agents read accounts and their people as the TypeScript API does",
  async () => (await import("./native-parity/agent-identity-subject")).agentIdentity,
  {
    "every caller": async () => (await identity()).everybody,
    "an account of one's own": async () => (await identity()).own,
    settings: async () => (await identity()).settings,
    "databases that fail": async () => (await identity()).failures,
    operators: async () => (await identity()).operating,
    logs: async () => (await identity()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

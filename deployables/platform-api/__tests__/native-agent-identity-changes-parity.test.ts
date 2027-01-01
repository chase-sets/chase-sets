import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-identity-changes");

describeParity(
  "the native host lets agents change accounts and their people as the TypeScript API does",
  async () => (await import("./native-parity/agent-identity-subject")).agentIdentity,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    accounts: async () => (await changes()).housed,
    "accounts that are closed": async () => (await changes()).closed,
    people: async () => (await changes()).peopled,
    invitations: async () => (await changes()).invited,
    members: async () => (await changes()).belonging,
    keys: async () => (await changes()).programs,
    "databases that fail": async () => (await changes()).failures,
    "everything stored": async () => (await changes()).stored,
    "many at once, and a host that dies": async () => (await changes()).crowds,
    operators: async () => (await changes()).operating,
    logs: async () => (await changes()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

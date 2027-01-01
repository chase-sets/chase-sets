import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-marketplace-changes");

describeParity(
  "the native host lets agents change listings, offers and the evidence policy as the TypeScript API does",
  async () => (await import("./native-parity/agent-marketplace-subject")).agentMarketplace,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    listings: async () => (await changes()).listings,
    offers: async () => (await changes()).offers,
    "answers to offers": async () => (await changes()).accepted,
    "stock nobody listed": async () => (await changes()).reviewed,
    "the evidence policy": async () => (await changes()).ruled,
    "databases that fail": async () => (await changes()).failures,
    "everything stored": async () => (await changes()).stored,
    "many at once, and a host that dies": async () => (await changes()).crowds,
    settings: async () => (await changes()).settings,
    operators: async () => (await changes()).operating,
    logs: async () => (await changes()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

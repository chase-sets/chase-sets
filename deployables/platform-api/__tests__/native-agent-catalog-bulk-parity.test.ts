import { describeParity } from "./native-parity/spec";

const bulk = () => import("./native-parity/agent-catalog-bulk");

describeParity(
  "the native host lets agents change many records of the Catalog at once as the TypeScript API does",
  async () => (await import("./native-parity/agent-catalog-subject")).agentCatalog,
  {
    "every caller": async () => (await bulk()).everybody,
    "calls that do not fit": async () => (await bulk()).misfits,
    previews: async () => (await bulk()).previews,
    confirmations: async () => (await bulk()).confirming,
    "lists of many pages": async () => (await bulk()).pages,
    "databases that fail": async () => (await bulk()).failures,
    "everything stored": async () => (await bulk()).stored,
    "many at once": async () => (await bulk()).crowds,
    operators: async () => (await bulk()).operating,
    logs: async () => (await bulk()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

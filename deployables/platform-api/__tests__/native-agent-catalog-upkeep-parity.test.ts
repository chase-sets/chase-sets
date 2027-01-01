import { describeParity } from "./native-parity/spec";

const upkeep = () => import("./native-parity/agent-catalog-upkeep");

describeParity(
  "the native host lets agents keep sizes, contents and the work on sets as the TypeScript API does",
  async () => (await import("./native-parity/agent-catalog-subject")).agentCatalog,
  {
    "every caller": async () => (await upkeep()).everybody,
    "calls that do not fit": async () => (await upkeep()).misfits,
    sizes: async () => (await upkeep()).profiles,
    contents: async () => (await upkeep()).contents,
    "providers and their sets": async () => (await upkeep()).providers,
    "work on many": async () => (await upkeep()).works,
    "databases that fail": async () => (await upkeep()).failures,
    "everything stored": async () => (await upkeep()).stored,
    "many at once": async () => (await upkeep()).crowds,
    operators: async () => (await upkeep()).operating,
    logs: async () => (await upkeep()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-catalog-changes");

describeParity(
  "the native host lets agents change Categories, Blueprints, Reference Records and items as the TypeScript API does",
  async () => (await import("./native-parity/agent-catalog-subject")).agentCatalog,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    categories: async () => (await changes()).categories,
    blueprints: async () => (await changes()).blueprints,
    "Reference Records": async () => (await changes()).records,
    items: async () => (await changes()).items,
    "items that are published": async () => (await changes()).publishing,
    "what rests on a category": async () => (await changes()).decided,
    "databases that fail": async () => (await changes()).failures,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await changes()).crowds,
    operators: async () => (await changes()).operating,
    logs: async () => (await changes()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

import { describeParity } from "./native-parity/spec";

const references = () => import("./native-parity/agent-catalog-references");

describeParity(
  "the native host lets agents take references from an item as the TypeScript API does",
  async () => (await import("./native-parity/agent-catalog-references-subject")).agentCatalogReferences,
  {
    "every caller": async () => (await references()).everybody,
    "references that do not fit": async () => (await references()).misfits,
    "references that leave an item": async () => (await references()).taken,
    "references that stay where they are": async () => (await references()).kept,
    "histories that nobody can read": async () => (await references()).unread,
    "references taken twice at once": async () => (await references()).overtaken,
    "databases that fail": async () => (await references()).failures,
    "everything stored": async () => (await references()).stored,
    "many at once": async () => (await references()).crowds,
    operators: async () => (await references()).operating,
    logs: async () => (await references()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

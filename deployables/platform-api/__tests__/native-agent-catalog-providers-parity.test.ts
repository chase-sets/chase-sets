import { describeParity } from "./native-parity/spec";

const agents = () => import("./native-parity/agent-catalog-providers");

describeParity(
  "the native host lets agents start batches, refreshes and sets as the TypeScript API does",
  async () => (await agents()).agentCatalogProviders,
  {
    "every caller": async () => (await agents()).everybody,
    "calls that do not fit": async () => (await agents()).misfits,
    batches: async () => (await agents()).batched,
    providers: async () => (await agents()).providersRead,
    "sets of proposals": async () => (await agents()).sets,
    "without a key of Scrydex": async () => (await agents()).unset,
    "databases that fail": async () => (await agents()).failures,
    "many at once": async () => (await agents()).crowds,
    operators: async () => (await agents()).operating,
    logs: async () => (await agents()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

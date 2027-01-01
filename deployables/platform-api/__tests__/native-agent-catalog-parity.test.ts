import { describeParity } from "./native-parity/spec";

const catalog = () => import("./native-parity/agent-catalog");

describeParity(
  "the native host lets agents of operators read the Catalog as the TypeScript API does",
  async () => (await import("./native-parity/agent-catalog-subject")).agentCatalog,
  {
    "every caller": async () => (await catalog()).everybody,
    settings: async () => (await catalog()).settings,
    operators: async () => (await catalog()).operating,
    logs: async () => (await catalog()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

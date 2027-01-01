import { describeParity } from "./native-parity/spec";

const scopes = () => import("./native-parity/agent-catalog-scopes");

describeParity(
  "the native host creates proposed sets as the TypeScript API does",
  async () => (await import("./native-parity/agent-catalog-scopes-subject")).agentCatalogScopes,
  {
    "every caller": async () => (await scopes()).everybody,
    "proposals that do not fit": async () => (await scopes()).misfits,
    "sets that are known": async () => (await scopes()).known,
    "what TCGdex answers": async () => (await scopes()).answered,
    "sets that are refused": async () => (await scopes()).refused,
    "what providers call them": async () => (await scopes()).called,
    "a provider that is slow": async () => (await scopes()).late,
    "a lease that somebody has": async () => (await scopes()).busy,
    "proposals decided about meanwhile": async () => (await scopes()).overtaken,
    "databases that fail": async () => (await scopes()).failures,
    "a provider that is not asked": async () => (await scopes()).stopped,
    "what is left to the TypeScript API": async () => (await scopes()).leftAlone,
    "everything stored": async () => (await scopes()).stored,
    "many at once": async () => (await scopes()).crowds,
    operators: async () => (await scopes()).operating,
    logs: async () => (await scopes()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

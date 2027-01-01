import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-marketplace");

describeParity(
  "the native host tells agents of Marketplace what the TypeScript API does",
  async () => (await import("./native-parity/agent-marketplace-subject")).agentMarketplace,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "a seller's listings": async () => (await tools()).listed,
    "how a seller stands": async () => (await tools()).insights,
    "offers of either side": async () => (await tools()).offered,
    "what each says of the other": async () => (await tools()).reviewed,
    "what is not listed": async () => (await tools()).notListed,
    operators: async () => (await tools()).operating,
    settings: async () => (await tools()).settings,
    "tables that fail": async () => (await tools()).failures,
    "pages past every list": async () => (await tools()).beyond,
    logs: async () => (await tools()).logs,
  },
);

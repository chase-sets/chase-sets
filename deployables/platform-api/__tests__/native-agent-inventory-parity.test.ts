import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-inventory");

describeParity(
  "the native host tells agents of a seller's stock as the TypeScript API does",
  async () => (await import("./native-parity/agent-inventory-subject")).agentInventory,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "lists of stock": async () => (await tools()).listed,
    "one item": async () => (await tools()).single,
    files: async () => (await tools()).files,
    "what to count in": async () => (await tools()).countedIn,
    "what a delivery cost": async () => (await tools()).costs,
    "results of changes": async () => (await tools()).results,
    settings: async () => (await tools()).settings,
    "stock that cannot be read": async () => (await tools()).failures,
    "what came back": async () => (await tools()).operating,
    logs: async () => (await tools()).logs,
  },
);

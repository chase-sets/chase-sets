import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-ordering");

describeParity(
  "the native host tells agents of orders and of postage as the TypeScript API does",
  async () => (await import("./native-parity/agent-ordering-subject")).agentOrdering,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "lists of orders": async () => (await tools()).listed,
    "one order": async () => (await tools()).single,
    settings: async () => (await tools()).settings,
    "orders that cannot be read": async () => (await tools()).failures,
    "postage policies": async () => (await tools()).operating,
    logs: async () => (await tools()).logs,
  },
);

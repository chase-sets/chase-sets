import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-fulfillment");

describeParity(
  "the native host tells agents of parcels and of returns as the TypeScript API does",
  async () => (await import("./native-parity/agent-fulfillment-subject")).agentFulfillment,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "lists of shipments": async () => (await tools()).listed,
    "one shipment": async () => (await tools()).single,
    "how a seller ships": async () => (await tools()).preferences,
    settings: async () => (await tools()).settings,
    "shipments that cannot be read": async () => (await tools()).failures,
    "returns that arrive": async () => (await tools()).operating,
    logs: async () => (await tools()).logs,
  },
);

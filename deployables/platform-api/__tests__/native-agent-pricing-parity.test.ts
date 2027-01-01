import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-pricing");

describeParity(
  "the native host tells agents what to ask for a card as the TypeScript API does",
  async () => (await import("./native-parity/agent-pricing-subject")).agentPricing,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "what a seller is recommended": async () => (await tools()).recommended,
    "what that was made of": async () => (await tools()).explained,
    settings: async () => (await tools()).settings,
    "a feed that fails": async () => (await tools()).failures,
    logs: async () => (await tools()).logs,
  },
);

import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-channels");

describeParity(
  "the native host tells agents what sales earned as the TypeScript API does",
  async () => (await import("./native-parity/agent-channels-subject")).agentChannels,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    periods: async () => (await tools()).periods,
    settings: async () => (await tools()).settings,
    "earnings that cannot be read": async () => (await tools()).failures,
    logs: async () => (await tools()).logs,
  },
);

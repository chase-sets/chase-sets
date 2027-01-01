import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-support");

describeParity(
  "the native host tells agents of support requests as the TypeScript API does",
  async () => (await import("./native-parity/agent-support-subject")).agentSupport,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "lists of requests": async () => (await tools()).listed,
    "one request": async () => (await tools()).single,
    settings: async () => (await tools()).settings,
    "requests that cannot be read": async () => (await tools()).failures,
    logs: async () => (await tools()).logs,
  },
);

import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-tools");

describeParity(
  "the native host tells agents of the tools and resources the TypeScript API does",
  async () => (await import("./native-parity/agent-tools-subject")).agentTools,
  {
    "every caller": async () => (await tools()).everybody,
    "who operates the platform": async () => (await tools()).operators,
    "versions of the protocol": async () => (await tools()).versions,
    "how a session begins": async () => (await tools()).beginnings,
    "odd requests": async () => (await tools()).oddities,
    "pages of other sites": async () => (await tools()).pages,
    "what is left to the TypeScript API": async () => (await tools()).relayed,
    "many at once": async () => (await tools()).many,
    logs: async () => (await tools()).logs,
  },
);

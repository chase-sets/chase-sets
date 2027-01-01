import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-economics");

describeParity(
  "the native host tells agents of operators what offers bring as the TypeScript API does",
  async () => (await import("./native-parity/agent-economics-subject")).agentEconomics,
  {
    "every caller": async () => (await tools()).everybody,
    "who operates the platform": async () => (await tools()).operating,
    logs: async () => (await tools()).logs,
  },
);

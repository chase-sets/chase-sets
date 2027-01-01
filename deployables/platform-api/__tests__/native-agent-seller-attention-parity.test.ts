import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-seller-attention");

describeParity(
  "the native host tells agents what waits for a seller as the TypeScript API does",
  async () => (await import("./native-parity/agent-seller-attention-subject")).agentSellerAttention,
  {
    "every caller": async () => (await tools()).everybody,
    "arguments that do not fit": async () => (await tools()).misfits,
    "more than one call tells": async () => (await tools()).many,
    "sources that cannot be read": async () => (await tools()).unread,
    "what only the TypeScript API can count": async () => (await tools()).relayed,
    settings: async () => (await tools()).settings,
    logs: async () => (await tools()).logs,
  },
  { TZ: "UTC" },
);

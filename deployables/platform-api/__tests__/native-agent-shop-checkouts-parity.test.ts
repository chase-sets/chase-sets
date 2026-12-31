import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-shop-checkouts");

describeParity(
  "the native host lets agents that shop check out by tools as the TypeScript API does",
  async () => (await import("./native-parity/agent-checkout-changes-subject")).agentCheckoutChanges,
  {
    "every caller": async () => (await tools()).everybody,
    questions: async () => (await tools()).questions,
    "ends made again": async () => (await tools()).repeats,
    signatures: async () => (await tools()).signatures,
    "before anybody may check out": async () => (await tools()).closed,
    "what fails": async () => (await tools()).failures,
    "everything stored": async () => (await tools()).kept,
    // From here on only one side is asked.
    "many at once, and a host that dies": async () => (await tools()).crowds,
    logs: async () => (await tools()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

import { describeParity } from "./native-parity/spec";

const orders = () => import("./native-parity/agent-orders");

describeParity(
  "the native host tells agents of an account's orders what the TypeScript API does",
  async () => (await import("./native-parity/agent-commerce-subject")).agentOrders,
  {
    "every caller": async () => (await orders()).everybody,
    "every kind of order": async () => (await orders()).kinds,
    "whom an agent's platform is": async () => (await orders()).platforms,
    "orders that are not there": async () => (await orders()).missing,
    "addresses told": async () => (await orders()).addresses,
    "orders nobody can read": async () => (await orders()).unread,
    "what is left to the TypeScript API": async () => (await orders()).relayed,
    logs: async () => (await orders()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

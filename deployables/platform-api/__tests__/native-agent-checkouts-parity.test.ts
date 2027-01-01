import { describeParity } from "./native-parity/spec";

const checkouts = () => import("./native-parity/agent-checkouts");

describeParity(
  "the native host tells agents of a buyer's checkouts what the TypeScript API does",
  async () => (await import("./native-parity/agent-commerce-subject")).agentCheckouts,
  {
    "every caller": async () => (await checkouts()).everybody,
    "checkouts nothing has come of": async () => (await checkouts()).open,
    "checkouts that ended": async () => (await checkouts()).ended,
    "checkouts with orders": async () => (await checkouts()).sold,
    "checkouts that are not there": async () => (await checkouts()).missing,
    "addresses told": async () => (await checkouts()).addresses,
    "before anybody may check out": async () => (await checkouts()).closed,
    "checkouts nobody can read": async () => (await checkouts()).unread,
    "what is left to the TypeScript API": async () => (await checkouts()).relayed,
    logs: async () => (await checkouts()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

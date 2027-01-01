import { describeParity } from "./native-parity/spec";

const sessions = () => import("./native-parity/agent-checkout-sessions");

describeParity(
  "the native host lets agents choose where a checkout is sent and give it up as the TypeScript API does",
  async () => (await import("./native-parity/agent-checkout-sessions-subject")).agentCheckoutSessions,
  {
    "every caller": async () => (await sessions()).everybody,
    "calls that do not fit": async () => (await sessions()).misfits,
    "what the carrier says": async () => (await sessions()).doubted,
    "how far a checkout is": async () => (await sessions()).states,
    "checkouts that are given up": async () => (await sessions()).ended,
    "somebody who was first": async () => (await sessions()).overtaken,
    settings: async () => (await sessions()).settings,
    "databases that fail": async () => (await sessions()).failures,
    "everything stored": async () => (await sessions()).kept,
    // Some of what it asks is asked of one side alone.
    "nobody may check out yet": async () => (await sessions()).closed,
    logs: async () => (await sessions()).logs,
    "many at once, and a host that dies": async () => (await sessions()).crowds,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

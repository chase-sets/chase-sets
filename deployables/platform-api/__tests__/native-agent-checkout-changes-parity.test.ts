import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-checkout-changes");

describeParity(
  "the native host lets agents begin, change and end a checkout as the TypeScript API does",
  async () => (await import("./native-parity/agent-checkout-changes-subject")).agentCheckoutChanges,
  {
    "every caller": async () => (await changes()).everybody,
    signatures: async () => (await changes()).signatures,
    "keys used again": async () => (await changes()).repeats,
    "what a checkout is of": async () => (await changes()).bodies,
    "checkouts that begin": async () => (await changes()).begun,
    "how far a checkout is": async () => (await changes()).states,
    "requests nobody signed": async () => (await changes()).unsignedOnes,
    "what is left to the TypeScript API": async () => (await changes()).relayed,
    "before anybody may check out": async () => (await changes()).closed,
    "databases that fail": async () => (await changes()).failures,
    "everything stored": async () => (await changes()).kept,
    // From here on only one side is asked.
    "a limit for each grant": async () => (await changes()).limited,
    "many at once, and a host that dies": async () => (await changes()).crowds,
    logs: async () => (await changes()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

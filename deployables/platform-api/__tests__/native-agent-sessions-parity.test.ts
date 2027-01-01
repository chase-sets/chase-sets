import { describeParity } from "./native-parity/spec";

const sessions = () => import("./native-parity/agent-sessions");

describeParity(
  "the native host lets agents read, end and move sign-ins as the TypeScript API does",
  async () => (await import("./native-parity/agent-sessions-subject")).agentSessions,
  {
    "every caller": async () => (await sessions()).everybody,
    "calls that do not fit": async () => (await sessions()).misfits,
    "everybody's sign-ins": async () => (await sessions()).listed,
    "one sign-in": async () => (await sessions()).one,
    "a sign-in that ends": async () => (await sessions()).ended,
    "a sign-in that moves": async () => (await sessions()).moved,
    "a sign-in others rely on": async () => (await sessions()).relying,
    "a sign-in that is held": async () => (await sessions()).stalled,
    "databases that fail": async () => (await sessions()).failures,
    "everything stored": async () => (await sessions()).stored,
    "many at once, and a host that dies": async () => (await sessions()).crowds,
    "routes that are left": async () => (await sessions()).left,
    operators: async () => (await sessions()).operating,
    logs: async () => (await sessions()).logs,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

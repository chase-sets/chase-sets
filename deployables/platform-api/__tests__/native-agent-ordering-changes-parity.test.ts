import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-ordering-changes");

describeParity(
  "the native host lets agents change postage policies as the TypeScript API does",
  async () => (await import("./native-parity/agent-ordering-subject")).agentOrdering,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    policies: async () => (await changes()).made,
    "policies in force": async () => (await changes()).putInForce,
    "databases that fail": async () => (await changes()).failures,
    "somebody who was first": async () => (await changes()).heldUp,
    "everything stored": async () => (await changes()).stored,
    "many at once, and a host that dies": async () => (await changes()).crowds,
    settings: async () => (await changes()).settings,
    operators: async () => (await changes()).operating,
    logs: async () => (await changes()).logs,
  },
);

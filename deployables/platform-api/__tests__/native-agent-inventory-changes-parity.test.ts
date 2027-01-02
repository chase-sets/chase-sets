import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-inventory-changes");

describeParity(
  "the native host lets agents change a seller's stock as the TypeScript API does",
  async () => (await import("./native-parity/agent-inventory-subject")).agentInventory,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    "more and less of an item": async () => (await changes()).adjusted,
    "cards that are counted in": async () => (await changes()).countedIn,
    "files that are checked": async () => (await changes()).sentIn,
    "files that are put into stock": async () => (await changes()).committed,
    "cards that came back": async () => (await changes()).cameBack,
    "databases that fail": async () => (await changes()).failures,
    "somebody who was first": async () => (await changes()).heldUp,
    "a COMMIT without an answer": async () => (await changes()).unanswered,
    "everything stored": async () => (await changes()).stored,
    "many at once, and a host that dies": async () => (await changes()).crowds,
    settings: async () => (await changes()).settings,
    operators: async () => (await changes()).operating,
    logs: async () => (await changes()).logs,
  },
);

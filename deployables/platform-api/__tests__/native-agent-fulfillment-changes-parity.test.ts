import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-fulfillment-changes");

describeParity(
  "the native host lets agents change how a seller ships and what a facility takes in as the TypeScript API does",
  async () => (await import("./native-parity/agent-fulfillment-subject")).agentFulfillment,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    "how a seller ships": async () => (await changes()).shipping,
    "returns that were corrected": async () => (await changes()).corrected,
    "parcels that found their return": async () => (await changes()).matched,
    "returns that arrive": async () => (await changes()).takenIn,
    "parcels nobody can name": async () => (await changes()).recorded,
    "somebody who was first": async () => (await changes()).heldUp,
    "databases that fail": async () => (await changes()).failures,
    "everything stored": async () => (await changes()).stored,
    settings: async () => (await changes()).settings,
    operators: async () => (await changes()).operating,
    logs: async () => (await changes()).logs,
  },
);

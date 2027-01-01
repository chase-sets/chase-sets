import { describeParity } from "./native-parity/spec";

const changes = () => import("./native-parity/agent-shipment-changes");

describeParity(
  "the native host lets agents take the steps of a shipment as the TypeScript API does",
  async () => (await import("./native-parity/agent-fulfillment-subject")).agentShipments,
  {
    "every caller": async () => (await changes()).everybody,
    "calls that do not fit": async () => (await changes()).misfits,
    "every status": async () => (await changes()).everyStatus,
    "one step after another": async () => (await changes()).steps,
    labels: async () => (await changes()).labels,
    "payments that are disputed": async () => (await changes()).disputes,
    "somebody who was first": async () => (await changes()).heldUp,
    "databases that fail": async () => (await changes()).failures,
    "hosts that die": async () => (await changes()).deaths,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await changes()).crowds,
    settings: async () => (await changes()).settings,
    logs: async () => (await changes()).logs,
  },
);

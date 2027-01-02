import { describeParity } from "./native-parity/spec";

const carts = () => import("./native-parity/agent-carts");
const changes = () => import("./native-parity/checkout-cart-changes");

describeParity(
  "the native host lets agents read and change a cart as the TypeScript API does",
  async () => (await import("./native-parity/agent-carts-subject")).agentCarts,
  {
    "every caller": async () => (await carts()).everybody,
    "calls that do not fit": async () => (await carts()).misfits,
    "lines that are added": async () => (await carts()).added,
    "lines that are changed": async () => (await carts()).changed,
    "a client of the protocol's own library": async () => (await import("./native-parity/agent-client")).journey,
    settings: async () => (await carts()).settings,
    "databases that fail": async () => (await carts()).failures,
    "everything stored": async () => (await changes()).kept,
    // Some of what it asks is asked of one side alone.
    "a limit for each grant": async () => (await carts()).limited,
    logs: async () => (await carts()).logs,
    "many at once, and a host that dies": async () => (await carts()).crowds,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

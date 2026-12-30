import { describeParity } from "./native-parity/spec";

const routes = () => import("./native-parity/platform-control-routes");
const status = () => import("./native-parity/platform-control-status");

describeParity(
  "the native host answers what operators ask of the projections",
  async () => (await import("./native-parity/platform-control-subject")).platformControl,
  {
    // First, while no host has read the databases.
    "what a host knows before it reads": async () => (await status()).unread,
    "how far the projections are": async () => (await status()).refreshes,
    "how far a projection is with a source": async () => (await status()).checkpoints,
    "what the projections are stuck at": async () => (await status()).stuckStreams,
    "what the workers said": async () => (await status()).snapshots,
    "every caller of the state": async () => (await status()).statusCallers,
    "every caller on every route": async () => (await routes()).callers,
    operations: async () => (await routes()).reads,
    "work that is asked for": async () => (await routes()).asking,
    "work that is called off": async () => (await routes()).cancelling,
    "the state of the wakes": async () => (await routes()).wakes,
    "many at once": async () => (await routes()).races,
    "a host that dies": async () => (await routes()).failures,
  },
);

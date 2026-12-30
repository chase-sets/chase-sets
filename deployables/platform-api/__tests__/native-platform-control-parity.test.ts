import { describeParity } from "./native-parity/spec";

const routes = () => import("./native-parity/platform-control-routes");

describeParity(
  "the native host answers what operators ask of the projections",
  async () => (await import("./native-parity/platform-control-subject")).platformControl,
  {
    "every caller on every route": async () => (await routes()).callers,
    operations: async () => (await routes()).reads,
    "work that is asked for": async () => (await routes()).asking,
    "work that is called off": async () => (await routes()).cancelling,
    "the state of the wakes": async () => (await routes()).wakes,
    "many at once": async () => (await routes()).races,
    "a host that dies": async () => (await routes()).failures,
  },
);

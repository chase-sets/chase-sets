import { describeParity } from "./native-parity/spec";

const session = () => import("./native-parity/operator-session");

describeParity(
  "the native host keeps the grant of the operators' extension as the TypeScript API does",
  async () => (await import("./native-parity/operator-session-subject")).operatorSession,
  {
    "every caller": async () => (await session()).everybody,
    "who may make a grant": async () => (await session()).makers,
    "where a change comes from, and how long ago its caller signed in": async () => (await session()).pages,
    "a grant from its beginning to its end": async () => (await session()).lives,
    "what is no grant": async () => (await session()).strangers,
    "a change with a body": async () => (await session()).bodies,
    "many at once": async () => (await session()).crowds,
    "a turn that does not come": async () => (await session()).waits,
    "a write that fails": async () => (await session()).failures,
    "how often one may ask": async () => (await session()).limits,
    "what is left to the TypeScript API": async () => (await session()).relayed,
    logs: async () => (await session()).logs,
  },
);

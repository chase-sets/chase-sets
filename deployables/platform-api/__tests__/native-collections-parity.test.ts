import { describeParity } from "./native-parity/spec";

describeParity(
  "the native host answers for Collections",
  async () => (await import("./native-parity/collections-subject")).collections,
  {
    "every caller on every route": async () => (await import("./native-parity/collections-reads")).callers,
    reads: async () => (await import("./native-parity/collections-reads")).reads,
    "long lists": async () => (await import("./native-parity/collections-long-lists")).longLists,
    "long histories": async () => (await import("./native-parity/collections-long-lists")).longHistories,
    additions: async () => (await import("./native-parity/collections-additions")).additions,
    "what a guest keeps": async () => (await import("./native-parity/collections-guests")).guestLists,
    "reads after a write": async () => (await import("./native-parity/collections-guests")).readAfterWrite,
    recovery: async () => (await import("./native-parity/collections-recovery")).recovery,
    "a crash and a caller who leaves": async () => (await import("./native-parity/collections-failures")).failures,
    "readers who leave": async () => (await import("./native-parity/collections-failures")).readersWhoLeave,
    "callers without a connection": async () =>
      (await import("./native-parity/collections-failures")).callersWithoutAConnection,
    "relayed requests": async () => (await import("./native-parity/collections-failures")).relayed,
    "everything stored": async () => (await import("./native-parity/collections-failures")).stored,
    "many at once": async () => (await import("./native-parity/collections-failures")).races,
  },
);

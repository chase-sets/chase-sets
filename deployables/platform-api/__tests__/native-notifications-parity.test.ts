import { describeParity } from "./native-parity/spec";

const routes = () => import("./native-parity/notifications-routes");

describeParity(
  "the native host answers for Notifications",
  async () => (await import("./native-parity/notifications-subject")).notifications,
  {
    reads: async () => (await routes()).reads,
    "what is marked as read": async () => (await routes()).marking,
    "every caller on every route": async () => (await routes()).callers,
    "who acts as a member": async () => (await import("./native-parity/membership")).membership,
    preferences: async () => (await routes()).preferences,
    "reads after a write": async () => (await routes()).readAfterWrite,
    "relayed requests": async () => (await routes()).relayed,
    "everything stored": async () => (await routes()).stored,
    "many at once": async () => (await routes()).races,
  },
);

import { afterAll, beforeAll, vi } from "vitest";
import { describeParity } from "./native-parity/spec";

const streams = () => import("./native-parity/realtime-streams");
const missed = () => import("./native-parity/realtime-missed");
const hosts = () => import("./native-parity/realtime-hosts");

// Both hosts are behind a proxy that names who asks.
beforeAll(() => void vi.stubEnv("CHASE_SETS_TRUST_FORWARDED_HEADERS", "true"));
afterAll(() => void vi.unstubAllEnvs());

describeParity(
  "the native host tells pages what has changed",
  async () => (await import("./native-parity/realtime-subject")).realtime,
  {
    "every caller and every kind of topic": async () => (await streams()).callers,
    "topics that are refused": async () => (await streams()).refused,
    "what changes while a page listens": async () => (await streams()).live,
    "two contexts that tell one topic": async () => (await streams()).twoStores,
    "a page nothing happens on": async () => (await streams()).quiet,
    "a page that comes back": async () => (await missed()).cameBack,
    "a page that missed much": async () => (await missed()).missedMuch,
    "patches nobody can read": async () => (await missed()).unread,
    "a page that missed what is gone": async () => (await missed()).missedForGood,
    "a context that does not answer": async () => (await hosts()).unanswered,
    "how many streams there are": async () => (await hosts()).counted,
    "what is told of them": async () => (await hosts()).toldOf,
    "a release": async () => (await hosts()).released,
    "who may no longer listen": async () => (await hosts()).signedOut,
    "streams that stay with the TypeScript API": async () => (await hosts()).relayed,
    "what is counted": async () => (await hosts()).signals,
  },
);

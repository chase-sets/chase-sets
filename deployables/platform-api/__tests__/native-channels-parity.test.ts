import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/channels-reads");
const earnings = () => import("./native-parity/channels-earnings");
const changes = () => import("./native-parity/channels-changes");

describeParity(
  "the native host answers for Channels",
  async () => (await import("./native-parity/channels-subject")).channels,
  {
    "a seller's connections": async () => (await reads()).lists,
    "one connection": async () => (await reads()).single,
    "what needs the seller": async () => (await reads()).asking,
    "what a comparison found": async () => (await reads()).compared,
    "what was sent and what is held": async () => (await reads()).sent,
    "how listings are published": async () => (await reads()).published,
    "orders of the channel": async () => (await reads()).sold,
    "what sales earned": async () => (await earnings()).earned,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "what else asks for the seller": async () => (await changes()).asked,
    "quantities that may not go up": async () => (await changes()).raises,
    "how a scan stands": async () => (await changes()).scans,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/public-presence-reads");
const rows = () => import("./native-parity/public-presence-stored");
const changes = () => import("./native-parity/public-presence-changes");

describeParity(
  "the native host answers for Public Presence",
  async () => (await import("./native-parity/public-presence-subject")).publicPresence,
  {
    "who signed up": async () => (await reads()).signups,
    "how many signed up": async () => (await reads()).counted,
    "where a signup stands": async () => (await reads()).standings,
    "what the campaign brings": async () => (await reads()).campaign,
    "the messages above the shop": async () => (await reads()).messages,
    "what the TypeScript API fails at": async () => (await reads()).refused,
    "every caller on every route": async () => (await reads()).callers,
    "how often one address may ask": async () => (await reads()).limited,
    "the waves in force": async () => (await rows()).waves,
    "rows nobody can read": async () => (await rows()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "what others change": async () => (await changes()).written,
    "relayed requests": async () => (await changes()).relayed,
    "a campaign that brought enough": async () => (await changes()).enough,
    "everything stored": async () => (await changes()).stored,
    "nothing at all": async () => (await changes()).empty,
  },
);

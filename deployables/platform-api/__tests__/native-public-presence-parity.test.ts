import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/public-presence-reads");
const rows = () => import("./native-parity/public-presence-stored");
const changes = () => import("./native-parity/public-presence-changes");
const writes = () => import("./native-parity/public-presence-writes");

describeParity(
  "the native host answers for Public Presence",
  async () => (await import("./native-parity/public-presence-subject")).publicPresence,
  {
    "who signed up": async () => (await reads()).signups,
    "the file of who signed up": async () => (await reads()).exported,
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
    "messages that are none": async () => (await writes()).refusals,
    "every caller on every change": async () => (await writes()).writers,
    "what the other host changed": async () => (await writes()).across,
    "messages somebody else holds": async () => (await writes()).heldUp,
    "hosts that die and callers who leave": async () => (await writes()).failures,
    "many changes at once": async () => (await writes()).races,
    "relayed requests": async () => (await changes()).relayed,
    "a campaign that brought enough": async () => (await changes()).enough,
    "everything stored": async () => (await changes()).stored,
    "nothing at all": async () => (await changes()).empty,
  },
);

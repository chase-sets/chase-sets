import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/public-presence-reads");
const rows = () => import("./native-parity/public-presence-stored");
const changes = () => import("./native-parity/public-presence-changes");
const writes = () => import("./native-parity/public-presence-writes");
const signups = () => import("./native-parity/public-presence-signups");
const policies = () => import("./native-parity/public-presence-policies");
const joining = () => import("./native-parity/public-presence-joining");
const links = () => import("./native-parity/public-presence-links");
const emails = () => import("./native-parity/public-presence-emails");
const visits = () => import("./native-parity/public-presence-visits");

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
    "what tells nothing new": async () => (await signups()).untold,
    "whoever has no key": async () => (await signups()).strangers,
    "every caller on what is told": async () => (await signups()).writers,
    "what sellers tell": async () => (await signups()).told,
    "how often one address may tell": async () => (await signups()).limited,
    "signups somebody else holds": async () => (await signups()).heldUp,
    "hosts that die while something is told": async () => (await signups()).failures,
    "what a visitor did": async () => (await visits()).visits,
    "emails an address stops": async () => (await emails()).emails,
    "links for creators": async () => (await links()).links,
    "links that are refused": async () => (await links()).refusals,
    "links somebody else holds up": async () => (await links()).failures,
    "whoever joins": async () => (await joining()).newcomers,
    "whoever was here before": async () => (await joining()).earlier,
    "whoever cannot join": async () => (await joining()).refusals,
    "how often one address may join": async () => (await joining()).limited,
    "joining beside others and hosts that die": async () => (await joining()).failures,
    "a wave before there are enough": async () => (await signups()).tooFew,
    "a campaign that brought enough": async () => (await changes()).enough,
    "waves that are let in": async () => (await signups()).admitted,
    "everything stored": async () => (await changes()).stored,
    "many who tell and let in at once": async () => (await signups()).races,
    "the policies of others": async () => (await policies()).policies,
    "policies nobody can read": async () => (await policies()).unreadable,
    "policies many ask for at once": async () => (await policies()).together,
    "many who join at once": async () => (await joining()).races,
    "many links at once": async () => (await links()).races,
    "nothing at all": async () => (await changes()).empty,
  },
);

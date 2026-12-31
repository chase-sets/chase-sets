import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/channels-reads");
const earnings = () => import("./native-parity/channels-earnings");
const changes = () => import("./native-parity/channels-changes");
const writes = () => import("./native-parity/channels-writes");
const limits = () => import("./native-parity/channels-write-limits");
const answers = () => import("./native-parity/channels-answers");
const pauses = () => import("./native-parity/channels-pauses");
const closures = () => import("./native-parity/channels-closures");
const ends = () => import("./native-parity/channels-ends");
const resolutions = () => import("./native-parity/channels-resolutions");
const uploads = () => import("./native-parity/channels-uploads");
const manual = () => import("./native-parity/channels-manual");
const endings = () => import("./native-parity/channels-endings");
const paused = () => import("./native-parity/channels-held");
const panel = () => import("./native-parity/channels-panel");
const downloads = () => import("./native-parity/channels-downloads");
const composes = () => import("./native-parity/channels-composes");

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
    "how a connection publishes is changed": async () => (await writes()).configured,
    "mappings are decided": async () => (await writes()).mapped,
    "a configuration nobody can read": async () => (await writes()).damaged,
    "automatic sales on and off": async () => (await writes()).absorbed,
    "orders the seller looked at": async () => (await writes()).looked,
    "what a stamp costs": async () => (await writes()).stamped,
    "changes nobody can make": async () => (await limits()).refusals,
    "every caller on every change": async () => (await limits()).writers,
    "changes that wait": async () => (await limits()).heldUp,
    "a host that dies while it writes": async () => (await limits()).failures,
    "a store somebody changed": async () => (await answers()).found,
    "differences one by one": async () => (await answers()).oneByOne,
    "answers nobody can read": async () => (await answers()).unread,
    "many differences": async () => (await answers()).together,
    "what was changed on eBay": async () => (await answers()).looks,
    "answers nobody can give": async () => (await answers()).refusals,
    "every caller on every answer": async () => (await answers()).writers,
    "answers that wait": async () => (await answers()).heldUp,
    "a host that dies while it answers": async () => (await answers()).failures,
    "a connection that is paused": async () => (await pauses()).pauses,
    "pauses nobody can make": async () => (await pauses()).refusals,
    "pauses that wait, and a host that dies": async () => (await pauses()).failures,
    "files of orders": async () => (await uploads()).uploads,
    "files nobody can read": async () => (await uploads()).refusals,
    "every caller with a file": async () => (await uploads()).uploaders,
    "files that wait, and a host that dies": async () => (await uploads()).failures,
    "files of a sync by hand": async () => (await manual()).files,
    "files of a sync nobody can take": async () => (await manual()).refusals,
    "what a seller says of an upload": async () => (await manual()).attempts,
    "every caller of a sync by hand": async () => (await manual()).writers,
    "a sync that waits, and a host that dies": async () => (await manual()).failures,
    "a sync that ends without an import": async () => (await endings()).endings,
    "what a seller shows of an import": async () => (await endings()).proofs,
    "ends of a sync nobody can say": async () => (await endings()).refusals,
    "a sync whose changes others took": async () => (await endings()).changed,
    "ends of a sync that wait, and a host that dies": async () => (await endings()).failures,
    "listings an ended sync held paused": async () => (await paused()).offered,
    "listings that Marketplace cannot put back": async () => (await paused()).failures,
    "how a sync by hand stands": async () => (await panel()).panels,
    "pairings of the seller's extension": async () => (await panel()).pairs,
    "listings the seller puts back": async () => (await panel()).offered,
    "a pairing nobody can end": async () => (await panel()).failures,
    "the file of a sync": async () => (await downloads()).files,
    "listings a sync pauses": async () => (await downloads()).pauses,
    "files of a sync nobody gets": async () => (await downloads()).refusals,
    "a file that waits, and a host that dies": async () => (await downloads()).failures,
    "a sync that is composed": async () => (await composes()).runs,
    "a sync from one host to the other": async () => (await composes()).ways,
    "a sync nobody can compose": async () => (await composes()).refusals,
    "a sync that waits to be composed, and a host that dies": async () => (await composes()).failures,
    "a connection that sells again": async () => (await closures()).resumes,
    "a connection that is made": async () => (await closures()).connects,
    "what Marketplace was granted": async () => (await closures()).grants,
    "the channels there are": async () => (await ends()).channels,
    "a connection that begins to sell": async () => (await ends()).activates,
    "a connection that ends": async () => (await ends()).ends,
    "ends that wait, and a host that dies": async () => (await ends()).failures,
    "what a seller answers of a connection": async () => (await resolutions()).resolutions,
    "answers of a connection nobody can give": async () => (await resolutions()).refusals,
    "answers of a connection that wait, and a host that dies": async () => (await resolutions()).failures,
    "everything stored": async () => (await changes()).stored,
    "many changes at once": async () => (await limits()).races,
    "many answers at once": async () => (await answers()).races,
    "many files at once": async () => (await uploads()).races,
    "a sync many ask for at once": async () => (await manual()).races,
    "many ends of a sync at once": async () => (await endings()).races,
    "many syncs composed at once": async () => (await composes()).races,
    "many who ask for a file at once": async () => (await downloads()).races,
    "many looks at a pairing at once": async () => (await panel()).races,
    "many pauses at once": async () => (await pauses()).races,
    "many ends of a connection at once": async () => (await ends()).races,
    "a host that dies while Marketplace is asked": async () => (await closures()).failures,
  },
);

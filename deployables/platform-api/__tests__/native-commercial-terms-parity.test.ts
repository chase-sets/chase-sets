import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/commercial-terms-reads");
const changes = () => import("./native-parity/commercial-terms-changes");
const writes = () => import("./native-parity/commercial-terms-writes");

describeParity(
  "the native host answers for Commercial Terms",
  async () => (await import("./native-parity/commercial-terms-subject")).commercialTerms,
  {
    "schedules and agreements": async () => (await reads()).terms,
    "the home of it all": async () => (await reads()).home,
    "the fees that are one policy": async () => (await reads()).fees,
    "every caller on every route": async () => (await reads()).callers,
    "a policy that is another by now": async () => (await changes()).policies,
    "rows nobody can read": async () => (await changes()).unread,
    "more than can be told": async () => (await changes()).many,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "what an operator changes": async () => (await changes()).written,
    "changes that are none": async () => (await writes()).refusals,
    "every caller on every change": async () => (await writes()).writers,
    "what the other host made": async () => (await writes()).across,
    "documents from before, and histories nobody writes": async () => (await writes()).histories,
    "what is too large or cannot be stored": async () => (await writes()).limits,
    "what a sale costs": async () => (await writes()).quotes,
    "a change that is read back": async () => (await writes()).readBack,
    "changes that somebody holds up": async () => (await writes()).heldUp,
    "hosts that die and callers who leave": async () => (await writes()).failures,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await writes()).races,
  },
);

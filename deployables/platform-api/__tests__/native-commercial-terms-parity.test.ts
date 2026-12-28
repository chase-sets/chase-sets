import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/commercial-terms-reads");
const changes = () => import("./native-parity/commercial-terms-changes");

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
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/customer-feedback-reads");
const changes = () => import("./native-parity/customer-feedback-changes");
const exports = () => import("./native-parity/customer-feedback-exports");
const writes = () => import("./native-parity/customer-feedback-writes");

describeParity(
  "the native host answers for Customer Feedback",
  async () => (await import("./native-parity/customer-feedback-subject")).customerFeedback,
  {
    "the figures of the dashboard": async () => (await reads()).figures,
    "the invitations of the dashboard": async () => (await reads()).invitations,
    "a dashboard nobody can ask for": async () => (await reads()).refused,
    "the cases someone has to look at": async () => (await reads()).attention,
    "every caller on every route": async () => (await reads()).callers,
    "files of invitations and cases": async () => (await exports()).exported,
    "files nobody can make": async () => (await exports()).unmade,
    "whose a file is": async () => (await exports()).fetched,
    "how long a file is kept": async () => (await exports()).policies,
    "what is in no file": async () => (await exports()).unwritten,
    "figures that are behind": async () => (await changes()).readiness,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "what an operator changes": async () => (await changes()).written,
    "changes of cases that are none": async () => (await writes()).refusals,
    "every caller on every change": async () => (await writes()).writers,
    "what the other host changed": async () => (await writes()).across,
    "histories nobody writes": async () => (await writes()).histories,
    "changes that somebody holds up": async () => (await writes()).heldUp,
    "hosts that die and callers who leave": async () => (await writes()).failures,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await writes()).races,
    "nothing at all": async () => (await changes()).empty,
  },
);

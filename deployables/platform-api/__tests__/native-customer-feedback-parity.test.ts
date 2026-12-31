import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/customer-feedback-reads");
const changes = () => import("./native-parity/customer-feedback-changes");
const exports = () => import("./native-parity/customer-feedback-exports");
const writes = () => import("./native-parity/customer-feedback-writes");
const privacy = () => import("./native-parity/customer-feedback-privacy");
const retention = () => import("./native-parity/customer-feedback-retention");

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
    "what one customer wrote": async () => (await privacy()).read,
    "answers whose history nobody writes": async () => (await privacy()).histories,
    "who did what to answers": async () => (await privacy()).auditing,
    "privacy requests that are refused": async () => (await privacy()).refusals,
    "every caller on every privacy route": async () => (await privacy()).callers,
    "holds and redactions": async () => (await privacy()).decided,
    "what is taken away after its time": async () => (await retention()).retained,
    "what staff left of an answer": async () => (await retention()).partly,
    "one run of the retention at a time": async () => (await retention()).alone,
    "redactions that are cut short": async () => (await retention()).failures,
    "a full step of the retention": async () => (await retention()).crowded,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await writes()).races,
    "nothing at all": async () => (await changes()).empty,
  },
);

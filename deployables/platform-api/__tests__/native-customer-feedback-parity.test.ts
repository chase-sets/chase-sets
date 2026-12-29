import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/customer-feedback-reads");
const changes = () => import("./native-parity/customer-feedback-changes");

describeParity(
  "the native host answers for Customer Feedback",
  async () => (await import("./native-parity/customer-feedback-subject")).customerFeedback,
  {
    "the figures of the dashboard": async () => (await reads()).figures,
    "the invitations of the dashboard": async () => (await reads()).invitations,
    "a dashboard nobody can ask for": async () => (await reads()).refused,
    "the cases someone has to look at": async () => (await reads()).attention,
    "every caller on every route": async () => (await reads()).callers,
    "figures that are behind": async () => (await changes()).readiness,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "what an operator changes": async () => (await changes()).written,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "nothing at all": async () => (await changes()).empty,
  },
);

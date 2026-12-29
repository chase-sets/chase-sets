import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/platform-operations-reads");
const changes = () => import("./native-parity/platform-operations-changes");
const policies = () => import("./native-parity/platform-operations-policies");
const cases = () => import("./native-parity/platform-operations-cases");

describeParity(
  "the native host answers for Platform Operations",
  async () => (await import("./native-parity/platform-operations-subject")).platformOperations,
  {
    "what was reported": async () => (await reads()).reported,
    "accounts that stand out": async () => (await reads()).alerts,
    "what people say of the site": async () => (await reads()).feedback,
    "whether to ask someone now": async () => (await reads()).prompts,
    "fees that change soon": async () => (await reads()).terms,
    "sales beside bookings": async () => (await reads()).reconciliation,
    "the policies as they are set": async () => (await policies()).told,
    "the support requests an operator works through": async () => (await cases()).queue,
    "support requests as their buyer and seller read them": async () => (await cases()).parties,
    "what the TypeScript API fails at": async () => (await reads()).refused,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "support requests nobody can read": async () => (await cases()).unreadCases,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "what others change": async () => (await changes()).written,
    "what is in force": async () => (await policies()).inForce,
    "policies that are set": async () => (await policies()).set,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "nothing at all": async () => (await changes()).empty,
  },
);

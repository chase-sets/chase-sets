import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/platform-operations-reads");
const changes = () => import("./native-parity/platform-operations-changes");
const policies = () => import("./native-parity/platform-operations-policies");
const setting = () => import("./native-parity/platform-operations-policy-changes");
const cases = () => import("./native-parity/platform-operations-cases");
const feedback = () => import("./native-parity/platform-operations-feedback");
const reports = () => import("./native-parity/platform-operations-reports");
const docs = () => import("./native-parity/platform-operations-doc-reviews");
const steps = () => import("./native-parity/platform-operations-support-steps");

describeParity(
  "the native host answers for Platform Operations",
  async () => (await import("./native-parity/platform-operations-subject")).platformOperations,
  {
    "what was reported": async () => (await reads()).reported,
    "accounts that stand out": async () => (await reads()).alerts,
    "what people say of the site": async () => (await reads()).feedback,
    "the file of what people say": async () => (await changes()).exported,
    "whether to ask someone now": async () => (await reads()).prompts,
    "fees that change soon": async () => (await reads()).terms,
    "help pages to look at again": async () => (await docs()).pending,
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
    "policies that cannot be set": async () => (await setting()).refusals,
    "every caller who sets a policy": async () => (await setting()).writers,
    "policies the other host set": async () => (await setting()).across,
    "policies by the wrong route": async () => (await setting()).histories,
    "policies that somebody holds up": async () => (await setting()).heldUp,
    "policies of hosts that die and callers who leave": async () => (await setting()).failures,
    "feedback that is none": async () => (await feedback()).refusals,
    "every caller on every change": async () => (await feedback()).writers,
    "what the other host changed": async () => (await feedback()).across,
    "many at a time": async () => (await feedback()).bulk,
    "histories nobody writes": async () => (await feedback()).histories,
    "changes that somebody holds up": async () => (await feedback()).heldUp,
    "hosts that die and callers who leave": async () => (await feedback()).failures,
    "actions that cannot be done": async () => (await reports()).refusals,
    "every caller on what is done about a report": async () => (await reports()).writers,
    "what the other host did about a report": async () => (await reports()).across,
    "who looks at a report": async () => (await reports()).taken,
    "actions that somebody holds up": async () => (await reports()).heldUp,
    "actions of hosts that die and callers who leave": async () => (await reports()).failures,
    "every caller on the help pages": async () => (await docs()).callers,
    "help pages that somebody looked at": async () => (await docs()).confirmed,
    "a help page that somebody holds up": async () => (await docs()).heldUp,
    "help pages of hosts that die and callers who leave": async () => (await docs()).failures,
    "steps of a buyer or a seller that cannot be done": async () => (await steps()).refusals,
    "every caller on the steps of a support request": async () => (await steps()).writers,
    "what a buyer or a seller did at the other host": async () => (await steps()).across,
    "steps of support that cannot be done": async () => (await steps()).staffRefusals,
    "what support did at the other host": async () => (await steps()).staffAcross,
    "support requests that are late": async () => (await steps()).overdue,
    "support requests with a history nobody writes": async () => (await steps()).histories,
    "steps that somebody holds up": async () => (await steps()).heldUp,
    "steps of hosts that die and callers who leave": async () => (await steps()).failures,
    "the receipts of the steps": async () => (await steps()).paired,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await feedback()).races,
    "many who act at once": async () => (await reports()).races,
    "many who look at one help page": async () => (await docs()).races,
    "many who set at once": async () => (await setting()).races,
    "many who take a step at once": async () => (await steps()).races,
    "nothing at all": async () => (await changes()).empty,
  },
);

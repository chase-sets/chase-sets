import { describeParity } from "./native-parity/spec";

const seller = () => import("./native-parity/connector-seller");
const access = () => import("./native-parity/connector-access");
const limits = () => import("./native-parity/connector-limits");
const claims = () => import("./native-parity/connector-claims");
const ingests = () => import("./native-parity/connector-ingests");
const skus = () => import("./native-parity/connector-skus");
const orders = () => import("./native-parity/connector-orders");
const sales = () => import("./native-parity/connector-sales");
const prices = () => import("./native-parity/connector-prices");
const reports = () => import("./native-parity/connector-reports");
const runs = () => import("./native-parity/connector-runs");
const policy = () => import("./native-parity/connector-policy");

describeParity(
  "the native host pairs a seller's extension as the TypeScript API does",
  async () => (await import("./native-parity/connector-subject")).connector,
  {
    "a pairing from one host to the other": async () => (await seller()).ways,
    "a pairing the seller looks at": async () => (await seller()).looks,
    "codes a seller asks for": async () => (await seller()).codes,
    "a browser that is sent back": async () => (await seller()).returns,
    "tokens for a code": async () => (await access()).exchanges,
    "tokens that are renewed": async () => (await access()).renewals,
    "work that waited for the seller": async () => (await access()).recovered,
    "access that is given up": async () => (await access()).revocations,
    "a pairing the seller ends": async () => (await seller()).unpaired,
    "a pace somebody has said": async () => (await policy()).policies,
    "how what was taken stands": async () => (await policy()).bases,
    "who is told no pace": async () => (await policy()).refusals,
    "a pace nobody can read": async () => (await policy()).unanswered,
    "an extension that is there": async () => (await claims()).beats,
    "how often it is to come": async () => (await claims()).choices,
    "whose turn it is": async () => (await claims()).turns,
    "who is not let in": async () => (await claims()).refusals,
    "claims nobody can answer": async () => (await claims()).unanswered,
    "claims for work": async () => (await claims()).relayed,
    "orders and exports that are brought": async () => (await ingests()).kept,
    "what is no order and no export": async () => (await ingests()).malformed,
    "who may not bring any": async () => (await ingests()).refusals,
    "what nobody can keep": async () => (await ingests()).unanswered,
    "one order many times": async () => (await ingests()).races,
    "answers to what was asked": async () => (await ingests()).relayed,
    "what the SKUs are": async () => (await skus()).answered,
    "how long it waits after that": async () => (await skus()).rested,
    "who may not say what a SKU is": async () => (await skus()).refusals,
    "what a SKU is, which nobody can keep": async () => (await skus()).unanswered,
    "what a SKU is, many times": async () => (await skus()).races,
    "the orders of a seller": async () => (await orders()).passes,
    "orders that wait to ship": async () => (await orders()).waiting,
    "orders that cannot be read": async () => (await orders()).failed,
    "orders that are sales": async () => (await sales()).sold,
    "orders that are packed": async () => (await sales()).packed,
    "who may not bring what was read": async () => (await sales()).refusals,
    "what was read, which nobody can keep": async () => (await sales()).unanswered,
    "what was read, many times": async () => (await sales()).races,
    "what cards sell for": async () => (await prices()).priced,
    "who may not say what cards sell for": async () => (await prices()).refusals,
    "what cards sell for, which nobody can keep": async () => (await prices()).unanswered,
    "what cards sell for, many times": async () => (await prices()).races,
    "what a card sold for long ago": async () => (await prices()).early,
    "what became of each listing": async () => (await reports()).listings,
    "work that is handed back": async () => (await reports()).returned,
    "what became of exports and orders": async () => (await reports()).others,
    "reports nobody takes": async () => (await reports()).refusals,
    "reports nobody can keep": async () => (await reports()).unanswered,
    "one report many times": async () => (await reports()).races,
    "reports that go on": async () => (await reports()).relayed,
    "what is uploaded, until it is on sale": async () => (await runs()).ended,
    "uploads that are not begun": async () => (await runs()).unbegun,
    "quantities that have to wait": async () => (await runs()).raised,
    "what an upload left waiting": async () => (await runs()).leftovers,
    "uploads that are not put on sale": async () => (await runs()).unmoved,
    "uploads that do not end": async () => (await runs()).unended,
    "uploads nobody can keep": async () => (await runs()).unanswered,
    "one upload many times": async () => (await runs()).races,
    "uploads that go on": async () => (await runs()).relayed,
    "every caller": async () => (await limits()).callers,
    "requests nobody understands": async () => (await limits()).refusals,
    "databases that do not answer": async () => (await limits()).unanswered,
    "a pairing somebody else holds": async () => (await limits()).heldUp,
    "a host that dies": async () => (await limits()).failures,
    "many at once": async () => (await limits()).races,
    "what is left to the TypeScript API": async () => (await limits()).relayed,
    "a look after a change": async () => (await limits()).readAfter,
    logs: async () => (await limits()).logs,
  },
);

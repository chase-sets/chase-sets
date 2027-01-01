import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/payments-reads");
const checkout = () => import("./native-parity/payments-checkout");
const changes = () => import("./native-parity/payments-changes");
const methods = () => import("./native-parity/payments-methods");
const availability = () => import("./native-parity/payments-availability");

describeParity(
  "the native host answers for Payments",
  async () => (await import("./native-parity/payments-subject")).payments,
  {
    "one payment": async () => (await reads()).details,
    "one payment, read by an agent": async () => (await reads()).byAgents,
    "what happened to a payment": async () => (await reads()).timelines,
    "how far a checkout's payment has come": async () => (await reads()).starts,
    "orders to pay": async () => (await reads()).orderInputs,
    "what a checkout costs": async () => (await checkout()).costs,
    "a checkout that is tried again": async () => (await checkout()).retries,
    "a balance that could pay a part": async () => (await checkout()).balances,
    "a balance that pays a part": async () => (await checkout()).spending,
    "saved methods and wallet fundings": async () => (await reads()).own,
    "one wallet funding": async () => (await reads()).oneByOne,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "the fee policy in force": async () => (await changes()).feePolicies,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "whether funds can be added": async () => (await availability()).told,
    "methods that cannot be chosen": async () => (await methods()).refusals,
    "the method an account pays with": async () => (await methods()).choices,
    "what came of a choice": async () => (await methods()).histories,
    "very many methods": async () => (await methods()).manyMethods,
    "a choice that waits for somebody else's": async () => (await methods()).heldUp,
    "a choice while something fails": async () => (await methods()).failures,
    "everything stored": async () => (await changes()).stored,
    "many choices at once": async () => (await methods()).races,
  },
);

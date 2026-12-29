import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/payments-reads");
const checkout = () => import("./native-parity/payments-checkout");
const changes = () => import("./native-parity/payments-changes");

describeParity(
  "the native host answers for Payments",
  async () => (await import("./native-parity/payments-subject")).payments,
  {
    "one payment": async () => (await reads()).details,
    "what happened to a payment": async () => (await reads()).timelines,
    "how far a checkout's payment has come": async () => (await reads()).starts,
    "orders to pay": async () => (await reads()).orderInputs,
    "what a checkout costs": async () => (await checkout()).costs,
    "a checkout that is tried again": async () => (await checkout()).retries,
    "a balance that could pay a part": async () => (await checkout()).balances,
    "saved methods and wallet fundings": async () => (await reads()).own,
    "every caller on every route": async () => (await reads()).callers,
    "rows nobody can read": async () => (await changes()).unread,
    "the fee policy in force": async () => (await changes()).feePolicies,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

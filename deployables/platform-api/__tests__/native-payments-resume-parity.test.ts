import { describeParity } from "./native-parity/spec";

const resumed = () => import("./native-parity/payments-resumed");
const races = () => import("./native-parity/payments-resumed-races");

describeParity(
  "the native host puts refunds back in line for operators",
  async () => (await import("./native-parity/payments-webhook")).paymentsHears,
  {
    "who may do it": async () => (await resumed()).refusals,
    "how a refund stands": async () => (await resumed()).standings,
    "what Stripe holds": async () => (await resumed()).lists,
    "other refunds of the payment": async () => (await resumed()).others,
    "what cannot be read": async () => (await resumed()).unread,
    "refunds that wait for each other": async () => (await races()).heldUp,
    "refunds that are cut short": async () => (await races()).interruptions,
    "many at once": async () => (await races()).crowds,
    "what is left to the other host": async () => (await races()).handedBack,
  },
);

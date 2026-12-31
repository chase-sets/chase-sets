import { describeParity } from "./native-parity/spec";

const asking = () => import("./native-parity/payments-stripe");

describeParity("the native host asks Stripe for Payments", async () => (await asking()).paymentsAtStripe, {
  "which payments are asked for": async () => (await asking()).callers,
  "a payment that was sent without a form": async () => (await asking()).sent,
  "a payment by bank account": async () => (await asking()).byBankAccount,
  "how it is set up": async () => (await asking()).setUp,
  "a host without an account": async () => (await asking()).handedBack,
});

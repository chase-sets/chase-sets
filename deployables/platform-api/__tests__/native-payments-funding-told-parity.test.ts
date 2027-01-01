import { describeParity } from "./native-parity/spec";

const told = () => import("./native-parity/payments-funding-told");

describeParity(
  "the native host hears Stripe of money added by card",
  async () => (await told()).paymentsHearsOfFundings,
  {
    "how the payment went": async () => (await told()).course,
    "warnings and reviews": async () => (await told()).warnings,
    "refunds that were asked for": async () => (await told()).refunds,
    // From here on the native side is asked for more than the other.
    "reports that are cut short, and many at once": async () => (await told()).interruptions,
  },
  { SETTLEMENT_PREPAID_BALANCE_ENABLED: "true" },
);

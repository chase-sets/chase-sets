import { describeParity } from "./native-parity/spec";

const funding = () => import("./native-parity/payments-funding");
const begun = () => import("./native-parity/payments-funding-begun");
const limits = () => import("./native-parity/payments-funding-limits");
const refunds = () => import("./native-parity/payments-funding-refunds");
const races = () => import("./native-parity/payments-funding-races");

describeParity(
  "the native host adds money by card and pays it back",
  async () => (await funding()).paymentsAdds,
  {
    "who may add money": async () => (await funding()).refusals,
    "what it costs and how much is taken": async () => (await funding()).offers,
    "how much an account may hold": async () => (await limits()).limits,
    "payments that are started": async () => (await begun()).beginnings,
    "how a payment stands": async () => (await begun()).standings,
    "what Stripe says to a refund": async () => (await refunds()).refunds,
    "how much is paid back": async () => (await refunds()).shares,
    "what Settlement still owes": async () => (await refunds()).settling,
    "what is left to the other host": async () => (await races()).handedBack,
    // From here on the native side is asked for more than the other.
    "steps that are cut short": async () => (await races()).interruptions,
    "many with room for one": async () => (await limits()).crowded,
    "many at once": async () => (await races()).races,
  },
  { SETTLEMENT_PREPAID_BALANCE_ENABLED: "true" },
);

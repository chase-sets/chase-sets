import { describeParity } from "./native-parity/spec";

const saved = () => import("./native-parity/payments-saved");
const setups = () => import("./native-parity/payments-saved-setups");
const races = () => import("./native-parity/payments-saved-races");

describeParity(
  "the native host changes what an account saved at Stripe",
  async () => (await saved()).paymentsSaves,
  {
    "who may change what is saved": async () => (await saved()).refusals,
    "methods that are removed": async () => (await saved()).removals,
    "how the methods stand": async () => (await saved()).refreshes,
    "setups that are begun": async () => (await setups()).beginnings,
    "what came of a setup": async () => (await setups()).endings,
    "changes that wait for each other": async () => (await races()).heldUp,
    "changes that are cut short": async () => (await races()).interruptions,
    "many at once": async () => (await races()).races,
    "what is left to the other host": async () => (await races()).handedBack,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

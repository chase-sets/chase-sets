import { describeParity } from "./native-parity/spec";

const large = () => import("./native-parity/checkout-large");

describeParity(
  "the native host confirms a checkout of 250 cards",
  async () => (await import("./native-parity/checkout-large")).checkoutLarge,
  {
    "from one seller": async () => (await large()).from(0),
    "from 25 sellers": async () => (await large()).from(1),
    "from 250 sellers": async () => (await large()).from(2),
    "from 250 sellers, without room for them": async () => (await large()).handsOver,
  },
  // Where a buyer comes back to after paying is the same at either host then.
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

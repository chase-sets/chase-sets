import { describeParity } from "./native-parity/spec";

const checkout = () => import("./native-parity/ordering-checkout");

describeParity(
  "the native host makes the orders of a checkout",
  async () => (await import("./native-parity/ordering-subject")).orderingCheckout,
  {
    "what a checkout would be": async () => (await checkout()).previews,
    "lines that cannot be checked": async () => (await checkout()).unchecked,
    "checkouts that are confirmed, and those that cannot be": async () => (await checkout()).confirms,
    "a check at the fee that was seen": async () => (await checkout()).checks,
    "what an earlier confirm left": async () => (await checkout()).earlier,
    "limits of a buyer and of a seller": async () => (await checkout()).limits,
    "other rates and another postage policy": async () => (await checkout()).rates,
    "hosts that die": async () => (await checkout()).failures,
    "many at once": async () => (await checkout()).races,
    "a checkout that names an evidence window": async () => (await checkout()).evidenceWindows,
    "a marketplace that is closed": async () => (await checkout()).closed,
    "everything stored": async () => (await checkout()).stored,
  },
);

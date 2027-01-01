import { limits } from "./native-parity/marketplace-offer-limits";
import { describeParity } from "./native-parity/spec";

const confirm = () => import("./native-parity/checkout-list-confirm");

/** What a seller reviewed is sold: Marketplace takes each step, and the list says once what came of them. */
describeParity(
  "the native host confirms the same Sell Lists",
  async () => (await import("./native-parity/checkout-subject")).checkoutConfirm,
  {
    "every caller and body": async () => (await confirm()).sellCallers,
    "each way a line is sold": async () => (await confirm()).sellWays,
    "what stops a sale": async () => (await confirm()).sellStopped,
    "one confirmation at a time": async () => (await confirm()).sellOnce,
    "a listing without its photos": async () => (await confirm()).sellUnproven,
    "a list that changed": async () => (await confirm()).sellChanged,
    "a long list": async () => (await confirm()).sellMany,
    "many at once": async () => (await confirm()).sellCrowds,
    "a host that dies at each step": async () => (await confirm()).sellFailures,
    "more than may be accepted": async () => (await confirm()).sellLimited,
  },
  limits,
);

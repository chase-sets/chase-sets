import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-money-at-stripe");

describeParity(
  "the native host has Stripe pay sellers out and set them up for their agents as the TypeScript API does",
  async () => (await tools()).agentsAtStripe,
  {
    "every caller": async () => (await tools()).everybody,
    "calls that do not fit": async () => (await tools()).misfits,
    "a payout": async () => (await tools()).paid,
    "a setup looked at again": async () => (await tools()).looked,
    "a page of Stripe's": async () => (await tools()).opened,
    "an answer that cannot be told": async () => (await tools()).unheard,
    "many at once, and what is cut short": async () => (await tools()).crowds,
    "a host without an account": async () => (await tools()).handedBack,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

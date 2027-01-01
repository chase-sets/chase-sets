import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-payment-methods");

describeParity(
  "the native host lets agents set another way to pay up as the TypeScript API does",
  async () => (await tools()).agentsSave,
  {
    "every caller": async () => (await tools()).everybody,
    "calls that do not fit": async () => (await tools()).misfits,
    "a page of Stripe's": async () => (await tools()).begun,
    "what came of it": async () => (await tools()).ended,
    "many at once, and what is cut short": async () => (await tools()).crowds,
    "a host without an account": async () => (await tools()).handedBack,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

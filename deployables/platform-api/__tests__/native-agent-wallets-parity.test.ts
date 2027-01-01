import { describeParity } from "./native-parity/spec";

const money = () => import("./native-parity/agent-money");

describeParity(
  "the native host lets agents read an account's wallet and payouts as the TypeScript API does",
  async () => (await import("./native-parity/agent-money-subject")).agentWallets,
  {
    "every caller": async () => (await money()).ofWallets,
    wallets: async () => (await money()).wallets,
    payouts: async () => (await money()).payouts,
    operators: async () => (await money()).operators,
    "calls that do not fit": async () => (await money()).misfits,
    "what is left to the other host": async () => (await money()).left,
    "databases that fail": async () => (await money()).noWallets,
  },
  { CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

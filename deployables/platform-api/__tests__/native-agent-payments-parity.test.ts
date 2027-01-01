import { describeParity } from "./native-parity/spec";

const money = () => import("./native-parity/agent-money");

describeParity(
  "the native host lets agents read an account's payments as the TypeScript API does",
  async () => (await import("./native-parity/agent-money-subject")).agentPayments,
  {
    "every caller": async () => (await money()).ofPayments,
    payments: async () => (await money()).payments,
    "payments that cannot be read": async () => (await money()).unreadable,
    "what is left to the other host": async () => (await money()).leftOfPayments,
    "databases that fail": async () => (await money()).noPayments,
  },
  { CHASE_SETS_MARKETPLACE_ORIGIN: "https://shop.example.test/", CHASE_SETS_TRUST_FORWARDED_HEADERS: "true" },
);

import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/settlement-reads");
const changes = () => import("./native-parity/settlement-changes");

describeParity(
  "the native host answers for Settlement",
  async () => (await import("./native-parity/settlement-subject")).settlement,
  {
    "wallets and their entries": async () => (await reads()).wallets,
    "payouts and their timelines": async () => (await reads()).payouts,
    "what operators read of payouts": async () => (await reads()).operations,
    "reconciliations that somebody watches": async () => (await reads()).streams,
    "wallet adjustments": async () => (await reads()).adjustments,
    "payout review holds": async () => (await reads()).holds,
    "every caller on every route": async () => (await reads()).callers,
    "what only the native host refuses": async () => (await reads()).refused,
    "payout setup": async () => (await changes()).setup,
    "quick amounts": async () => (await changes()).quickAmounts,
    "money added by card": async () => (await changes()).addedFunds,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
  },
);

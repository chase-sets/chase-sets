import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/settlement-reads");
const changes = () => import("./native-parity/settlement-changes");
const policies = () => import("./native-parity/settlement-policies");
const waiting = () => import("./native-parity/settlement-waits");
const prepaid = () => import("./native-parity/settlement-prepaid");
const attention = () => import("./native-parity/settlement-attention");
const collections = () => import("./native-parity/settlement-collections");
const operators = () => import("./native-parity/settlement-operators");
const adjusting = () => import("./native-parity/settlement-adjusting");
const supportHolds = () => import("./native-parity/settlement-support-holds");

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
    "money added by card that waits": async () => (await waiting()).waits,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "the policies as they are set": async () => (await policies()).told,
    "every caller who reads a policy": async () => (await policies()).readers,
    "what is in force": async () => (await policies()).inForce,
    "policies that cannot be set": async () => (await policies()).refusals,
    "every caller who sets a policy": async () => (await policies()).writers,
    "policies the other host set": async () => (await policies()).across,
    "policies by the wrong route": async () => (await policies()).histories,
    "policies that somebody holds up": async () => (await policies()).heldUp,
    "policies of hosts that die and callers who leave": async () => (await policies()).failures,
    "every caller who reads or settles added funds": async () => (await prepaid()).callers,
    "added funds lot by lot": async () => (await prepaid()).told,
    "every caller who reads what waits for a person": async () => (await attention()).callers,
    "what waits for a person": async () => (await attention()).told,
    "facts that wait for a wallet": async () => (await prepaid()).keptFacts,
    "facts that a pass has": async () => (await prepaid()).heldUp,
    "facts of hosts that die": async () => (await prepaid()).failures,
    "collections of accounts that owe": async () => (await collections()).evaluated,
    "collections that fail": async () => (await collections()).failures,
    "every caller who holds an account or asks for a run": async () => (await operators()).callers,
    "holds as they are decided": async () => (await operators()).decided,
    "holds of accounts that are the operator's own": async () => (await operators()).ofTheirOwn,
    "holds that fail": async () => (await operators()).failures,
    "runs as they are asked for": async () => (await operators()).runs,
    "runs that fail": async () => (await operators()).runsThatFail,
    "what holds the sales of an account": async () => (await supportHolds()).listed,
    "every caller who sees or releases a held sale": async () => (await supportHolds()).callers,
    "held sales as they are released": async () => (await supportHolds()).decided,
    "releases that fail": async () => (await supportHolds()).failures,
    "adjustments that cannot be made": async () => (await adjusting()).refusals,
    "every caller who adjusts a wallet": async () => (await adjusting()).callers,
    "adjustments that move money": async () => (await adjusting()).moved,
    "adjustments two must approve": async () => (await adjusting()).elevated,
    "adjustments of whose accounts nobody knows": async () => (await adjusting()).unknown,
    "adjustments an earlier release left halfway": async () => (await adjusting()).unfinished,
    "what adjustments are allowed": async () => (await adjusting()).guarded,
    "adjustments that somebody holds up": async () => (await adjusting()).heldUp,
    "adjustments of hosts that die and callers who leave": async () => (await adjusting()).failures,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many who set at once": async () => (await policies()).races,
    "many who settle facts at once": async () => (await prepaid()).races,
    "many who open collections at once": async () => (await collections()).races,
    "many who hold and ask at once": async () => (await operators()).races,
    "many who adjust at once": async () => (await adjusting()).races,
    "many who release at once": async () => (await supportHolds()).races,
  },
);

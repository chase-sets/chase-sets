import { describeParity } from "./native-parity/spec";

const deletion = () => import("./native-parity/ebay-account-deletion");

describeParity(
  "the native host takes eBay's notices that an account was closed",
  async () => (await import("./native-parity/ebay-account-deletion-subject")).ebayAccountDeletion,
  {
    "eBay asks whether the address is ours": async () => (await deletion()).challenges,
    "notices that are kept": async () => (await deletion()).kept,
    "what eBay did not send": async () => (await deletion()).refused,
    "what is left to the TypeScript API": async () => (await deletion()).relayed,
    "eBay's keys": async () => (await deletion()).authority,
    "names that are kept": async () => (await deletion()).named,
    "settings that are missing": async () => (await deletion()).settings,
    "failures that are ours": async () => (await deletion()).ours,
    "one notice more than once": async () => (await deletion()).repeated,
    "a host that dies": async () => (await deletion()).struck,
    "who may ask": async () => (await deletion()).callers,
    "what staff look up": async () => (await deletion()).lookups,
    "a count after a write": async () => (await deletion()).readAfter,
    "everything stored": async () => (await deletion()).stored,
    logs: async () => (await deletion()).logs,
  },
);

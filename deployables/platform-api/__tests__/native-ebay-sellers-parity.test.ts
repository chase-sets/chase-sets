import { describeParity } from "./native-parity/spec";

const sellers = () => import("./native-parity/ebay-sellers");

describeParity(
  "the native host answers what sellers do with their eBay connection",
  async () => (await import("./native-parity/ebay-sellers-subject")).ebaySellers,
  {
    "who may ask": async () => (await sellers()).callers,
    "what a seller is asked to allow": async () => (await sellers()).consents,
    "sign-ins that were not finished": async () => (await sellers()).declines,
    "how a connection stands": async () => (await sellers()).connections,
    "answers about orders": async () => (await sellers()).answers,
    "custom labels": async () => (await sellers()).labels,
    "a list to confirm": async () => (await sellers()).lists,
    "failures that are ours": async () => (await sellers()).ours,
    "a host that dies": async () => (await sellers()).struck,
    "a read after a write": async () => (await sellers()).readAfter,
    "settings that are missing": async () => (await sellers()).settings,
    "everything stored": async () => (await sellers()).stored,
    logs: async () => (await sellers()).logs,
  },
);

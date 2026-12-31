import { describeParity } from "./native-parity/spec";

const addresses = () => import("./native-parity/checkout-session-addresses");

describeParity(
  "the native host keeps where a checkout is sent",
  async () => (await import("./native-parity/checkout-subject")).checkoutAddresses,
  {
    "every caller who says where": async () => (await addresses()).writers,
    "what an address is read as": async () => (await addresses()).places,
    "what the carrier says of it": async () => (await addresses()).doubted,
    "checkouts with a history": async () => (await addresses()).histories,
    "a marketplace that is closed": async () => (await addresses()).closed,
    "a host without an account at the carrier": async () => (await addresses()).relayed,
    "everything stored": async () => (await addresses()).kept,
    "addresses at once": async () => (await addresses()).crowds,
    "a host that dies at an address": async () => (await addresses()).failures,
  },
);

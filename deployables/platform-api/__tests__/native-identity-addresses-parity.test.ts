import { describeParity } from "./native-parity/spec";

const addresses = () => import("./native-parity/identity-addresses");

describeParity(
  "the native host keeps addresses the carrier was asked about",
  async () => (await import("./native-parity/identity-subject")).identityAddresses,
  {
    "an address that is added with a key": async () => (await addresses()).added,
    "an address that is changed with a key": async () => (await addresses()).changed,
    "requests that say no address": async () => (await addresses()).refused,
    "a carrier that fails or can't say": async () => (await addresses()).doubted,
    "addresses without a key": async () => (await addresses()).plain,
    "every caller on both": async () => (await addresses()).callers,
    "a book that changes while the carrier is asked": async () => (await addresses()).overtaken,
    "hosts that die with an address": async () => (await addresses()).died,
    "a host without an account at the carrier": async () => (await addresses()).relayed,
    "everything stored": async () => (await addresses()).stored,
    "many at once": async () => (await addresses()).crowds,
  },
);

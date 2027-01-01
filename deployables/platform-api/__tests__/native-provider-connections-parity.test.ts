import { describeParity } from "./native-parity/spec";

const connections = () => import("./native-parity/provider-connections");

describeParity(
  "the native host tells how the connections to providers stand",
  async () => (await import("./native-parity/provider-connections-subject")).providerConnections,
  {
    "every caller": async () => (await connections()).callers,
    "whether the key is good": async () => (await connections()).keys,
    "no key at all": async () => (await connections()).missing,
    "where the TypeScript API answers": async () => (await connections()).leftAlone,
    "one check for two pages": async () => (await connections()).shared,
    "what cannot be read": async () => (await connections()).unread,
    "connections of sellers": async () => (await connections()).sellers,
    "a read after a write": async () => (await connections()).readAfterWrite,
  },
);

import { describeParity } from "./native-parity/spec";

const cases = () => import("./native-parity/ebay-connections");

describeParity(
  "the native host begins and ends what sellers have at eBay",
  async () => (await import("./native-parity/ebay-connections-subject")).ebayConnections,
  {
    "the channels there are": async () => (await cases()).channels,
    "what begins with a setup alone": async () => (await cases()).begins,
    "a connection that sells again": async () => (await cases()).resumes,
    "a connection that ends": async () => (await cases()).ends,
    "what eBay answers of it": async () => (await cases()).answers,
    "who else is at it": async () => (await cases()).meetings,
    "a host that dies, and a caller who leaves": async () => (await cases()).failures,
    "everything stored": async () => (await cases()).stored,
    "settings that are missing": async () => (await cases()).settings,
    "many at once": async () => (await cases()).races,
    "a credential that is another's": async () => (await cases()).misnamed,
    logs: async () => (await cases()).logs,
  },
);

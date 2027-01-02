import { describeParity } from "./native-parity/spec";

const calls = () => import("./native-parity/agent-calls");

describeParity(
  "the native host answers what agents call as the TypeScript API does",
  async () => (await import("./native-parity/agent-calls-subject")).agentCalls,
  {
    "every caller": async () => (await calls()).everybody,
    "arguments that do not fit": async () => (await calls()).misfits,
    searches: async () => (await calls()).searches,
    "pages of a search": async () => (await calls()).pages,
    items: async () => (await calls()).itemsRead,
    "a feed of products": async () => (await calls()).feeds,
    operators: async () => (await calls()).operators,
    widgets: async () => (await calls()).widgets,
    "versions and names": async () => (await calls()).named,
    "places for calls": async () => (await calls()).places,
    "what nobody offers, and calls of pages": async () => (await calls()).unnamed,
    "what is left to the TypeScript API": async () => (await calls()).relayed,
    settings: async () => (await calls()).settings,
    "databases that fail": async () => (await calls()).failures,
    logs: async () => (await calls()).logs,
  },
  {
    CATALOG_ASSET_PUBLIC_BASE_URL: "https://cdn.example/assets",
    MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "https://photos.example.test",
    CHASE_SETS_TRUST_FORWARDED_HEADERS: "true",
  },
);

import { describeParity } from "./native-parity/spec";

const commerce = () => import("./native-parity/agent-commerce");

describeParity(
  "the native host tells agents that shop what the TypeScript API does",
  async () => (await import("./native-parity/agent-commerce-subject")).agentCommerce,
  {
    "every caller": async () => (await commerce()).everybody,
    "whom an agent's platform is": async () => (await commerce()).platforms,
    "one caller with many platforms": async () => (await commerce()).often,
    searches: async () => (await commerce()).searches,
    "pages of a search": async () => (await commerce()).pages,
    "items by name": async () => (await commerce()).lookups,
    "one item": async () => (await commerce()).products,
    prices: async () => (await commerce()).prices,
    "bodies that say nothing": async () => (await commerce()).bodies,
    "addresses told": async () => (await commerce()).addresses,
    "pages of other sites": async () => (await commerce()).ofPages,
    "what is left to the TypeScript API": async () => (await commerce()).relayed,
    settings: async () => (await commerce()).settings,
    "databases that fail": async () => (await commerce()).failures,
    logs: async () => (await commerce()).logs,
  },
  {
    CATALOG_ASSET_PUBLIC_BASE_URL: "https://cdn.example/assets",
    MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "https://photos.example.test",
    CHASE_SETS_TRUST_FORWARDED_HEADERS: "true",
  },
);

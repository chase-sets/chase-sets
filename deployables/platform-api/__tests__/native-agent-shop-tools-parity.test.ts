import { describeParity } from "./native-parity/spec";

const tools = () => import("./native-parity/agent-shop-tools");

describeParity(
  "the native host tells agents that shop what their tools find as the TypeScript API does",
  async () => (await import("./native-parity/agent-commerce-subject")).agentShopTools,
  {
    "what there is": async () => (await tools()).lists,
    "the form of a request": async () => (await tools()).forms,
    "pages of other sites": async () => (await tools()).pages,
    versions: async () => (await tools()).versions,
    "every caller": async () => (await tools()).everybody,
    "whose agent it is": async () => (await tools()).platforms,
    "new platforms": async () => (await tools()).often,
    questions: async () => (await tools()).questions,
    "places for calls": async () => (await tools()).places,
    "what is left to the TypeScript API": async () => (await tools()).relayed,
    "a database that fails": async () => (await tools()).failures,
    logs: async () => (await tools()).logs,
  },
  {
    CATALOG_ASSET_PUBLIC_BASE_URL: "https://cdn.example/assets",
    MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL: "https://photos.example.test",
    CHASE_SETS_TRUST_FORWARDED_HEADERS: "true",
  },
);

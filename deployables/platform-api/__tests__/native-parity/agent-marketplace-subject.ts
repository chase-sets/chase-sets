import type { Subject } from "./bench";
import { marketplace } from "./marketplace-subject";

// No read asks whether every worker reads what becomes of an offer, and both hosts count calls in one database.
const { control: _, ...grants } = marketplace.grants;

/** What agents read of a seller's and a buyer's Marketplace at `/mcp`. A tool needs what the route that says it needs. */
export const agentMarketplace: Subject = {
  ...marketplace,
  mount: "agent-tools",
  native: "agent-tools,marketplace",
  grants,
  hasStreams: true,
  keepsCalls: true,
};

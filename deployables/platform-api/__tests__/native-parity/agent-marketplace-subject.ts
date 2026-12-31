import type { Subject } from "./bench";
import { marketplace } from "./marketplace-subject";

/** What agents read of a seller's and a buyer's Marketplace at `/mcp`. A tool needs what the route that says it needs. */
export const agentMarketplace: Subject = {
  ...marketplace,
  mount: "agent-tools",
  native: "agent-tools,marketplace",
  hasStreams: true,
  keepsCalls: true,
};

import type { Subject } from "./bench";
import { inventory } from "./inventory-subject";

/** What agents read of a seller's stock at `/mcp`. A tool needs what the route that says it needs. */
export const agentInventory: Subject = {
  ...inventory,
  mount: "agent-tools",
  native: "agent-tools,inventory",
  hasStreams: true,
  keepsCalls: true,
};

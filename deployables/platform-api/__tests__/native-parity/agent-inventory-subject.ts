import type { Subject } from "./bench";
import { inventory } from "./inventory-subject";

/** What agents read of a seller's stock at `/mcp`. A tool needs what the route that says it needs. */
export const agentInventory: Subject = {
  ...inventory,
  mount: "agent-tools",
  native: "agent-tools,inventory",
  // Identity is asked who operates the platform.
  grants: { ...inventory.grants, identity: ["SELECT ON event_store_events"] },
  hasStreams: true,
  keepsCalls: true,
};

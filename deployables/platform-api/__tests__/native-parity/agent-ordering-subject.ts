import type { Subject } from "./bench";
import { ordering } from "./ordering-subject";

/** What agents read of orders and of postage at `/mcp`. A tool needs what the route that says it needs. */
export const agentOrdering: Subject = {
  ...ordering,
  mount: "agent-tools",
  native: "agent-tools,ordering",
  // Identity is asked who operates the platform.
  grants: { ...ordering.grants, identity: ["SELECT ON event_store_events"] },
  hasStreams: true,
  keepsCalls: true,
};

import type { Subject } from "./bench";
import { platformOperations } from "./platform-operations-subject";

/** What agents read of support requests at `/mcp`. A tool needs what the route that says it needs. */
export const agentSupport: Subject = {
  ...platformOperations,
  mount: "agent-tools",
  native: "agent-tools,platform-operations",
  // Identity is asked who operates the platform.
  grants: { ...platformOperations.grants, identity: ["SELECT ON event_store_events"] },
  hasStreams: true,
  keepsCalls: true,
};

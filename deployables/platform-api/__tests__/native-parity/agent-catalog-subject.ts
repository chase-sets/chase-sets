import type { Subject } from "./bench";
import { catalog } from "./catalog-subject";

/** What agents of who operates the platform read of the Catalog at `/mcp`. */
export const agentCatalog: Subject = {
  ...catalog,
  mount: "agent-tools",
  native: "agent-tools,catalog",
  keepsCalls: true,
  // Identity's events say who operates the platform.
  grants: { ...catalog.grants, identity: ["SELECT ON event_store_events"] },
};

import type { Subject } from "./bench";
import { catalogPromotions } from "./catalog-promotions-subject";

/** What agents of who operates the platform take from an item at `/mcp`, by the rules of a promotion. */
export const agentCatalogReferences: Subject = {
  ...catalogPromotions,
  mount: "agent-tools",
  native: "agent-tools,catalog-promotions",
  hasStreams: true,
  keepsCalls: true,
  // Identity's events say who operates the platform.
  grants: { ...catalogPromotions.grants, identity: ["SELECT ON event_store_events"] },
};

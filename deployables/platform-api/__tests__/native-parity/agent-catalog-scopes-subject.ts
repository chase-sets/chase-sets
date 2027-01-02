import type { Subject } from "./bench";
import { catalogProviders } from "./catalog-providers-subject";

/** What operators and their agents create of proposed sets, once TCGdex has said what these lack. */
export const agentCatalogScopes: Subject = {
  ...catalogProviders,
  mount: "agent-tools",
  native: "agent-tools,catalog-providers",
  hasStreams: true,
  keepsCalls: true,
  grants: {
    ...catalogProviders.grants,
    catalog: [
      ...(catalogProviders.grants?.catalog ?? []),
      "SELECT, UPDATE ON catalog_scope_record_proposals",
      "SELECT, INSERT, UPDATE, DELETE ON catalog_sync_fanout_leases",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "SELECT, INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // Identity's events say who operates the platform.
    identity: ["SELECT ON event_store_events"],
  },
};

import type { Subject } from "./bench";
import { seedCallers } from "./callers";
import { composeTypeScriptApi } from "./hosts";

/** The rows are the Catalog's. Who operates the platform is looked up in Identity's events. */
export const operatorSession: Subject = {
  context: "catalog",
  mount: "operator-session",
  others: [],
  grants: {
    catalog: [
      "SELECT, INSERT, UPDATE ON catalog_operator_session_grants",
      `SELECT, UPDATE ON catalog_set_name_requests, catalog_sealed_request_parts,
        catalog_source_observation_integration_durable_jobs, catalog_scope_sync_state`,
      "SELECT, INSERT ON catalog_source_observation_integration_job_events",
      // Rows that are locked.
      `SELECT, UPDATE ON catalog_scope_records, catalog_provider_scope_mappings, catalog_provider_scope_observations,
        catalog_provider_integration_profile_versions, event_store_streams`,
      "SELECT, INSERT ON event_store_events",
      // What the extension saw, and what is proposed of it.
      "INSERT ON catalog_provider_scope_observations, catalog_sealed_request_parts, event_store_streams",
      "SELECT, INSERT, UPDATE ON catalog_provider_refresh_schedule, catalog_scope_record_proposals",
      `SELECT ON catalog_reference_record_aliases, catalog_merge_candidates, catalog_items,
        catalog_external_catalog_item_references`,
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    identity: ["SELECT ON event_store_events"],
  },
  seed: async (urls) => {
    const { pools, close } = composeTypeScriptApi(urls);
    try {
      const { callers, tokens } = await seedCallers(pools.auth!, pools.identity!);
      return { callers, secrets: tokens };
    } finally {
      await close();
    }
  },
};

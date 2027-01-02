import type { Subject } from "./bench";
import { seedPromotions } from "./catalog-promotion-fixtures";

/** The routes that preview a promotion of many and leave it to the workers. They ask much, and change no history. */
export const catalogBulkPromotions: Subject = {
  context: "catalog",
  mount: "catalog-promotions",
  // Some of the Catalog's projections ask there which requests rest on what an item is in.
  others: ["marketplace"],
  grants: {
    catalog: [
      `SELECT ON catalog_blueprints, catalog_categories, catalog_fields, catalog_display_templates,
        catalog_reference_types, catalog_reference_records, catalog_items, catalog_item_aliases,
        catalog_reference_record_aliases, catalog_scope_records, catalog_external_catalog_item_references,
        catalog_external_product_references, event_store_events,
        event_store_streams, catalog_provider_option_query_cache, catalog_provider_scope_mappings,
        catalog_provider_scope_observations, catalog_merge_candidates, catalog_merge_candidate_observations,
        catalog_scope_sync_count_history, catalog_scope_sync_batches, catalog_scope_sync_batch_units`,
      "SELECT, INSERT, UPDATE ON catalog_provider_integration_profile_versions",
      `SELECT, INSERT, DELETE ON catalog_provider_profile_version_sections,
        catalog_provider_profile_version_section_diagnostics`,
      // The lock on what is promoted asks for more than the right to read it.
      "SELECT, UPDATE ON catalog_source_observations",
      `SELECT, INSERT ON catalog_source_observation_bulk_review_jobs, catalog_source_observation_bulk_review_job_events,
        catalog_source_observation_bulk_review_work_units,
        catalog_source_observation_integration_job_events, catalog_source_observation_integration_work_units,
        catalog_set_name_request_run_links, catalog_sealed_request_run_links`,
      `SELECT, INSERT, UPDATE ON catalog_source_observation_integration_durable_jobs, catalog_scope_sync_state,
        catalog_set_name_requests`,
      "SELECT, UPDATE ON catalog_sealed_request_parts",
      "SELECT, INSERT, UPDATE, DELETE ON catalog_sync_fanout_leases",
    ],
  },
  seed: seedPromotions,
};

import type { Subject } from "./bench";
import { seedCatalog } from "./catalog-fixtures";

export const catalog: Subject = {
  context: "catalog",
  // Where the requests are that rest on what an item is in.
  others: ["marketplace"],
  grants: {
    catalog: [
      `SELECT ON catalog_dimensions, catalog_dimension_options, catalog_fields, catalog_components,
        catalog_admin_component_detail_pages, catalog_blueprints, catalog_admin_blueprint_detail_pages,
        catalog_admin_category_list_pages, catalog_admin_category_detail_pages, catalog_display_templates,
        catalog_reference_types, catalog_reference_records, catalog_items, catalog_product_content_types,
        catalog_product_content_inclusion_policies, catalog_item_gtins, catalog_admin_catalog_item_list_pages,
        catalog_admin_catalog_item_detail_pages, catalog_external_product_references,
        catalog_external_catalog_item_references, catalog_item_aliases, catalog_reference_record_aliases,
        catalog_product_measure_profiles, catalog_scope_records, catalog_source_observation_alias_candidates,
        catalog_merge_candidates, catalog_merge_candidate_observations, catalog_source_observations,
        catalog_provider_scope_mappings, catalog_provider_scope_observations,
        catalog_source_observation_integration_durable_jobs`,
      "SELECT, INSERT, UPDATE ON catalog_provider_integration_profile_versions",
      `SELECT, INSERT, DELETE ON catalog_provider_profile_version_sections,
        catalog_provider_profile_version_section_diagnostics`,
      "SELECT, INSERT ON catalog_authoring_bulk_jobs, catalog_authoring_bulk_job_events",
      "SELECT, INSERT ON catalog_authoring_bulk_work_units",
      "SELECT, INSERT, UPDATE ON catalog_source_observation_bulk_review_jobs",
      `SELECT, INSERT ON catalog_source_observation_bulk_review_job_events,
        catalog_source_observation_bulk_review_work_units`,
      "SELECT, UPDATE ON catalog_item_display_identities, catalog_scope_record_proposals",
      "SELECT, INSERT, UPDATE ON catalog_provider_refresh_schedule",
      "SELECT, INSERT, UPDATE, DELETE ON catalog_resolved_product_contents, catalog_sync_fanout_leases",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_poison_events, event_projection_recovery_markers, event_subscription_checkpoints`,
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "SELECT, INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      "SELECT, INSERT, UPDATE ON event_owner_stream_invalidations",
      "SELECT, UPDATE ON event_owner_stream_reservations",
    ],
    marketplace: ["SELECT ON event_configuration_store_identity", "SELECT, UPDATE ON event_request_terminals"],
  },
  seed: seedCatalog,
  hasStreams: true,
};

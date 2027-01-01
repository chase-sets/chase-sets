import type { Fixture, Subject } from "./bench";
import { seedCallers } from "./callers";
import type { ContextUrls } from "./databases";
import { composeTypeScriptApi } from "./hosts";
import { scrydexKey, scrydexTeam } from "./scrydex";

/** What the Catalog comes with: a version in force for each unit of a provider. */
export async function seedProviders({ pools, sync }: Pick<ReturnType<typeof composeTypeScriptApi>, "pools" | "sync">) {
  const { module } = await import("@chase-sets/catalog");
  if (!module.seed) throw new Error("Catalog has no seed");
  await module.seed(pools.catalog, undefined, { enabledDataProfiles: ["catalog-integration-bootstrap"] });
  await sync("catalog");
}

async function seed(urls: ContextUrls): Promise<Fixture> {
  const api = composeTypeScriptApi(urls);
  try {
    const { callers, tokens } = await seedCallers(api.pools.auth, api.pools.identity);
    await seedProviders(api);
    return { callers, secrets: [...tokens, scrydexKey, scrydexTeam] };
  } finally {
    await api.close();
  }
}

/** The routes that tell how the Catalog's providers stand, under their own name in the native host. */
export const catalogProviders: Subject = {
  context: "catalog",
  mount: "catalog-providers",
  // Some of the Catalog's projections ask there which requests rest on what an item is in.
  others: ["marketplace"],
  grants: {
    catalog: [
      `SELECT ON catalog_provider_integration_profile_versions, catalog_source_observation_integration_durable_jobs,
        catalog_source_observations, catalog_provider_scope_mappings, catalog_merge_candidates,
        catalog_merge_candidate_observations, catalog_source_observation_alias_candidates, catalog_item_aliases,
        catalog_reference_record_aliases, catalog_scope_records, catalog_attention_dismissals, catalog_items,
        catalog_admin_catalog_item_list_pages, catalog_blueprints, catalog_fields, catalog_reference_records,
        catalog_external_product_references, catalog_external_catalog_item_references,
        catalog_source_observation_integration_scope_summaries, catalog_source_observation_bulk_review_jobs,
        catalog_source_observation_bulk_review_job_events,
        catalog_scope_sync_state, catalog_categories, catalog_display_templates, catalog_reference_types,
        catalog_scope_sync_count_capture_history`,
      `SELECT, INSERT, UPDATE ON catalog_provider_scope_observations, catalog_provider_option_query_cache,
        catalog_scope_record_proposals`,
      "SELECT, INSERT, UPDATE, DELETE ON catalog_sync_fanout_leases",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_poison_events, event_projection_recovery_markers, event_subscription_checkpoints`,
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "SELECT, INSERT ON event_store_events",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      "SELECT, INSERT, UPDATE ON event_owner_stream_invalidations",
      "SELECT, UPDATE ON event_owner_stream_reservations",
      "SELECT, INSERT ON catalog_scope_sync_count_history",
      "SELECT, INSERT ON catalog_scope_sync_batches, catalog_scope_sync_batch_units",
      "SELECT, INSERT, UPDATE ON catalog_scope_sync_count_usage_authority",
      "SELECT, INSERT, UPDATE ON catalog_provider_refresh_schedule",
    ],
  },
  seed,
};

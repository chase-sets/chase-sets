import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createSourceObservationMergeCandidateRuntime } from "../api/source-observation-merge-candidate-runtime";
import { staticCatalogProviderIntegrationProfileVersions } from "../api/source-observation-runtime-contracts";
import { CATALOG_MERGE_CANDIDATE_MATCHING_STATUSES, listSourceObservationsByIds } from "../read-model/queries";

/**
 * Makes the candidates of observations that no import of the test gathers, as an import does at its end. It goes by
 * the built-in provider profiles, and not by one that a test stored.
 */
export async function gatherMergeCandidates(
  pool: PgTransactionalPool,
  context: EventStoreContext,
  only: Readonly<{ syncRunId?: string; language?: string }> = {},
) {
  const { rows } = await pool.query<{ observation_id: string }>(
    `SELECT observation_id FROM catalog_source_observations
      WHERE status = ANY($1::text[])
        AND ($2::text IS NULL OR sync_run_id = $2)
        AND ($3::text IS NULL OR language_code = $3)
      ORDER BY observed_at DESC, observation_id`,
    [CATALOG_MERGE_CANDIDATE_MATCHING_STATUSES, only.syncRunId ?? null, only.language ?? null],
  );
  const ids = rows.map((row) => row.observation_id);
  const observations = [...(await listSourceObservationsByIds(pool, ids))].sort(
    (left, right) => ids.indexOf(left.observation_id) - ids.indexOf(right.observation_id),
  );
  const runtime = createSourceObservationMergeCandidateRuntime({
    deps: {
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => undefined },
      db: pool,
    },
    profileVersions: staticCatalogProviderIntegrationProfileVersions,
  });
  return runtime.persistCatalogMergeCandidatesFromObservations(observations, context);
}

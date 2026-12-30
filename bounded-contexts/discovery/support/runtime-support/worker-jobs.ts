import type { WorkerRunner } from "@chase-sets/bounded-context-module";

import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import { VoyageEmbeddingProviderError } from "../../features/search/integrations/voyage-embedding-provider";
import type { DiscoveryServices } from "./services";

/** The longest the enrichment stays away when the provider asks for a pause. */
const MAX_PROVIDER_PAUSE_MS = 60 * 60 * 1_000;

type CreateDiscoverySearchEmbeddingEnrichmentRunnersConfig = Readonly<{
  discoverySearchEmbeddings: Readonly<{ model: string; batchSize: number; intervalMs: number }>;
}>;
export function createDiscoverySearchEmbeddingEnrichmentRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateDiscoverySearchEmbeddingEnrichmentRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const discovery = services.discovery as DiscoveryServices | undefined;
  const runners: WorkerRunner[] = [];
  if (discovery?.searchEmbeddings) {
    let pausedUntil = 0;
    runners.push(
      createScheduledJobRunner(
        "discovery.search-embedding-enrichment",
        input.discoverySearchEmbeddings.intervalMs,
        controlPlane,
        async () => {
          // Scheduled jobs take turns, so a pause the provider asked for is skipped over, never slept.
          if (Date.now() < pausedUntil) return 0;
          const result = await discovery
            .searchEmbeddings!.processNextBatch({ limit: input.discoverySearchEmbeddings.batchSize })
            .catch((error: unknown) => {
              if (error instanceof VoyageEmbeddingProviderError && error.retryAfterMs)
                pausedUntil = Date.now() + Math.min(error.retryAfterMs, MAX_PROVIDER_PAUSE_MS);
              throw error;
            });
          if (result.processed > 0) {
            logger.info("Discovery search embedding enrichment batch completed.", {
              type: "discovery.search-embedding-enrichment",
              processed: result.processed,
              embedded: result.embedded,
              totalTokens: result.totalTokens,
              model: input.discoverySearchEmbeddings.model,
            });
          }
          return result.embedded;
        },
      ),
    );
  }
  return runners;
}

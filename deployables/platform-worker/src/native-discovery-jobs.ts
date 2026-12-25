import {
  DISCOVERY_SEARCH_EMBEDDINGS_ENV_VAR,
  discoverySearchEmbeddingEnrichmentEnabled,
} from "@chase-sets/discovery/server";
import type { PlatformWorkerConfig } from "./config";
import type { NativeGoogleShopping, NativeVoyageAccount } from "./native-jobs";

/*
 * What this worker gives the native host for Discovery's jobs. Each is undefined where this
 * worker would not schedule the job itself, so the host refuses it and is never given what
 * the job would have used.
 */

/** The account to embed search texts with: none without a key, or while the enrichment is switched off. */
export function nativeVoyageAccount(
  settings: PlatformWorkerConfig["discoverySearchEmbeddings"],
): NativeVoyageAccount | undefined {
  const { apiKey, model, batchSize, timeoutMs, maxAttempts, retryBackoffBaseMs, retryBackoffMaxMs } = settings;
  const enabled = discoverySearchEmbeddingEnrichmentEnabled({
    [DISCOVERY_SEARCH_EMBEDDINGS_ENV_VAR]: settings.rolloutValue ?? undefined,
  });
  if (!enabled || !apiKey) return undefined;
  return { apiKey, model, batchSize, timeoutMs, maxAttempts, retryBackoffBaseMs, retryBackoffMaxMs };
}

/** What to queue for Google: nothing while the merchant sync is off. */
export function nativeGoogleShopping(
  config: Pick<
    PlatformWorkerConfig,
    | "googleMerchant"
    | "googleShoppingMaintenanceBatchSize"
    | "googleShoppingRefreshWindowDays"
    | "googleShoppingDiagnosticsBatchSize"
  >,
): NativeGoogleShopping | undefined {
  if (!config.googleMerchant.syncEnabled) return undefined;
  return {
    mode: config.googleMerchant.dryRun ? "dry-run" : "live",
    maintenanceBatchSize: config.googleShoppingMaintenanceBatchSize,
    refreshWindowDays: config.googleShoppingRefreshWindowDays,
    diagnosticsBatchSize: config.googleShoppingDiagnosticsBatchSize,
  };
}

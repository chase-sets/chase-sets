import {
  DISCOVERY_SEARCH_EMBEDDINGS_ENV_VAR,
  discoverySearchEmbeddingEnrichmentEnabled,
} from "@chase-sets/discovery/server";
import type { PlatformWorkerConfig } from "./config";
import type { NativeGoogleMerchant, NativeGoogleShopping, NativeVoyageAccount } from "./native-jobs";

/*
 * What this worker gives the native host for Discovery's jobs. Each is undefined where the
 * host may not do what this worker would, so it refuses the job and is never given what the
 * job would have used.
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

/**
 * The merchant account the lanes ask Google with. This worker runs them while the sync is off
 * too, when they ask nothing. None for a live sync without the service account it names, which
 * this worker fails row by row.
 */
export function nativeGoogleMerchant(
  config: PlatformWorkerConfig["googleMerchant"],
  secret: (name: string) => string | undefined,
): NativeGoogleMerchant | undefined {
  if (!config.syncEnabled) return { reach: "off" };
  const account = {
    accountId: config.merchantAccountId,
    dataSourceId: config.apiDataSourceId,
    country: config.targetCountry,
    language: config.contentLanguage,
    feedLabel: config.feedLabel,
    secretName: config.credentialSecretName,
  };
  const approvalReference = config.productionSyncApprovalReference;
  if (config.dryRun) return { ...account, reach: "dry-run", approvalReference };
  const credential = secret(config.credentialSecretName);
  if (!approvalReference || !credential) return undefined;
  return { ...account, reach: "live", approvalReference, credential };
}

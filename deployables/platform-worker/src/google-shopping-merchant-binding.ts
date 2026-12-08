import type { GoogleShoppingSyncMode } from "@chase-sets/discovery/server";
import {
  createGoogleMerchantApiClient,
  createGoogleMerchantServiceAccountAccessTokenProvider,
  type GoogleMerchantConfig,
} from "@chase-sets/google-merchant";
export function createGoogleShoppingMerchantClient(
  config: GoogleMerchantConfig,
  mode: GoogleShoppingSyncMode,
  logger: Parameters<typeof createGoogleMerchantApiClient>[0]["logger"],
) {
  if (mode === "live" && config.syncEnabled && config.dryRun) {
    throw new Error("Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true.");
  }

  const clientConfig = config.syncEnabled && mode === "dry-run" ? { ...config, dryRun: true } : config;
  const accessTokenProvider =
    clientConfig.syncEnabled && !clientConfig.dryRun
      ? createGoogleMerchantServiceAccountAccessTokenProvider({
          credentialSecretName: clientConfig.credentialSecretName,
          secretResolver: (secretName) => process.env[secretName],
        })
      : async () => {
          throw new Error("Google Merchant credentials are not required in dry-run mode.");
        };

  return createGoogleMerchantApiClient({
    config: clientConfig,
    accessTokenProvider,
    logger,
  });
}

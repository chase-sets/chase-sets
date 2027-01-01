import {
  aliasSearchContributionEnabled,
  isGoogleShoppingMarketplaceIndexingEnabled,
} from "@chase-sets/discovery/server";
import type { TaxQuoteResolver } from "@chase-sets/ordering/server";
import type { SupportEvidenceCleanupCapability } from "@chase-sets/platform-operations/server";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import { createSettlementPrepaidBalanceSwitch } from "@chase-sets/settlement/server";
import { existsSync } from "node:fs";
import type { PlatformWorkerConfig } from "./config";
import type { startDiscoveryCategoryNative } from "./discovery-category-host";
import { nativeCatalogPictures, nativePictures } from "./native-catalog-jobs";
import { nativeGoogleMerchant, nativeGoogleShopping, nativeVoyageAccount } from "./native-discovery-jobs";
import { nativeEmail, nativeEvidence } from "./native-jobs";

type Parts = Omit<
  Parameters<typeof startDiscoveryCategoryNative>[0],
  "startup" | "projectionGroups" | "control" | "pools" | "logger" | "shared" | "jobs" | "launch" | "telemetry"
>;

/**
 * What this worker's settings give the native host: its databases, what it serves beside the listed
 * groups and jobs, and the accounts and decisions of those. A worker without Node makes the same of
 * the same variables, and `scripts/__tests__/native-worker-host.mjs` holds it to this.
 */
export function nativeHostParts(
  config: PlatformWorkerConfig,
  hostPorts: Readonly<{
    supportEvidenceCleanup: SupportEvidenceCleanupCapability;
    taxQuoteResolver?: TaxQuoteResolver | undefined;
  }>,
  exists: (path: string) => boolean = existsSync,
): Parts {
  const email = nativeEmail(config.notificationEmail, config.mobileMessaging);
  const voyage = nativeVoyageAccount(config.discoverySearchEmbeddings);
  const googleShopping = nativeGoogleShopping(config);
  const googleMerchant = nativeGoogleMerchant(config.googleMerchant, (secretName) => process.env[secretName]);
  const catalogPictures = nativeCatalogPictures(config.catalogAssetStorage, process.env, exists);
  const listingPictures = nativePictures(config.supportEvidenceStorage, exists);
  const evidence = nativeEvidence(hostPorts.supportEvidenceCleanup, config.supportEvidenceStorage);
  return {
    urls: config.discoveryCategoryHostUrls,
    // A development stack runs the host it built, against its own TLS Postgres.
    ...(config.discoveryLocalHost ? { local: config.discoveryLocalHost } : {}),
    // When native, the same host also serves the search-item group on its own
    // socket, with the alias setting this worker's TypeScript projection would
    // apply. A search dispatcher that refuses at boot fails startup too.
    ...(config.discoverySearchHost === "native" ? { search: { aliases: aliasSearchContributionEnabled() } } : {}),
    // Default off. When native, the same host also serves the Saved List picker
    // group on a third socket, binding Collections. A dispatcher that refuses at
    // boot leaves the picker on TypeScript.
    ...(config.discoveryPickerHost === "native" ? { picker: true } : {}),
    // Default off. When native, the same host also reads every context its projections use
    // once a second, through this worker's own query pools, and caught-up groups rest on it.
    // A development stack has no pooler; there the host reads over its verified URLs. A check
    // that refuses at boot leaves every group polled as without it.
    ...(config.nativeIdleCheck === "native"
      ? { idle: config.discoveryLocalHost ? config.discoveryCategoryHostUrls : config.contextDatabaseUrls }
      : {}),
    // Default off. When native, the same host also schedules its groups itself on what that check
    // reads: this worker polls none of them, and asks the host only for wakes, operator requests
    // and jobs. A schedule that refuses at boot leaves the polling here. With `told`, default off,
    // the wake relay tells the schedule of events and stores no wakes for its groups.
    ...(config.nativeScheduler === "native"
      ? {
          schedule: {
            ownerId: config.workerId,
            controlUrl: config.discoveryLocalHost
              ? config.discoveryCategoryHostUrls.control
              : config.controlDatabaseUrl,
            pollIntervalMs: config.pollIntervalMs,
            turns: config.nativeTurns,
            wakes: config.nativeWake === "native" ? "told" : "stored",
          },
        }
      : {}),
    // The marketplace indexing decision this worker's TypeScript market and feed
    // row projections would apply; the host of each group that reads it is given
    // it and attests it.
    indexing: isGoogleShoppingMarketplaceIndexingEnabled(),
    // Whether this worker's own event store for a context notifies the wake relay;
    // the host of a reaction or a job appends to that context by the same rule.
    commitWakes: (sourceContextName) =>
      createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName }).enabled === true,
    // The account this worker moves money and takes payments on; the host is given it only with
    // a group or a job that asks Stripe. While either is a stand-in, such a one stays here.
    ...(config.moneyMovement.kind === "stripe" && config.paymentProcessor.kind === "stripe"
      ? { stripe: { secretKey: config.moneyMovement.secretKey, apiBaseUrl: config.moneyMovement.apiBaseUrl } }
      : {}),
    // The account this worker buys labels on, likewise only with a job that asks
    // EasyPost. Without one such a job stays here, on the sandbox provider.
    ...(config.postage.kind === "easypost"
      ? {
          easyPost: {
            apiKey: config.postage.apiKey,
            apiBaseUrl: config.postage.apiBaseUrl,
            mode: config.postage.mode,
          },
        }
      : {}),
    // The account this worker embeds search texts with, likewise only with the job that
    // asks Voyage. While this worker embeds none itself, no host does.
    ...(voyage ? { voyage } : {}),
    // What this worker's Google Shopping schedules queue, only with a job that queues it.
    // While this worker schedules neither, no host does.
    ...(googleShopping ? { googleShopping } : {}),
    // The merchant account this worker syncs with and how far it may go, only with a lane that
    // asks Google. A dry run is given nothing to send with.
    ...(googleMerchant ? { googleMerchant } : {}),
    // How this worker sends email; the host is told only with a job that sends
    // notifications. Without it such a job stays here.
    ...(email ? { email } : {}),
    // The bucket this worker keeps Catalog's pictures in; the host is told only with the lane that
    // promotes the providers' records. Without it that lane stays here.
    ...(catalogPictures ? { catalogPictures } : {}),
    // The binding this worker's own evidence cleanup runs under and the bucket it deletes from; the
    // host is told only with the job that takes its place. Without them that job stays here.
    ...(evidence ? { evidence } : {}),
    // This worker's application at eBay and the keys of sellers' credentials, or that it has none;
    // the host is told only with a job that works with sellers' eBay accounts.
    ebay: { application: config.ebayOAuthConfiguration, keyring: config.channelCredentialKeyring },
    // Whether this worker's own Settlement holds added funds as Prepaid Balance; the host is told
    // only with the job that settles wallet fundings.
    prepaidBalance: createSettlementPrepaidBalanceSwitch().acceptsFunding(),
    // What sellers may do with the eBay listings they have, as this worker's own Channels is told;
    // the host is told each only with the job that works by it.
    ebayListings: {
      labels: config.ebayListingLabelsEnabled,
      stock: config.ebayListingStockEnabled,
      photos: config.ebayListingPhotosEnabled,
    },
    // The bucket this worker keeps the photos of listings in; the host is told only with the job that
    // brings those of eBay listings, while sellers may ask for them. Without it that job stays here.
    ...(listingPictures ? { listingPictures } : {}),
    // While this worker refuses the zero-tax quote, so must whoever turns accepted
    // offers into orders: a group whose runner knows only that quote stays here.
    zeroTaxOrders: hostPorts.taxQuoteResolver === undefined,
  };
}

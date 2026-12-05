import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  ownerPredicateKey,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { DeploymentEnvironment } from "@chase-sets/platform-runtime/config-schema";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { RateLimitRuleResolver } from "@chase-sets/http/rate-limit";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import { createPolicyRuntime, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import type { InventoryCurrentItemAuthority, InventoryItemGradedCardAuthority, ListingPhotoStorage } from "./index";
import { createMarketplaceCommercialTermsResolver, type CommercialTermsResolver } from "../../api";
import { createMarketplaceListingRuntime } from "../../features/listings/api/runtime";
import type { ListingTargetAuthority } from "../../features/listings/api/target-contracts";
import {
  createInventoryDraftListingConsumer,
  type InventoryDraftListingConsumer,
} from "../../features/listings/api/inventory-draft-consumer";
import { createMarketplaceOfferRuntime } from "../../features/offers/api/runtime";
import { createMarketplaceReportRuntime } from "../../features/reports/api/runtime";
import { createReviewRuntime } from "../../features/reviews/api/runtime";
import { createReviewOpportunityPublication } from "../../features/reviews/integrations/opportunity-publication/publication";
import { createSellerMetricsRuntime } from "../../features/seller-metrics/api/runtime";
import { createListingEvidencePolicyRuntime } from "../../features/listing-evidence-policy/api/runtime";
import type { SellerAttentionSource } from "@chase-sets/seller-attention-queue";
import { createSellerAttentionQueueRuntime } from "../../features/seller-desk/read-model/runtime";
import { createListingActionAttentionSourceFromReadModel } from "../../features/listings/read-model/seller-attention-source";
import { createOfferResponseAttentionSourceFromReadModel } from "../../features/offers/read-model/seller-attention-source";
import { createMarketplaceChannelInboundClampRuntime } from "../../features/channel-inbound-clamp/api/runtime";
import { createBuyerOfferPolicyRuntime } from "../../features/offer-policy/api/runtime";
import { createOfferPaymentAuthorization } from "../../features/offer-payment-authorization/api/runtime";
import { buyerInstrumentHandoff } from "../../features/offer-payment-authorization/integrations/payments/reconcile";
import { createMarketplaceMutationLookup } from "../../features/mutation-recovery/api/lookup";
import type { ManagedOfferPricing } from "../../features/offers/api/managed-authority";
import type { MarketplaceOfferLifecycleAdmission } from "../../features/offers/api/lifecycle-admission";
import { createManagedOfferWork } from "../../features/offers/integrations/managed-work";
import { buildManagedOfferProjectionHandlers } from "../../features/offers/read-model/managed-projection";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";

export type MarketplaceServiceOptions = Readonly<{
  deploymentEnvironment?: DeploymentEnvironment;
  listingTargetAuthority?: ListingTargetAuthority;
  /** Absent keeps Listing creation from an Inventory snapshot closed. */
  inventoryItemGradedCardAuthority?: InventoryItemGradedCardAuthority;
  /** Absent keeps Listing creation from an Inventory snapshot through `POST /listings` closed. */
  inventoryCurrentItemAuthority?: InventoryCurrentItemAuthority;
  managedOfferPricing?: ManagedOfferPricing;
  offerLifecycleAdmission?: MarketplaceOfferLifecycleAdmission;
  commercialTermsResolver?: CommercialTermsResolver;
  listingPhotoStorage?: ListingPhotoStorage;
  rateLimitPolicyResolver?: RateLimitRuleResolver;
  /** Post-delivery review nudges (m108) ride this outbox. */
  notificationOutbox?: NotificationOutbox;
  sellerAttentionSources?: readonly SellerAttentionSource[];
}>;

export type MarketplaceServices = Readonly<{
  mutationRecovery: ReturnType<typeof createMarketplaceMutationLookup>;
  inventoryDraftListingConsumer: InventoryDraftListingConsumer;
  reviewOpportunityPublication: ReturnType<typeof createReviewOpportunityPublication>;
  managedOfferWork: ReturnType<typeof createManagedOfferWork>;
  listings: ReturnType<typeof createMarketplaceListingRuntime>;
  offers: ReturnType<typeof createMarketplaceOfferRuntime>;
  buyerOfferPolicies: ReturnType<typeof createBuyerOfferPolicyRuntime>;
  offerPaymentAuthorization: ReturnType<typeof createOfferPaymentAuthorization>;
  recordBuyerInstrumentHandoff: ReturnType<typeof buyerInstrumentHandoff>;
  reports: ReturnType<typeof createMarketplaceReportRuntime>;
  reviews: ReturnType<typeof createReviewRuntime>;
  sellerMetrics: ReturnType<typeof createSellerMetricsRuntime>;
  listingEvidencePolicies: ReturnType<typeof createListingEvidencePolicyRuntime>;
  /** The shared platform-policy runtime for Marketplace's policy documents and consent activation. */
  policies: PolicyRuntime;
  deploymentEnvironment?: DeploymentEnvironment;
  projectors: readonly ProjectionHandlerSet[];
  commercialTermsResolver: CommercialTermsResolver;
  rateLimitPolicyResolver?: RateLimitRuleResolver;
  notificationOutbox: NotificationOutbox;
  pool: PgTransactionalPool;
  db: PgQueryable;
  sellerAttentionQueue: ReturnType<typeof createSellerAttentionQueueRuntime>;
  channelInboundClamp: ReturnType<typeof createMarketplaceChannelInboundClampRuntime>;
}>;

function isObject(value: unknown): value is object {
  return value !== null && typeof value === "object";
}

export function readMarketplaceInventoryDraftListingConsumer(
  services: unknown,
): MarketplaceServices["inventoryDraftListingConsumer"] | undefined {
  if (!isObject(services) || !("inventoryDraftListingConsumer" in services)) return undefined;
  const consumer = services.inventoryDraftListingConsumer;
  return isInventoryDraftListingConsumer(consumer) ? consumer : undefined;
}

function isInventoryDraftListingConsumer(
  value: unknown,
): value is MarketplaceServices["inventoryDraftListingConsumer"] {
  return (
    isObject(value) &&
    "accept" in value &&
    typeof value.accept === "function" &&
    "readReceipt" in value &&
    typeof value.readReceipt === "function"
  );
}

type OfferAcceptanceTerms = Pick<MarketplaceServices["offers"], "previewOfferAcceptanceTerms">;

export function readMarketplaceOfferAcceptanceTerms(services: unknown): OfferAcceptanceTerms | undefined {
  if (!isObject(services) || !("offers" in services)) return undefined;
  const offers = services.offers;
  return hasOfferAcceptanceTerms(offers) ? offers : undefined;
}

function hasOfferAcceptanceTerms(value: unknown): value is OfferAcceptanceTerms {
  return (
    isObject(value) && "previewOfferAcceptanceTerms" in value && typeof value.previewOfferAcceptanceTerms === "function"
  );
}

type ChannelInboundClampSource = Pick<MarketplaceServices, "channelInboundClamp">;

export function readMarketplaceChannelInboundClampSource(services: unknown): ChannelInboundClampSource | undefined {
  return hasChannelInboundClamp(services) ? services : undefined;
}

function hasChannelInboundClamp(services: unknown): services is ChannelInboundClampSource {
  if (!isObject(services) || !("channelInboundClamp" in services)) return false;
  const clamp = services.channelInboundClamp;
  return (
    isObject(clamp) &&
    "engage" in clamp &&
    typeof clamp.engage === "function" &&
    "recover" in clamp &&
    typeof clamp.recover === "function"
  );
}

const listingPredicateEvents = new Set([
  "marketplace.listing.created",
  "marketplace.listing.price-updated",
  "marketplace.listing.quantity-cap-updated",
  "marketplace.listing.published",
  "marketplace.listing.paused",
  "marketplace.listing.auto-unlisted",
  "marketplace.listing.operator-unlisted",
  "marketplace.listing.withdrawn",
  "marketplace.listing.channel-activated",
]);

export function createMarketplaceServices(
  pool: PgTransactionalPool,
  options: MarketplaceServiceOptions = {},
): MarketplaceServices {
  const eventStore = createPostgresEventStore({
    pool,
    ownerPredicates: {
      consumerPool: pool,
      keys: (inputs) =>
        inputs.flatMap(({ streamId, events }) =>
          streamId.startsWith("marketplace.listing-") &&
          events.some((event) => listingPredicateEvents.has(event.eventType))
            ? [ownerPredicateKey("repricing-listing", streamId.slice("marketplace.listing-".length))]
            : [],
        ),
    },
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "marketplace" }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const commercialTermsResolver = options.commercialTermsResolver ?? createMarketplaceCommercialTermsResolver(db);
  const notificationOutbox = options.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const policies = createPolicyRuntime({ eventStore, db, commitSourceContextName: "marketplace" });
  const listingEvidencePolicies = createListingEvidencePolicyRuntime({ db, policies });
  const deps = {
    ...(options.listingTargetAuthority ? { listingTargetAuthority: options.listingTargetAuthority } : {}),
    ...(options.inventoryItemGradedCardAuthority
      ? { inventoryItemGradedCardAuthority: options.inventoryItemGradedCardAuthority }
      : {}),
    ...(options.inventoryCurrentItemAuthority
      ? { inventoryCurrentItemAuthority: options.inventoryCurrentItemAuthority }
      : {}),
    eventStore,
    checkpointStore,
    db,
    commercialTermsResolver,
    policies,
    listingEvidencePolicyEvaluator: listingEvidencePolicies,
    ...(options.managedOfferPricing ? { managedOfferPricing: options.managedOfferPricing } : {}),
    ...(options.offerLifecycleAdmission ? { offerLifecycleAdmission: options.offerLifecycleAdmission } : {}),
    ...(options.listingPhotoStorage ? { listingPhotoStorage: options.listingPhotoStorage } : {}),
  } as const;
  const listings = createMarketplaceListingRuntime(deps);
  const offers = createMarketplaceOfferRuntime(deps);
  const managedOfferWork = createManagedOfferWork({ eventStore, db, offers });
  const buyerOfferPolicies = createBuyerOfferPolicyRuntime({
    eventStore,
    db,
    ...(options.managedOfferPricing
      ? {
          managedOfferPricing: options.managedOfferPricing,
          enforcement: {
            assertInstalled() {
              if (!eventStore.appendToStreams) throw new Error("Managed Offer atomic enforcement is unavailable.");
            },
          },
        }
      : {}),
  });
  const reports = createMarketplaceReportRuntime({
    eventStore,
    db,
    policies,
  });
  const reviews = createReviewRuntime({
    eventStore,
    checkpointStore,
    db,
    notificationOutbox,
  });
  const sellerMetrics = createSellerMetricsRuntime({ db, policies });
  const sellerAttentionQueue = createSellerAttentionQueueRuntime([
    ...(options.sellerAttentionSources ?? []),
    createOfferResponseAttentionSourceFromReadModel(db),
    createListingActionAttentionSourceFromReadModel(db),
  ]);
  const channelInboundClamp = createMarketplaceChannelInboundClampRuntime(pool, listings);
  return {
    mutationRecovery: createMarketplaceMutationLookup(eventStore),
    inventoryDraftListingConsumer: createInventoryDraftListingConsumer({
      pool,
      eventStore,
      createListings: (db, eventStore) => createMarketplaceListingRuntime({ ...deps, db, eventStore }),
    }),
    managedOfferWork,
    listings,
    offers,
    buyerOfferPolicies,
    offerPaymentAuthorization: createOfferPaymentAuthorization({ eventStore, db }),
    recordBuyerInstrumentHandoff: buyerInstrumentHandoff(eventStore),
    reports,
    reviews,
    reviewOpportunityPublication: createReviewOpportunityPublication({ pool, eventStore }),
    sellerMetrics,
    listingEvidencePolicies,
    policies,
    deploymentEnvironment: options.deploymentEnvironment,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "marketplace-managed-offer-projection",
        handlers: buildManagedOfferProjectionHandlers(db),
      }),
      ...listings.projectors,
      ...offers.projectors,
      ...buyerOfferPolicies.projectors,
      ...reviews.projectors,
      ...policies.projectors,
    ],
    commercialTermsResolver,
    rateLimitPolicyResolver: options.rateLimitPolicyResolver,
    notificationOutbox,
    pool,
    db,
    sellerAttentionQueue,
    channelInboundClamp,
  };
}

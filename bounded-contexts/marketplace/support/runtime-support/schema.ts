import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres";
import { notificationOutboxSchemaSql } from "@chase-sets/notification-outbox";
import { realtimeOutboxSchemaSql } from "@chase-sets/platform-runtime/realtime";
import { platformPolicySchemaSql } from "@chase-sets/platform-policy/schema";
import { marketplaceListingSchemaSql } from "../../features/listings/read-model/schema";
import { marketplaceCatalogPictureSchemaSql } from "../../features/listings/integrations/catalog/catalog-picture";
import { marketplaceSupplyProjectionSchemaSql } from "../../features/listings/integrations/supply/supply-schema";
import { marketplaceListingQuantitySchemaSql } from "../../features/listings/integrations/supply/listing-quantity-schema";
import { marketplaceOfferSchemaSql } from "../../features/offers/read-model/schema";
import { marketplaceReviewSourceProjectionSchemaSql } from "../../features/reviews/integrations/source/source-schema";
import { reviewSchemaSql } from "../../features/reviews/read-model/schema";
import {
  reviewOpportunityPublicationSchemaSql,
  reviewOpportunityPublicationTriggersSql,
} from "../../features/reviews/integrations/opportunity-publication/schema";
import { marketplaceSellerMetricsPaymentDisputeSchemaSql } from "../../features/seller-metrics/integrations/source/payment-dispute-source";
import { marketplaceSellerMetricsSourceSchemaSql } from "../../features/seller-metrics/integrations/source/source-schema";
import { marketplaceSellerMetricsSummarySchemaSql } from "../../features/seller-metrics/read-model/schema";
import { marketplaceChannelInboundClampSchemaSql } from "../../features/channel-inbound-clamp/read-model/schema";
import { marketplaceBuyerOfferPolicySchemaSql } from "../../features/offer-policy/read-model/schema";
import { offerPaymentAuthorizationSchemaSql } from "../../features/offer-payment-authorization/read-model/schema";
import { marketplaceUnlistedStockSchemaSql } from "../../features/unlisted-stock/read-model/schema";
import { marketplaceManagedOfferSchemaSql } from "../../features/offers/read-model/managed-schema";

export const marketplaceSchemaSql = [
  eventCorePostgresSchemaSql,
  // Post-delivery review nudges (m108) ride the shared notification
  // outbox, owned locally by this context like discovery's product-alert
  // notifications -- see infrastructure/notification-outbox.
  notificationOutboxSchemaSql,
  marketplaceSupplyProjectionSchemaSql,
  marketplaceCatalogPictureSchemaSql,
  marketplaceListingSchemaSql,
  marketplaceListingQuantitySchemaSql,
  marketplaceUnlistedStockSchemaSql,
  marketplaceOfferSchemaSql,
  marketplaceBuyerOfferPolicySchemaSql,
  offerPaymentAuthorizationSchemaSql,
  marketplaceManagedOfferSchemaSql,
  marketplaceReviewSourceProjectionSchemaSql,
  reviewSchemaSql,
  reviewOpportunityPublicationSchemaSql,
  reviewOpportunityPublicationTriggersSql,
  marketplaceSellerMetricsSourceSchemaSql,
  marketplaceSellerMetricsPaymentDisputeSchemaSql,
  marketplaceSellerMetricsSummarySchemaSql,
  marketplaceChannelInboundClampSchemaSql,
  realtimeOutboxSchemaSql,
  // Adopts the shared platform-policy machinery (see infrastructure/platform-policy)
  // for the listing-gate policy -- see ../../features/listings/domain/listing-gate-policy.
  platformPolicySchemaSql,
].join("\n\n");

import { checkoutCatalogPictureSchemaSql } from "../../features/cart/integrations/catalog/catalog-picture";
import {
  checkoutCatalogProjectionSchemaMigrations,
  checkoutCatalogProjectionSchemaSql,
} from "../../features/cart/integrations/catalog/catalog-schema";
import {
  checkoutSellerAccountsSchemaMigrations,
  checkoutSellerAccountsSchemaSql,
} from "../../features/cart/integrations/identity/identity-schema";
import { checkoutInventorySupplySchemaSql } from "../../features/cart/integrations/inventory/inventory-schema";
import {
  checkoutMarketplaceSellerOptionsSchemaMigrations,
  checkoutMarketplaceSellerOptionsSchemaSql,
} from "../../features/cart/integrations/marketplace/marketplace-schema";
import {
  checkoutSellerAccountReviewsSchemaMigrations,
  checkoutSellerAccountReviewsSchemaSql,
} from "../../features/cart/integrations/reputation/reputation-schema";
import { checkoutCartSchemaMigrations, checkoutCartSchemaSql } from "../../features/cart/read-model/schema";
import { checkoutBuyerOfferStandingSchemaSql } from "../../features/sell-list/integrations/marketplace/offer-standing";
import {
  checkoutSellListSchemaMigrations,
  checkoutSellListSchemaSql,
} from "../../features/sell-list/read-model/schema";
import { checkoutPaymentAffordanceSchemaSql } from "../../features/sessions/integrations/payments/payment-affordance-schema";
import {
  checkoutPaymentSummarySchemaMigrations,
  checkoutPaymentSummarySchemaSql,
} from "../../features/sessions/integrations/payments/payment-summary-schema";
import {
  checkoutSessionRetainedSchemaSql,
  checkoutSessionSchemaMigrations,
  checkoutSessionSchemaSql,
} from "../../features/sessions/read-model/schema";

export const checkoutSchemaSql = [
  checkoutCatalogProjectionSchemaSql,
  checkoutCatalogPictureSchemaSql,
  checkoutMarketplaceSellerOptionsSchemaSql,
  checkoutInventorySupplySchemaSql,
  checkoutSellerAccountsSchemaSql,
  checkoutSellerAccountReviewsSchemaSql,
  checkoutCartSchemaSql,
  checkoutSellListSchemaSql,
  checkoutBuyerOfferStandingSchemaSql,
  checkoutPaymentAffordanceSchemaSql,
  checkoutPaymentSummarySchemaSql,
  checkoutSessionSchemaSql,
  checkoutSessionRetainedSchemaSql,
].join("\n");

export const checkoutSchemaMigrations = [
  ...checkoutSellerAccountsSchemaMigrations,
  ...checkoutCartSchemaMigrations,
  ...checkoutMarketplaceSellerOptionsSchemaMigrations,
  ...checkoutSessionSchemaMigrations,
  ...checkoutSellerAccountReviewsSchemaMigrations,
  ...checkoutPaymentSummarySchemaMigrations,
  ...checkoutSellListSchemaMigrations,
  ...checkoutCatalogProjectionSchemaMigrations,
] as const;

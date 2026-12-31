import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres";
import { notificationOutboxSchemaSql } from "@chase-sets/notification-outbox";
import {
  fulfillmentSourceProjectionSchemaSql,
  fulfillmentSourceSchemaMigrations,
} from "../../features/shipments/integrations/source/source-schema";
import { fulfillmentPaymentDisputeSourceSchemaSql } from "../../features/shipments/integrations/source/payment-dispute-source";
import { fulfillmentSupportReturnSourceSchemaSql } from "../../features/return-shipments/integrations/support/support-source-schema";
import {
  fulfillmentShipmentSchemaMigrations,
  fulfillmentShipmentSchemaSql,
} from "../../features/shipments/read-model/schema";
import {
  fulfillmentReturnShipmentSchemaMigrations,
  fulfillmentReturnShipmentSchemaSql,
} from "../../features/return-shipments/read-model/schema";
import {
  channelPackageSchemaMigrations,
  channelPackageSchemaSql,
} from "../../features/channel-fulfillment/read-model/package-schema";
import {
  channelShipToCorrectionSchemaMigrations,
  channelShipToCorrectionSchemaSql,
} from "../../features/channel-fulfillment/read-model/ship-to-corrections";

export const fulfillmentSchemaSql = [
  eventCorePostgresSchemaSql,
  notificationOutboxSchemaSql,
  fulfillmentSourceProjectionSchemaSql,
  fulfillmentPaymentDisputeSourceSchemaSql,
  fulfillmentSupportReturnSourceSchemaSql,
  fulfillmentShipmentSchemaSql,
  fulfillmentReturnShipmentSchemaSql,
  channelPackageSchemaSql,
  channelShipToCorrectionSchemaSql,
].join("\n\n");

export const fulfillmentSchemaMigrations = [
  ...fulfillmentSourceSchemaMigrations,
  ...fulfillmentShipmentSchemaMigrations,
  ...fulfillmentReturnShipmentSchemaMigrations,
  ...channelPackageSchemaMigrations,
  ...channelShipToCorrectionSchemaMigrations,
] as const;

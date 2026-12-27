import type { BcRetentionExemption, BcRetentionSweep } from "@chase-sets/bounded-context-module";
import { shipToCorrectionExpirySql } from "../../features/channel-fulfillment/read-model/ship-to-corrections";

export const fulfillmentRetentionSweeps: readonly BcRetentionSweep[] = [
  {
    name: "postage-provider-events",
    tableName: "fulfillment_postage_provider_events",
    predicateSql: "candidate.received_at < now() - interval '90 days'",
    orderBySql: "candidate.received_at ASC",
    intervalMs: 6 * 60 * 60 * 1_000,
    batchLimit: 500,
  },
  {
    name: "return-shipment-provider-events",
    tableName: "fulfillment_return_shipment_provider_events",
    predicateSql: "candidate.received_at < now() - interval '90 days'",
    orderBySql: "candidate.received_at ASC",
    intervalMs: 6 * 60 * 60 * 1_000,
    batchLimit: 500,
  },
  {
    // A seller's corrected ship-to address is a buyer's name and address. It is deleted when the
    // marketplace address it corrects is, 90 days after that address was received, and once the
    // seller's account is closed. It runs hourly, as the sweep of the marketplace address does.
    name: "channel-ship-to-corrections",
    tableName: "fulfillment_channel_ship_to_corrections",
    predicateSql: shipToCorrectionExpirySql,
    orderBySql: "candidate.original_received_at ASC, candidate.record_id ASC",
    intervalMs: 60 * 60 * 1_000,
    batchLimit: 500,
  },
];

export const fulfillmentRetentionExemptions: readonly BcRetentionExemption[] = [
  {
    tableName: "fulfillment_postage_label_operations",
    owner: "fulfillment",
    reason: "Postage purchase/void operation history is reconciliation evidence and requires an archive decision.",
  },
  {
    tableName: "fulfillment_shipment_tenant_resolutions",
    owner: "fulfillment",
    reason: "Shipment tenant bindings and quarantine decisions are permanent fail-closed authority evidence.",
  },
  {
    tableName: "fulfillment_channel_fulfillment_record_tenant_resolutions",
    owner: "fulfillment",
    reason:
      "Channel Fulfillment Record tenant bindings and quarantine decisions are permanent fail-closed authority evidence.",
  },
  {
    tableName: "fulfillment_return_shipment_label_operations",
    owner: "fulfillment",
    reason:
      "Return-label purchase/void operation history is reconciliation evidence for Settlement and requires an archive decision.",
  },
  {
    tableName: "fulfillment_support_return_label_work",
    owner: "fulfillment",
    reason:
      "At most two small rows per support case, without names or addresses. A rebuild must find them so that the carrier is asked nothing again.",
  },
];

import type { Subject } from "./bench";
import { carrierKey, reportSecret } from "./carrier";
import { seedFulfillment } from "./fulfillment-fixtures";

export const fulfillment: Subject = {
  context: "fulfillment",
  prefix: "marketplace",
  // What it follows: a TypeScript host asks them how far they are. It counts what is to ship only beside Catalog.
  others: ["catalog", "channels", "inventory", "ordering", "payments", "settlement"],
  grants: {
    fulfillment: [
      `SELECT ON fulfillment_shipment_pages, fulfillment_shipment_line_pages, fulfillment_shipment_exception_pages,
        fulfillment_shipment_conflict_pages, fulfillment_order_source_lines, fulfillment_account_pages,
        fulfillment_return_shipment_operator_pages, fulfillment_unidentified_return_package_pages,
        fulfillment_channel_package_pages`,
      `SELECT ON fulfillment_label_address_override_audit_pages, fulfillment_postage_label_operations,
        fulfillment_postage_provider_events, fulfillment_shipment_tenant_resolutions,
        fulfillment_payment_fraud_review_holds, fulfillment_payment_dispute_holds,
        fulfillment_channel_fulfillment_record_tenant_resolutions`,
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_store_streams, event_subscription_checkpoints`,
      // For what a seller changes.
      "INSERT ON event_store_events",
      // What is asked of the carrier for a label. It is held too until its package left.
      "INSERT, UPDATE ON fulfillment_postage_label_operations",
      "INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      // For where a channel's order ships.
      "SELECT, INSERT, UPDATE ON fulfillment_channel_ship_to_corrections",
    ],
    // For the postage policy in force.
    ordering: ["SELECT ON ordering_postage_policy_pages"],
    // For who is an operator.
    identity: ["SELECT ON event_store_events"],
    // For the money held for a label that is not bought after all.
    settlement: [
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // For when added money can be spent.
    payments: ["SELECT ON platform_policy_documents, payments_wallet_funding_creation_reservations"],
    // For what a seller still has to ship or to pick, and where to.
    channels: [
      "SELECT ON channel_fulfillment_orders, channels_connection_facts, channel_order_lines, channels_ebay_order_lines",
      "SELECT ON channel_connections, channel_fulfillment_observations, channel_connector_inbound_payloads",
    ],
    // For the cards a seller picks, and where they are.
    catalog: [
      `SELECT ON catalog_items, catalog_resolved_product_measures, catalog_dimensions, catalog_dimension_options,
        catalog_external_product_references, catalog_external_catalog_item_references, catalog_source_observations,
        catalog_reference_records, catalog_reference_record_aliases`,
    ],
    inventory: ["SELECT ON inventory_channel_sku_links, inventory_storage_locations"],
  },
  seed: seedFulfillment,
};

/** The same with a carrier to buy labels from. */
export const fulfillmentLabels: Subject = {
  ...fulfillment,
  carrier: "test",
  seed: async (urls) => {
    const { callers, secrets } = await seedFulfillment(urls);
    return { callers, secrets: [...secrets, carrierKey] };
  },
};

/** The same with what the carrier reports, which says how a parcel, a refund or a return goes on. */
export const fulfillmentHears: Subject = {
  ...fulfillmentLabels,
  grants: {
    ...fulfillment.grants,
    fulfillment: [
      ...(fulfillment.grants.fulfillment ?? []),
      "INSERT, UPDATE ON fulfillment_postage_provider_events",
      "SELECT, INSERT, UPDATE ON fulfillment_return_shipment_provider_events",
      "UPDATE ON fulfillment_shipment_tenant_resolutions",
    ],
  },
  seed: async (urls) => {
    const { callers, secrets } = await seedFulfillment(urls);
    return { callers, secrets: [...secrets, carrierKey, reportSecret] };
  },
};

/** The same with an account that buys real labels, whose money is held in the seller's wallet. */
export const fulfillmentPostage: Subject = { ...fulfillmentLabels, carrier: "production" };

/** The same where that account also sells labels for channel orders. */
export const fulfillmentLive: Subject = { ...fulfillmentPostage, sellsLive: true };

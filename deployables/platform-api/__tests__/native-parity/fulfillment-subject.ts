import type { Subject } from "./bench";
import { seedFulfillment } from "./fulfillment-fixtures";

export const fulfillment: Subject = {
  context: "fulfillment",
  prefix: "marketplace",
  // What it follows: a TypeScript host asks them how far they are.
  others: ["channels", "ordering", "payments"],
  grants: {
    fulfillment: [
      `SELECT ON fulfillment_shipment_pages, fulfillment_shipment_line_pages, fulfillment_shipment_exception_pages,
        fulfillment_shipment_conflict_pages, fulfillment_order_source_lines, fulfillment_account_pages,
        fulfillment_return_shipment_operator_pages, fulfillment_unidentified_return_package_pages`,
      `SELECT ON fulfillment_label_address_override_audit_pages, fulfillment_postage_label_operations,
        fulfillment_postage_provider_events, fulfillment_shipment_tenant_resolutions,
        fulfillment_payment_fraud_review_holds`,
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_store_streams, event_subscription_checkpoints`,
      // For what a seller changes.
      "INSERT ON event_store_events",
      "INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    // For the postage policy in force.
    ordering: ["SELECT ON ordering_postage_policy_pages"],
  },
  seed: seedFulfillment,
};

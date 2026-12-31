import type { Subject } from "./bench";
import { seedPlatformOperations } from "./platform-operations-fixtures";

export const platformOperations: Subject = {
  context: "platform-operations",
  prefix: "",
  // What it follows: a TypeScript host asks them how far they are.
  others: ["commercial-terms", "marketplace", "payments", "ordering", "inventory", "fulfillment"],
  grants: {
    "platform-operations": [
      `SELECT ON platform_policy_documents, platform_policy_document_history,
        platform_operations_reported_content_queue_pages,
        platform_operations_risk_alert_queue_pages, experience_platform_feedback_pages,
        experience_platform_feedback_prompt_pages, platform_operations_commercial_terms_attention_pages,
        platform_operations_gmv_reconciliation_runs, platform_operations_public_doc_review_queue_pages,
        support_request_pages, support_order_affected_line_amounts, support_order_refund_payments,
        support_order_refund_sources, support_order_sources, support_payment_dispute_sources,
        support_return_label_sources, support_shipment_sources`,
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_applications, event_subscription_checkpoints`,
    ],
  },
  seed: seedPlatformOperations,
};

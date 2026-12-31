import type { Subject } from "./bench";
import { seedCustomerFeedback } from "./customer-feedback-fixtures";

export const customerFeedback: Subject = {
  context: "customer-feedback",
  // What it follows: a TypeScript host asks them how far they are.
  others: ["discovery", "fulfillment", "payments", "settlement", "marketplace", "inventory", "notifications"],
  grants: {
    "customer-feedback": [
      `SELECT ON customer_feedback_csat_invitations, customer_feedback_csat_analytics_facts,
        customer_feedback_feedback_cases, customer_feedback_case_attention, customer_feedback_attention_digest_runs`,
      "SELECT ON platform_policy_documents",
      "SELECT, INSERT, UPDATE ON customer_feedback_csat_export_audits",
      "SELECT, INSERT ON customer_feedback_csat_export_artifacts",
      "SELECT, INSERT ON customer_feedback_privacy_audit",
      "SELECT ON customer_feedback_response_privacy_audit",
      "SELECT, INSERT, UPDATE ON customer_feedback_retention_runs",
      "SELECT, INSERT, UPDATE, DELETE ON customer_feedback_retention_leases",
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_checkpoints, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
    ],
  },
  seed: seedCustomerFeedback,
};

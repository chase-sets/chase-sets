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
      `SELECT ON event_projection_blocked_streams, event_projection_checkpoints, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
    ],
  },
  seed: seedCustomerFeedback,
};

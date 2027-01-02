import type { Subject } from "./bench";
import { seedPayments } from "./payments-fixtures";

export const payments: Subject = {
  context: "payments",
  prefix: "marketplace",
  // What it follows, and where the checkout fee is set.
  others: ["ordering", "fulfillment", "settlement", "commercial-terms"],
  grants: {
    payments: [
      `SELECT ON payments_payment_pages, payments_payment_creation_reservations, payments_provider_operations,
        payments_provider_idempotency_keys, payments_provider_webhook_events`,
      "SELECT ON payments_order_inputs, payments_saved_checkout_instruments, payments_wallet_funding_pages",
      "SELECT ON payments_wallet_funding_creation_reservations, platform_policy_documents",
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_store_events, event_subscription_applications, event_subscription_checkpoints`,
      // Choosing the method an account pays with.
      "UPDATE ON payments_saved_checkout_instruments",
      "SELECT, INSERT ON payments_saved_checkout_instrument_audit",
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    "commercial-terms": ["SELECT ON platform_policy_documents"],
    identity: [
      "SELECT ON identity_accounts, identity_consents, identity_consent_current_states, event_store_events",
      // What was agreed to is waited for there.
      `SELECT ON event_projection_blocked_streams, event_projection_group_generations,
        event_projection_group_revisions, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_applications, event_subscription_checkpoints`,
    ],
    settlement: ["SELECT ON settlement_wallet_pages, settlement_wallet_spend_holds, event_store_events"],
  },
  seed: seedPayments,
};

import type { Subject } from "./bench";
import { seedSettlement } from "./settlement-fixtures";

export const settlement: Subject = {
  context: "settlement",
  // A read may wait for the events of the first and not for those of the second.
  others: ["payments", "fulfillment", "marketplace", "inventory"],
  projections: ["platform-policy-document-projection", "settlement-wallet-projection"],
  grants: {
    identity: [
      `SELECT ON identity_user_memberships, event_store_events, event_projection_group_generations,
        event_projection_blocked_streams, event_projection_recovery_markers, event_subscription_checkpoints,
        event_subscription_applications`,
    ],
    settlement: [
      `SELECT ON settlement_wallet_pages, settlement_ledger_entry_pages, settlement_wallet_adjustment_pages,
        settlement_wallet_spend_holds, settlement_support_holds, settlement_support_hold_releases,
        settlement_support_hold_operator_releases`,
      `SELECT ON settlement_payout_pages, settlement_payout_readiness_pages, settlement_provider_idempotency_keys,
        settlement_provider_operations, settlement_reconciliation_runs, settlement_payout_reconciliation_jobs`,
      `INSERT ON settlement_payout_reconciliation_jobs, settlement_payout_reconciliation_job_events,
        settlement_payout_reconciliation_work_units`,
      "SELECT ON settlement_payout_reconciliation_job_events, settlement_payout_reconciliation_work_units",
      "SELECT, UPDATE ON settlement_wallet_funding_kept_facts",
      "SELECT ON settlement_wallet_prepaid_items",
      "SELECT, INSERT ON settlement_wallet_funding_kept_fact_actions",
      "USAGE ON SEQUENCE settlement_wallet_funding_kept_fact_actions_action_sequence_seq",
      "SELECT ON platform_policy_documents, platform_policy_document_history",
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
    ],
    // What the second and the third say is when added money can be spent.
    payments: [
      `SELECT ON payments_wallet_funding_pages, payments_wallet_funding_creation_reservations,
        platform_policy_documents`,
    ],
  },
  seed: seedSettlement,
  hasStreams: true,
};

import type { Subject } from "./bench";
import { seedCommercialTerms } from "./commercial-terms-fixtures";

export const commercialTerms: Subject = {
  context: "commercial-terms",
  // It follows Identity alone, which is always there.
  others: [],
  grants: {
    "commercial-terms": [
      "SELECT ON platform_policy_documents, platform_policy_document_history, commercial_terms_account_pages",
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events, event_projection_recovery_markers,
        event_subscription_checkpoints`,
    ],
  },
  seed: seedCommercialTerms,
};

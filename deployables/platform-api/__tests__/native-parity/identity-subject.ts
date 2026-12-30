import type { Subject } from "./bench";
import { seedIdentity } from "./identity-fixtures";

export const identity: Subject = {
  context: "identity",
  // What it follows, besides Platform Operations, which every context needs.
  others: ["marketplace"],
  grants: {
    identity: [
      `SELECT ON identity_accounts, identity_api_keys, identity_consent_current_states, identity_consents, identity_founder_claims,
        identity_invitations, identity_memberships, identity_shipping_addresses, identity_user_preferences, identity_users,
        event_store_events`,
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_applications, event_subscription_checkpoints`,
      "SELECT, UPDATE ON event_projection_group_generations, event_projection_group_revisions",
      "SELECT, INSERT ON identity_account_profile_report_attempts",
    ],
  },
  seed: seedIdentity,
};

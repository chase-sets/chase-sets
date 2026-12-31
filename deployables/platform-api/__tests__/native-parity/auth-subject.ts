import { seedAuth } from "./auth-fixtures";
import type { Subject } from "./bench";

/** What it takes to close, at its source and where it was given, a grant that rests on a sign-in. */
const closing = [
  "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
  "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
];

export const auth: Subject = {
  context: "auth",
  // What it follows, besides Identity, which every context needs, and who is given grants of a sign-in.
  others: ["fulfillment", "marketplace", "ordering", "payments"],
  grants: {
    auth: [
      "SELECT ON identity_sessions, auth_identity_user_emails, auth_identity_account_capabilities",
      // Nothing else of a credential, and of a password only whose it is and whether it is in use.
      "SELECT (credential_id, user_id, created_at, updated_at) ON identity_passkey_credentials",
      "SELECT (user_id, set_aside_at) ON identity_password_credentials",
      "SELECT (user_id, proven_at, ended_earlier) ON auth_first_contact_proofs",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
      // What a change of a sign-in stores.
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      ...closing,
    ],
    // Which ways to sign in somebody switched off.
    identity: ["SELECT ON event_store_events"],
    marketplace: closing,
  },
  seed: seedAuth,
};

import { seedAuth } from "./auth-fixtures";
import type { Subject } from "./bench";

export const auth: Subject = {
  context: "auth",
  // What it follows, besides Identity, which every context needs.
  others: ["fulfillment", "ordering", "payments"],
  grants: {
    auth: [
      "SELECT ON identity_sessions, auth_identity_user_emails",
      // Nothing else of a credential, and of a password only whose it is and whether it is in use.
      "SELECT (credential_id, user_id, created_at, updated_at) ON identity_passkey_credentials",
      "SELECT (user_id, set_aside_at) ON identity_password_credentials",
      "SELECT (user_id, proven_at, ended_earlier) ON auth_first_contact_proofs",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
    ],
  },
  seed: seedAuth,
};

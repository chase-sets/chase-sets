import { seedAuth } from "./auth-fixtures";
import type { Subject } from "./bench";

/** What it takes to close, at its source and where it was given, a grant that rests on a sign-in. */
const closing = [
  "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
  "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
];

export const auth: Subject = {
  context: "auth",
  // What it follows, besides Identity, which every context needs, who is given grants of a sign-in, and where
  // the waitlist is.
  others: ["fulfillment", "marketplace", "ordering", "payments", "public-presence"],
  grants: {
    auth: [
      "SELECT ON identity_sessions, auth_identity_user_emails, auth_identity_account_capabilities",
      // Of a passkey what is told of it, and what a signature is checked with.
      `SELECT (credential_id, user_id, created_at, updated_at, external_credential_id, public_key, sign_count)
        ON identity_passkey_credentials`,
      `UPDATE (sign_count, credential_device_type, credential_backed_up, updated_at)
        ON identity_passkey_credentials`,
      // What removing one takes away.
      "DELETE ON identity_passkey_credentials",
      "SELECT (credential_id, user_id), DELETE ON identity_passkey_lookup",
      "SELECT, INSERT, UPDATE (consumed_at) ON identity_auth_challenges",
      // What signing in with a password compares, and what it hashes anew.
      "SELECT (credential_id, user_id, secret_hash, set_aside_at, updated_at) ON identity_password_credentials",
      // What setting and changing one stores.
      "INSERT, UPDATE (secret_hash, set_aside_at, updated_at) ON identity_password_credentials",
      "SELECT, INSERT, UPDATE ON identity_account_selection_tokens",
      "INSERT, UPDATE ON identity_session_tokens",
      "SELECT, INSERT, UPDATE, DELETE ON auth_attempt_counts",
      "UPDATE (revoked_at, updated_at) ON identity_guest_checkout_tokens",
      "SELECT (user_id, proven_at, ended_earlier) ON auth_first_contact_proofs",
      // Who asks for a link or a code, and what is kept and sent for it.
      "SELECT (phone, user_id) ON auth_identity_user_phones",
      `SELECT (invitation_id, account_id, email, role_key, status, expires_at, invited_by_user_id)
        ON auth_identity_invitations`,
      "INSERT ON identity_magic_link_tokens, identity_phone_code_tokens, notification_outbox",
      "USAGE ON SEQUENCE notification_outbox_outbox_id_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
      // What a change of a sign-in stores.
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      ...closing,
    ],
    // What Auth has recorded there of how somebody signs in.
    identity: [
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
    ],
    marketplace: closing,
    "public-presence": ["SELECT (email, admitted_wave, beta_invitation_id) ON public_presence_waitlist_signups"],
  },
  seed: seedAuth,
};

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
      // What making one stores.
      "INSERT ON identity_passkey_credentials, identity_passkey_lookup",
      "SELECT (external_credential_id) ON identity_passkey_lookup",
      "UPDATE (credential_id, user_id, label, updated_at) ON identity_passkey_lookup",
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
      // What somebody is sent to a company with, and comes back with.
      `SELECT (state_hash, provider_name, journey, return_to, admin_destination, expires_at, consumed_at, created_at),
        INSERT, UPDATE (consumed_at) ON identity_social_login_states`,
      // A checkout as a guest, who says who they are and becomes somebody.
      `INSERT, UPDATE (contact_email, contact_name, revoked_at, updated_at)
        ON identity_guest_checkout_tokens`,
      `SELECT (token_id, account_id, payment_id, email, display_name, token_hash, continuation_hash, expires_at,
        consumed_at), INSERT, UPDATE (consumed_at) ON identity_guest_checkout_claim_tokens`,
      "SELECT, INSERT, UPDATE (settled_at) ON auth_first_contact_proofs",
      // Who asks for a link or a code, and what is kept and sent for it.
      "SELECT (phone, user_id) ON auth_identity_user_phones",
      `SELECT (invitation_id, account_id, email, role_key, status, expires_at, invited_by_user_id)
        ON auth_identity_invitations`,
      "INSERT ON identity_magic_link_tokens, identity_phone_code_tokens, notification_outbox",
      // What using a link reads and writes.
      `SELECT (token_id, user_id, email, token_hash, expires_at, consumed_at, pending_registration)
        ON identity_magic_link_tokens`,
      "UPDATE (consumed_at) ON identity_magic_link_tokens",
      "USAGE ON SEQUENCE notification_outbox_outbox_id_seq",
      // How far somebody has come who accepts an invitation, for retention alone.
      "SELECT (attempt_id, terminal_at), INSERT, UPDATE (terminal_at) ON auth_invitation_acceptance_attempts",
      // What using a code reads and writes, and what a first proof ends.
      `SELECT (token_id, user_id, phone, code_hash, expires_at, consumed_at, invalidated_at, failed_attempt_count,
        delivery_code) ON identity_phone_code_tokens`,
      "UPDATE (consumed_at, invalidated_at, failed_attempt_count, delivery_code) ON identity_phone_code_tokens",
      "SELECT (user_id, revoked_at, revision) ON auth_connector_grants",
      "UPDATE (revoked_at, revision, code_hash, access_hash, refresh_hash) ON auth_connector_grants",
      "SELECT (user_id), DELETE ON identity_ucp_oauth_authorization_codes",
      // An account somebody has just made, before Auth reads of it, and whoever registered by a page.
      `INSERT ON auth_identity_accounts, auth_identity_users, auth_identity_user_emails,
        auth_identity_user_memberships`,
      `UPDATE (display_name, given_name, family_name, primary_email, status, contact_methods, auth_methods,
        password_credential_id, updated_at) ON auth_identity_users`,
      "UPDATE (contact_method_id, is_verified, updated_at) ON auth_identity_user_emails",
      `UPDATE (user_id, account_id, role_key, role_permissions, status, updated_at)
        ON auth_identity_user_memberships`,
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_checkpoints`,
      // What a change of a sign-in stores.
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      ...closing,
    ],
    // What Auth has recorded there of how somebody signs in, who registers, and which agents act no more.
    identity: [
      "SELECT, INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      "SELECT (account_id, display_name) ON identity_accounts",
      // Whoever has the address that was invited.
      "SELECT (email, user_id) ON identity_user_emails",
      "SELECT (user_id) ON identity_users",
      "SELECT, INSERT, UPDATE, DELETE ON identity_account_display_name_reservations",
      `UPDATE (status, revoked_at, revocation_reason, updated_at) ON identity_linked_platform_authorizations`,
      "SELECT (account_id, grant_id), INSERT ON identity_agent_grant_revocation_work",
      "USAGE ON SEQUENCE identity_agent_grant_revocation_work_position_seq",
      ...closing,
    ],
    marketplace: closing,
    "public-presence": ["SELECT (email, admitted_wave, beta_invitation_id) ON public_presence_waitlist_signups"],
  },
  seed: seedAuth,
};

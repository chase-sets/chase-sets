import type { Subject } from "./bench";
import { carrierKey } from "./carrier";
import { seedIdentity } from "./identity-fixtures";

/** What it takes to close, at its source and where it was given, a grant that rests on a membership. */
const closing = [
  "SELECT, INSERT ON event_configuration_store_identity, event_configuration_guard_history",
  "SELECT, INSERT, UPDATE ON event_configuration_journal_heads",
];

export const identity: Subject = {
  context: "identity",
  // What it follows, besides Platform Operations, which every context needs, and whose wallets it asks about.
  others: ["marketplace", "settlement"],
  grants: {
    identity: [
      `SELECT ON identity_accounts, identity_api_keys, identity_consent_current_states, identity_consents, identity_founder_claims,
        identity_invitations, identity_memberships, identity_shipping_addresses, identity_user_emails,
        identity_user_phones, identity_user_preferences, identity_users, event_store_events`,
      "INSERT ON event_store_events",
      "SELECT, INSERT, UPDATE ON event_store_streams",
      "USAGE ON SEQUENCE event_store_events_global_position_seq",
      `SELECT ON event_projection_blocked_streams, event_projection_poison_events,
        event_projection_recovery_markers, event_subscription_applications, event_subscription_checkpoints`,
      "SELECT, UPDATE ON event_projection_group_generations, event_projection_group_revisions",
      "SELECT, INSERT ON identity_account_profile_report_attempts",
      "SELECT, INSERT, UPDATE, DELETE ON identity_api_key_secrets",
      ...closing,
    ],
    marketplace: closing,
    settlement: ["SELECT ON event_store_events, settlement_payout_pages, settlement_wallet_funding_kept_facts"],
  },
  seed: seedIdentity,
};

/** The same with an account at the carrier, which is asked about addresses. */
export const identityAddresses: Subject = {
  ...identity,
  carrier: "test",
  seed: async (urls) => {
    const { callers, secrets } = await seedIdentity(urls);
    return { callers, secrets: [...secrets, carrierKey] };
  },
};

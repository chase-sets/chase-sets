import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

// Holds the account ID only. It outlives everything else so no later authorization can start.
export const closedEbayAccountMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261224_channels_ebay_closed_accounts",
    description: "Refuse eBay authorization for a closed Chase Sets account.",
    statements: ["CREATE TABLE IF NOT EXISTS channels_ebay_closed_accounts (account_id text PRIMARY KEY)"],
  },
];

/** Orders an authorization start or callback against closure. Take it after the attempts table lock, before any row. */
export async function lockEbayAccount(db: PgQueryable, accountId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["channels.ebay-account:" + accountId]);
}

export async function ebayAccountClosed(db: PgQueryable, accountId: string) {
  const { rows } = await db.query("SELECT 1 FROM channels_ebay_closed_accounts WHERE account_id=$1", [accountId]);
  return rows.length > 0;
}

export async function markEbayAccountClosed(db: PgQueryable, accountId: string) {
  await db.query("INSERT INTO channels_ebay_closed_accounts (account_id) VALUES ($1) ON CONFLICT DO NOTHING", [
    accountId,
  ]);
}

/** True once the closure is recorded and none of the data it removes is left. */
export async function ebayAccountCleared(db: PgQueryable, accountId: string) {
  const { rows } = await db.query<{ cleared: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM channels_ebay_closed_accounts WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_oauth_attempts WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_seller_setup WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_setup_cycles WHERE account_id=$1 AND eligibility IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_checks WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings
        WHERE account_id=$1 AND (current_connection_id IS NOT NULL OR subject_fingerprint IS NOT NULL)) AS cleared`,
    [accountId],
  );
  return rows[0]!.cleared;
}

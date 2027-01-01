import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EbayApplicationKeyAuthorityConfiguration } from "../domain/configuration";

// The names of the keys that eBay signed stored notices with, so a new process knows them. The keys themselves
// always come from eBay. No row holds anything from a notice but the key's name.
export const ebayNotificationKeyNameMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20270102_channels_ebay_notification_key_names",
    description: "Remember the names of the keys that eBay signs its notices with.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_notification_key_names (
  environment text NOT NULL CHECK (environment IN ('sandbox','production')),
  key_name text NOT NULL CHECK (octet_length(key_name) BETWEEN 1 AND 256),
  last_verified_at timestamptz NOT NULL,
  PRIMARY KEY (environment, key_name)
)`,
    ],
  },
];

const namesKept = 8;

export type EbayNotificationKeyNames = Readonly<{
  read: () => Promise<readonly string[]>;
  keep: (name: string) => Promise<void>;
}>;

export function createEbayNotificationKeyNames(
  db: PgQueryable,
  environment: EbayApplicationKeyAuthorityConfiguration["environment"],
): EbayNotificationKeyNames {
  return {
    async read() {
      const { rows } = await db.query<{ name: string }>(
        `SELECT key_name AS name FROM channels_ebay_notification_key_names WHERE environment=$1
         ORDER BY last_verified_at DESC, key_name LIMIT $2`,
        [environment, namesKept],
      );
      return rows.map(({ name }) => name);
    },
    /** Drops all but the newest names. One that another process stores again meanwhile has a new time and stays. */
    async keep(name) {
      await db.query(
        `WITH kept AS (
           INSERT INTO channels_ebay_notification_key_names (environment,key_name,last_verified_at)
           VALUES ($1,$2,statement_timestamp())
           ON CONFLICT (environment,key_name) DO UPDATE SET last_verified_at=EXCLUDED.last_verified_at
         )
         DELETE FROM channels_ebay_notification_key_names stored USING (
           SELECT key_name,last_verified_at FROM channels_ebay_notification_key_names
           WHERE environment=$1 AND key_name<>$2 ORDER BY last_verified_at DESC, key_name OFFSET $3
         ) oldest
         WHERE stored.environment=$1 AND stored.key_name=oldest.key_name
           AND stored.last_verified_at=oldest.last_verified_at`,
        [environment, name, namesKept - 1],
      );
    },
  };
}

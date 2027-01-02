import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import { addedCardVariation } from "../../ebay-orders/read-model/added-cards";

/** Chase Sets manages its eBay listing, so a sale there is counted here. A disconnect ends this. */
export const managedSql = `EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'${addedCardVariation}')`;

// Cards that were added from an eBay listing. Anything added before this was kept, or by a process of an earlier
// release, is taken from the rows of the confirmed listings.
export const addedSql = `INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at,managed_at)
  SELECT stock.account_id,stock.item_id,binding.binding_id,stock.listing_id,stock.updated_at,CASE WHEN ${managedSql} THEN now() END
  FROM channels_ebay_listing_stock stock CROSS JOIN LATERAL (SELECT stock.account_id,stock.item_id) origin
  JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=stock.connection_id
    AND binding.account_id=stock.account_id AND binding.subject_fingerprint IS NOT NULL
  WHERE stock.status='added'`;

/** Every card whose listings here may have to be paused or put back. */
export const watchedSql = `(missing_at IS NOT NULL OR (managed_at IS NULL AND confirmed_at IS NULL) OR hold_ids<>'{}')`;

/**
 * One row per inventory item that was added from an eBay listing, for as long as the account exists. `missing_at` is
 * when that listing was first seen sold or ended, and `confirmed_at` when the seller said that the card is still there.
 * `managed_at` is when it was first seen managed, which a disconnect keeps, and `sold_at` the latest sale eBay reported
 * while it was not. `hold_ids` name the pauses of its listings
 * here, each from before it is asked for until all are let go, and `held_at` is when the last one was made.
 */
export const ebayCardOriginMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20270101_channels_ebay_card_origins",
    description: "Remember which eBay listing a card was added from, so it is not sold here after it sold there.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_card_origins (
  account_id text NOT NULL, item_id text NOT NULL, binding_id text NOT NULL, external_listing_id text,
  added_at timestamptz NOT NULL, seen_at timestamptz, missing_at timestamptz, managed_at timestamptz,
  sold_at timestamptz, confirmed_at timestamptz, hold_ids uuid[] NOT NULL DEFAULT '{}', held_at timestamptz, retry_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, item_id),
  CHECK (held_at IS NULL OR cardinality(hold_ids)>0)
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_card_origins_binding_idx ON channels_ebay_card_origins(binding_id)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_card_origins_hold_idx ON channels_ebay_card_origins(retry_at)
  WHERE ${watchedSql}`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS channels_ebay_sale_links_item_idx
  ON channels_ebay_sale_links(account_id,inventory_item_id)`,
      `${addedSql} ON CONFLICT DO NOTHING`,
    ],
  },
  {
    migrationId: "20270102_channels_ebay_daily_card_look",
    description:
      "Note per seller when the eBay listings of added cards were last read in full, and when they are looked at again.",
    statements: [
      `ALTER TABLE channels_ebay_seller_bindings ADD COLUMN IF NOT EXISTS cards_read_at timestamptz,
  ADD COLUMN IF NOT EXISTS cards_check_due_at timestamptz`,
    ],
  },
];

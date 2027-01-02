import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * One row per eBay listing whose photos a seller asked for. It waits until the listing's card is in inventory, and
 * then says which photos came into the card's draft listing. Marketplace keeps the photos.
 */
export const ebayListingPhotoMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261230_channels_ebay_listing_photos",
    description: "Let a seller bring the photos of their eBay listings into the draft listings of the same cards.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_photos (
  connection_id text NOT NULL, listing_id text NOT NULL, account_id text NOT NULL, authority jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting','done','failed')),
  reason text, brought jsonb NOT NULL DEFAULT '[]', missed jsonb NOT NULL DEFAULT '[]',
  left_out integer NOT NULL DEFAULT 0 CHECK (left_out>=0),
  asked_at timestamptz NOT NULL DEFAULT now(), due_at timestamptz, lease_id uuid, attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, listing_id),
  CHECK ((due_at IS NOT NULL) = (status = 'waiting')),
  CHECK ((status = 'failed') = (reason IS NOT NULL))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_photos_due_idx
  ON channels_ebay_listing_photos(due_at) WHERE due_at IS NOT NULL`,
    ],
  },
  {
    migrationId: "20261231_channels_ebay_listing_photo_drafts",
    description: "Name the draft of a card that was added to inventory without the list of a seller's eBay slabs.",
    statements: ["ALTER TABLE channels_ebay_listing_photos ADD COLUMN IF NOT EXISTS draft_id text"],
  },
];

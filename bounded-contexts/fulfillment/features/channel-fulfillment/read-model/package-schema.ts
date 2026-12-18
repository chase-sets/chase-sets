import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const channelPackageSchemaSql = `
CREATE TABLE IF NOT EXISTS fulfillment_channel_package_pages (
  package_id text PRIMARY KEY,
  batch_id text NOT NULL,
  purchase_record_id text NOT NULL,
  tenant_id text NOT NULL,
  seller_account_id text NOT NULL,
  package_version integer NOT NULL,
  packing text NOT NULL CHECK (packing IN ('awaiting-packing','packing','packed')),
  label_reference text NULL,
  dispatched_at timestamptz NULL,
  tracking_identifier text NULL,
  public_tracking_url text NULL,
  members jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS fulfillment_channel_package_pages_seller_idx
  ON fulfillment_channel_package_pages (seller_account_id, updated_at DESC, package_id DESC);
ALTER TABLE IF EXISTS fulfillment_channel_package_pages
  ADD COLUMN IF NOT EXISTS public_tracking_url text NULL;
`;

export const channelPackageSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261218_fulfillment_channel_package_public_tracking_url",
    description: "Keep the carrier's public tracking page for each dispatched package so channels can share it.",
    statements: [
      `ALTER TABLE fulfillment_channel_package_pages
         ADD COLUMN IF NOT EXISTS public_tracking_url text NULL`,
    ],
  },
];

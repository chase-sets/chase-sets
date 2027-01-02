import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

/**
 * Catalog's card sets, so a listing can be compared by its set's code. A card names its set only by the name
 * its subtitle starts with.
 */
const cardSetTable = `CREATE TABLE IF NOT EXISTS inventory_catalog_card_sets (
  reference_record_id text PRIMARY KEY,
  name text NOT NULL,
  set_code text NULL,
  language_codes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL,
  last_stream_version bigint NOT NULL,
  updated_at timestamptz NOT NULL
)`;

export const inventoryCatalogItemSchemaSql = `
CREATE TABLE IF NOT EXISTS inventory_catalog_items (
  catalog_item_id text PRIMARY KEY,
  language_code text NOT NULL DEFAULT 'en',
  title text NOT NULL DEFAULT '',
  subtitle text NULL,
  blueprint_id text NULL,
  status text NOT NULL DEFAULT 'draft',
  product_schema jsonb NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE inventory_catalog_items
  ADD COLUMN IF NOT EXISTS language_code text NOT NULL DEFAULT 'en';

ALTER TABLE inventory_catalog_items
  ADD COLUMN IF NOT EXISTS card_variant text NULL;

ALTER TABLE inventory_catalog_items
  ADD COLUMN IF NOT EXISTS card_number text NULL;

CREATE INDEX IF NOT EXISTS inventory_catalog_items_blueprint_idx
  ON inventory_catalog_items (blueprint_id);

-- inventory_catalog_items_language_idx moved to the schemaMigrations ledger
-- (boot-time indexes on migration-added columns are forbidden by the structure gate).

CREATE INDEX IF NOT EXISTS inventory_catalog_items_status_idx
  ON inventory_catalog_items (status);

CREATE INDEX IF NOT EXISTS inventory_catalog_items_picker_idx
  ON inventory_catalog_items (status, title, catalog_item_id);

CREATE TABLE IF NOT EXISTS inventory_catalog_blueprints (
  blueprint_id text PRIMARY KEY,
  name text NOT NULL DEFAULT '',
  dimension_rules jsonb NOT NULL DEFAULT '[]'::jsonb,
  canonical_dimension_order jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'draft',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inventory_catalog_dimensions (
  dimension_id text PRIMARY KEY,
  name text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inventory_catalog_dimension_options (
  option_id text PRIMARY KEY,
  dimension_id text NOT NULL,
  code text NOT NULL DEFAULT '',
  label_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  label text NOT NULL DEFAULT '',
  applies_when jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE inventory_catalog_dimension_options
  ADD COLUMN IF NOT EXISTS label_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  ADD COLUMN IF NOT EXISTS label text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS applies_when jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS inventory_catalog_dimension_options_dimension_idx
  ON inventory_catalog_dimension_options (dimension_id);

CREATE TABLE IF NOT EXISTS inventory_catalog_external_product_references (
  provider_key text NOT NULL,
  external_key text NOT NULL,
  catalog_item_id text NOT NULL,
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_key, external_key)
);

CREATE INDEX IF NOT EXISTS inventory_catalog_external_product_references_catalog_item_idx
  ON inventory_catalog_external_product_references (catalog_item_id);

CREATE TABLE IF NOT EXISTS inventory_catalog_external_catalog_item_references (
  provider_key text NOT NULL,
  external_key text NOT NULL,
  catalog_item_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_key, external_key)
);

CREATE INDEX IF NOT EXISTS inventory_catalog_external_catalog_item_references_catalog_item_idx
  ON inventory_catalog_external_catalog_item_references (catalog_item_id);

CREATE TABLE IF NOT EXISTS inventory_catalog_gtins (
  gtin text PRIMARY KEY,
  catalog_item_id text NOT NULL,
  product_form text NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS inventory_catalog_gtins_catalog_item_idx
  ON inventory_catalog_gtins (catalog_item_id);

${cardSetTable};

CREATE INDEX IF NOT EXISTS inventory_catalog_card_sets_code_idx
  ON inventory_catalog_card_sets (set_code);
`;

export const inventoryCatalogItemSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20260711_inventory_catalog_items_language_idx",
    description: "Recreate the catalog-item mirror language filter index through the ledger.",
    statements: [
      "SET lock_timeout = '5s';",
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_catalog_items_language_idx
  ON inventory_catalog_items (language_code)`,
    ],
  },
  {
    migrationId: "20261215_inventory_catalog_items_card_variant",
    description:
      "Mirror each Catalog Item's Card Variant and card number so a channel SKU's printing and card can be checked against them.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      "ALTER TABLE inventory_catalog_items ADD COLUMN IF NOT EXISTS card_variant text NULL;",
      "ALTER TABLE inventory_catalog_items ADD COLUMN IF NOT EXISTS card_number text NULL;",
    ],
  },
  {
    migrationId: "20261227_inventory_catalog_dimension_option_applies_when",
    description: "Mirror each Option's applicability; existing rows take none, which means the Option always applies.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      `ALTER TABLE inventory_catalog_dimension_options
  ADD COLUMN IF NOT EXISTS applies_when jsonb NOT NULL DEFAULT '[]'::jsonb`,
    ],
  },
  {
    migrationId: "20270102_inventory_catalog_card_sets",
    description: "Mirror Catalog's card sets with their official codes and languages.",
    statements: [cardSetTable],
  },
  {
    migrationId: "20270102_inventory_catalog_card_sets_code_idx",
    description: "Find a card set by its official code.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS inventory_catalog_card_sets_code_idx
  ON inventory_catalog_card_sets (set_code)`,
    ],
  },
];

import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const catalogProductMeasureSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261122_catalog_product_measure_profiles_logged",
    description:
      "Keep Product Measure Profiles through a crash: only the seed writes them, so nothing replays an emptied table.",
    statements: ["SET lock_timeout = '5s';", "ALTER TABLE catalog_product_measure_profiles SET LOGGED;"],
  },
  {
    migrationId: "20261223_catalog_product_measure_profile_field_values",
    description:
      "Let a Product Measure Profile match the values a Catalog Item records in its fields; existing profiles ask for none.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      `ALTER TABLE catalog_product_measure_profiles
  ADD COLUMN IF NOT EXISTS match_field_values jsonb NOT NULL DEFAULT '[]'::jsonb`,
    ],
  },
  {
    migrationId: "20261229_catalog_product_measure_profiles_by_card_variant",
    description:
      "Remove the profiles that found a sealed product's form in its Card Variant. The seed no longer writes them, and it removes nothing.",
    statements: [
      `DELETE FROM catalog_product_measure_profiles
WHERE profile_id IN (
  'pmp_seed_pokemon_booster_pack_card_variant',
  'pmp_seed_pokemon_booster_box_card_variant',
  'pmp_seed_magic_booster_pack_card_variant',
  'pmp_seed_magic_booster_box_card_variant'
)`,
    ],
  },
];

export const catalogProductMeasureSchemaSql = `
CREATE TABLE IF NOT EXISTS catalog_product_measure_profiles (
  profile_id text PRIMARY KEY,
  key text NOT NULL UNIQUE,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  match_blueprint_id text NULL,
  match_category_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  match_field_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  measure_snapshot jsonb NOT NULL,
  precedence integer NOT NULL DEFAULT 100,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE catalog_product_measure_profiles
  ADD COLUMN IF NOT EXISTS match_field_values jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS catalog_product_measure_profiles_status_idx
  ON catalog_product_measure_profiles (status, precedence, key);

-- This release neither writes nor reads this table. It is dropped once no release that does can still run.
CREATE TABLE IF NOT EXISTS catalog_resolved_product_measures (
  product_id text PRIMARY KEY,
  catalog_item_id text NOT NULL REFERENCES catalog_items(catalog_item_id) ON DELETE CASCADE,
  selected_options jsonb NOT NULL DEFAULT '[]'::jsonb,
  measure_snapshot jsonb NULL,
  missing_reason text NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS catalog_resolved_product_measures_item_idx
  ON catalog_resolved_product_measures (catalog_item_id, updated_at DESC);

-- A Catalog Item's Resolved Product Measures in one row. The measures column lists each different measure
-- once, without its product's id and selected options. The products column gives, for each product id, the
-- place of its measure in that list and its selected options.
CREATE TABLE IF NOT EXISTS catalog_item_product_measures (
  catalog_item_id text PRIMARY KEY REFERENCES catalog_items(catalog_item_id) ON DELETE CASCADE,
  measures jsonb NOT NULL,
  products jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS catalog_product_measure_sweeps (
  blueprint_id text PRIMARY KEY,
  fingerprint text NOT NULL,
  after_item_id text NOT NULL,
  failed_items integer NOT NULL,
  last_error text NULL,
  completed_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";

export const discoverySearchSchemaSql = `CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS discovery_search_item_identity_terms (
  catalog_item_id text NOT NULL,
  term text NOT NULL,
  PRIMARY KEY (catalog_item_id, term)
);

CREATE TABLE IF NOT EXISTS discovery_search_catalog_items (
  catalog_item_id text PRIMARY KEY,
  slug text NOT NULL DEFAULT '',
  language_code text NOT NULL DEFAULT 'en',
  title_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  title text NOT NULL DEFAULT '',
  subtitle_i18n jsonb NULL,
  subtitle text NULL,
  display_badges jsonb NOT NULL DEFAULT '[]'::jsonb,
  description_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  description text NOT NULL DEFAULT '',
  blueprint_id text NULL,
  status text NOT NULL DEFAULT 'draft',
  field_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  category_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  image_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_asset_sets jsonb NOT NULL DEFAULT '[]'::jsonb,
  image_fallback jsonb NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_search_catalog_items
  ADD COLUMN IF NOT EXISTS slug text NOT NULL DEFAULT '';

ALTER TABLE discovery_search_catalog_items
  ADD COLUMN IF NOT EXISTS language_code text NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS title_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  ADD COLUMN IF NOT EXISTS subtitle_i18n jsonb NULL,
  ADD COLUMN IF NOT EXISTS display_badges jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS description_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  ADD COLUMN IF NOT EXISTS product_asset_sets jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS image_fallback jsonb NULL;

-- Resolved Catalog alias facts (#1910) consumed by Discovery search (#1911).
-- The published alias list per language is stored on the search source table so
-- rebuild folds aliases into the tsvectors idempotently and a retracted (empty)
-- resolved fact removes them. Display (title/subtitle/slug) is owned elsewhere
-- (#1914); these columns never feed display.
ALTER TABLE discovery_search_catalog_items
  ADD COLUMN IF NOT EXISTS resolved_aliases jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS discovery_search_catalog_items_blueprint_idx ON discovery_search_catalog_items (blueprint_id);
CREATE INDEX IF NOT EXISTS discovery_search_catalog_items_status_idx ON discovery_search_catalog_items (status);
CREATE INDEX IF NOT EXISTS discovery_search_catalog_items_category_ids_idx ON discovery_search_catalog_items USING gin (category_ids);

CREATE TABLE IF NOT EXISTS discovery_search_catalog_blueprints (
  blueprint_id text PRIMARY KEY,
  name text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS discovery_search_catalog_blueprint_dimensions (
  blueprint_id text NOT NULL,
  dimension_id text NOT NULL,
  required boolean NOT NULL DEFAULT false,
  allowed_option_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  applies_when jsonb NOT NULL DEFAULT '[]'::jsonb,
  display_order integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blueprint_id, dimension_id)
);

CREATE INDEX IF NOT EXISTS discovery_search_catalog_blueprint_dimensions_blueprint_idx
  ON discovery_search_catalog_blueprint_dimensions (blueprint_id, display_order);

CREATE TABLE IF NOT EXISTS discovery_search_catalog_categories (
  category_id text PRIMARY KEY,
  slug text NOT NULL DEFAULT '',
  name text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  last_global_position bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_search_catalog_categories
  ADD COLUMN IF NOT EXISTS slug text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS last_global_position bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS discovery_search_catalog_fields (
  field_id text PRIMARY KEY,
  name text NOT NULL,
  value_type text NOT NULL DEFAULT 'string',
  filterable boolean NOT NULL DEFAULT false,
  searchable boolean NOT NULL DEFAULT false,
  sortable boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Catalog's authored field key (Catalog's "card-number" and similar slugs), kept
-- alongside the display name so the search projection can identify well-known
-- natural-key fields by ubiquitous-language key instead of a fragile label match
-- or a typed-id import that would couple Discovery to Catalog at runtime.
ALTER TABLE discovery_search_catalog_fields
  ADD COLUMN IF NOT EXISTS key text NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS discovery_search_catalog_fields_filterable_idx ON discovery_search_catalog_fields (filterable);

CREATE TABLE IF NOT EXISTS discovery_search_catalog_reference_records (
  reference_record_id text PRIMARY KEY,
  type_key text NOT NULL,
  key text NOT NULL,
  name text NOT NULL,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  relationships jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'draft',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS discovery_search_catalog_reference_records_type_key_idx
  ON discovery_search_catalog_reference_records (type_key);

-- Set/expansion browse-page addressing. Slug is the reference record's
-- own natural key (game + set code, already normalized lowercase/hyphenated by
-- the Catalog reference-record contract), not a display-title-derived slug, so
-- the URL is the natural key rather than an opaque hash-suffixed string. Only
-- set-like reference records (see SET_LIKE_REFERENCE_TYPE_KEYS) carry a
-- non-empty slug; every other reference type keeps '' and stays unaddressed.
ALTER TABLE discovery_search_catalog_reference_records
  ADD COLUMN IF NOT EXISTS slug text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS discovery_search_catalog_dimensions (
  dimension_id text PRIMARY KEY,
  name text NOT NULL,
  value_kind text NOT NULL DEFAULT 'unordered',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS discovery_search_catalog_dimension_options (
  option_id text PRIMARY KEY,
  dimension_id text NOT NULL,
  code text NOT NULL DEFAULT '',
  label text NOT NULL,
  display_order integer NOT NULL DEFAULT 0,
  numeric_value numeric NULL,
  status text NOT NULL DEFAULT 'active',
  applies_when jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_search_catalog_dimension_options
  ADD COLUMN IF NOT EXISTS applies_when jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS discovery_search_catalog_dimension_options_dimension_idx
  ON discovery_search_catalog_dimension_options (dimension_id, display_order);

CREATE TABLE IF NOT EXISTS discovery_search_items (
  catalog_item_id text PRIMARY KEY,
  slug text NOT NULL DEFAULT '',
  language_code text NOT NULL DEFAULT 'en',
  title_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  title text NOT NULL DEFAULT '',
  subtitle_i18n jsonb NULL,
  subtitle text NULL,
  display_badges jsonb NOT NULL DEFAULT '[]'::jsonb,
  description_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  description text NOT NULL DEFAULT '',
  blueprint_id text NULL,
  blueprint_name text NULL,
  status text NOT NULL DEFAULT 'draft',
  category_names jsonb NOT NULL DEFAULT '[]'::jsonb,
  category_slugs jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  field_values_text text NOT NULL DEFAULT '',
  field_filter_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  reference_filter_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  dimension_filter_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  image_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_asset_sets jsonb NOT NULL DEFAULT '[]'::jsonb,
  image_fallback jsonb NULL,
  search_text tsvector,
  search_text_simple tsvector,
  search_embedding halfvec(1024),
  embedding_model text NULL,
  embedded_text_hash text NULL,
  embedding_updated_at timestamptz NULL,
  lowest_price_amount numeric NULL,
  lowest_price_currency_code text NULL,
  visible_quantity integer NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS slug text NOT NULL DEFAULT '';

ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS category_slugs jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS language_code text NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS title_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  ADD COLUMN IF NOT EXISTS subtitle_i18n jsonb NULL,
  ADD COLUMN IF NOT EXISTS display_badges jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS description_i18n jsonb NOT NULL DEFAULT '{"defaultLocale":"en","values":{}}'::jsonb,
  ADD COLUMN IF NOT EXISTS product_asset_sets jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS field_filter_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS reference_filter_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS dimension_filter_values jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS image_fallback jsonb NULL,
  ADD COLUMN IF NOT EXISTS embedding_model text NULL,
  ADD COLUMN IF NOT EXISTS embedded_text_hash text NULL,
  ADD COLUMN IF NOT EXISTS embedding_updated_at timestamptz NULL;

ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS lowest_price_amount numeric NULL,
  ADD COLUMN IF NOT EXISTS lowest_price_currency_code text NULL,
  ADD COLUMN IF NOT EXISTS visible_quantity integer NULL;

-- Structured set-code + collector-number natural key, denormalized from the
-- Catalog "card-number" field and the "set"/"expansion" reference record onto
-- the search row. Normalized per the Catalog natural-key contract: trimmed
-- lowercase set code, unpadded numeric card number. Nullable because not every
-- catalog item (blueprints without a card-number field, or without a resolvable
-- set/expansion reference) carries a natural key.
ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS set_code text NULL,
  ADD COLUMN IF NOT EXISTS card_number text NULL;

-- No index on discovery_search_items belongs here. A rebuild swaps in a table
-- whose indexes have names of their own, so CREATE INDEX IF NOT EXISTS would add
-- another copy at the next boot. Its indexes are built once, by the migrations.

-- One text per element of a field or reference filter-value array that has
-- both keys: the id's length in characters, a colon, the id, then the value,
-- each as ->> reads it.
-- The length keeps two different pairs from sharing a text. Search compares
-- these texts with the ones it builds for the selected values, and the token
-- indexes store them, so the texts must never change: a different encoding
-- needs a new function and new indexes. A value that is not an array has no
-- texts; the strict, silent path reads the stored value once and yields nothing
-- for it. An index entry has a size limit, so a text longer than 512 characters
-- is left out, and Search compares the stored elements themselves when a
-- selected value is that long. The cost is the measured price of a call on a
-- row, well above the default, so the planner asks an index for the matching
-- rows where it can instead of calling the function on each row.
CREATE OR REPLACE FUNCTION discovery_search_facet_tokens(elements jsonb, id_key text, value_key text)
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE COST 250
RETURN ARRAY(
  SELECT pair.token
  FROM jsonb_path_query(elements, 'strict $[*]', '{}'::jsonb, true) AS element(value)
  CROSS JOIN LATERAL (
    SELECT length(element.value->>id_key)::text || ':' || (element.value->>id_key) || (element.value->>value_key) AS token
  ) AS pair
  WHERE length(pair.token) <= 512
);

CREATE TABLE IF NOT EXISTS discovery_search_product_contents (
  line_id text PRIMARY KEY,
  container_catalog_item_id text NOT NULL,
  container_product_id text NULL,
  contained_catalog_item_id text NOT NULL,
  contained_product_id text NULL,
  content_type_id text NOT NULL,
  content_type_search_weight numeric NOT NULL DEFAULT 0.2,
  content_search_text text NOT NULL DEFAULT '',
  content_search_text_simple text NOT NULL DEFAULT '',
  search_text tsvector,
  search_text_simple tsvector,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE discovery_search_product_contents
  ADD COLUMN IF NOT EXISTS content_type_search_weight numeric NOT NULL DEFAULT 0.2,
  ADD COLUMN IF NOT EXISTS content_search_text text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS content_search_text_simple text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS search_text tsvector,
  ADD COLUMN IF NOT EXISTS search_text_simple tsvector;

CREATE INDEX IF NOT EXISTS discovery_search_product_contents_container_idx
  ON discovery_search_product_contents (container_catalog_item_id, container_product_id);

CREATE INDEX IF NOT EXISTS discovery_search_product_contents_contained_idx
  ON discovery_search_product_contents (contained_catalog_item_id, contained_product_id);

CREATE INDEX IF NOT EXISTS discovery_search_product_contents_search_text_idx
  ON discovery_search_product_contents USING gin (search_text);

CREATE INDEX IF NOT EXISTS discovery_search_product_contents_search_text_simple_idx
  ON discovery_search_product_contents USING gin (search_text_simple);

-- What a search nobody filtered counts, kept from one process to the next (search-facet-store.ts).
-- No event rebuilds the row and none needs to: without it the search counts again. So the table
-- is unlogged, a restored or rebuilt database starts without it, and no projection owns it.
CREATE UNLOGGED TABLE IF NOT EXISTS discovery_search_unfiltered_counts (
  counting_rule text PRIMARY KEY,
  counts jsonb NOT NULL,
  counted_at timestamptz NOT NULL
);`;

// Only a migration adds this column, never the boot SQL: adding it rewrites the table and its
// indexes while searches wait, which takes seconds on a full catalog.
export const discoverySearchDimensionListKeySql = `ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS dimension_list_key text
  GENERATED ALWAYS AS (md5(dimension_filter_values::text)) STORED`;

export const discoverySearchSchemaMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261226_discovery_search_facet_token_indexes",
    description: "Find the Search Index items holding a selected field or reference value from an index.",
    statements: [
      `SET lock_timeout = '5s'`,
      // A concurrent build may leave an invalid index without a ledger receipt.
      // Earlier code ignores the indexes, so rolling back can leave them in place.
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_search_items_field_tokens_idx`,
      `CREATE INDEX CONCURRENTLY discovery_search_items_field_tokens_idx
  ON discovery_search_items USING gin (discovery_search_facet_tokens(field_filter_values, 'fieldId', 'value'))`,
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_search_items_reference_tokens_idx`,
      `CREATE INDEX CONCURRENTLY discovery_search_items_reference_tokens_idx
  ON discovery_search_items USING gin (discovery_search_facet_tokens(reference_filter_values, 'typeKey', 'referenceId'))`,
    ],
  },
  {
    migrationId: "20261226_discovery_search_facet_token_statistics",
    description: "Tell the planner how common each stored field and reference value is.",
    // Statistics for an index expression exist only once the table is analyzed with
    // the index in place. Its own migration, so a retry never rebuilds the indexes.
    statements: [`SET lock_timeout = '5s'`, `ANALYZE discovery_search_items`],
  },
  {
    migrationId: "20261008_discovery_search_identity_terms",
    description: "Install the identity-term vocabulary and trigram index before enabling correction readers.",
    statements: [
      `CREATE EXTENSION IF NOT EXISTS pg_trgm;`,
      `CREATE TABLE IF NOT EXISTS discovery_search_item_identity_terms (
  catalog_item_id text NOT NULL,
  term text NOT NULL,
  PRIMARY KEY (catalog_item_id, term)
);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_item_identity_terms_trgm_idx
  ON discovery_search_item_identity_terms USING gin (term gin_trgm_ops);`,
    ],
  },
  {
    migrationId: "20260907_discovery_search_price_currency",
    description: "Retain the authoritative currency for single-currency search price summaries.",
    statements: [
      `ALTER TABLE discovery_search_items
  ADD COLUMN IF NOT EXISTS lowest_price_currency_code text NULL`,
    ],
  },
  {
    migrationId: "20260703_discovery_search_keyset_indexes",
    description: "Create Discovery search composite indexes for status-filtered keyset sorts.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_status_title_catalog_item_idx
  ON discovery_search_items (status, title, catalog_item_id);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_status_updated_catalog_item_idx
  ON discovery_search_items (status, updated_at DESC, catalog_item_id DESC);`,
    ],
  },
  {
    migrationId: "20260710_discovery_search_slug_language_indexes",
    description:
      "Move slug/language indexes on migration-added Discovery search columns into the ledger (pre-existing structure debt surfaced by the gate).",
    statements: [
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_catalog_items_slug_idx
  ON discovery_search_catalog_items (slug) WHERE slug <> ''`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_catalog_items_language_idx
  ON discovery_search_catalog_items (language_code)`,
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_catalog_categories_slug_idx
  ON discovery_search_catalog_categories (slug) WHERE slug <> ''`,
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_slug_idx
  ON discovery_search_items (slug) WHERE slug <> ''`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_language_idx
  ON discovery_search_items (language_code)`,
    ],
  },
  {
    migrationId: "20260710_discovery_search_voyage_embeddings",
    description:
      "Move Discovery search embeddings to Voyage 4 dimensions and create the filtered HNSW inner-product index.",
    statements: [
      `SET lock_timeout = '5s';`,
      `ALTER TABLE discovery_search_items
  ALTER COLUMN search_embedding TYPE halfvec(1024)
  USING NULL::halfvec(1024);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_embedding_hnsw_idx
  ON discovery_search_items USING hnsw (search_embedding halfvec_ip_ops)
      WHERE search_embedding IS NOT NULL;`,
    ],
  },
  {
    migrationId: "20260710_discovery_search_active_embedding_hnsw",
    description:
      "Restrict the Discovery inner-product HNSW index to active embedded Search Index rows used by semantic retrieval.",
    statements: [
      `SET lock_timeout = '5s';`,
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_search_items_embedding_hnsw_idx;`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_embedding_hnsw_idx
  ON discovery_search_items USING hnsw (search_embedding halfvec_ip_ops)
  WHERE status = 'active' AND search_embedding IS NOT NULL;`,
    ],
  },
  {
    migrationId: "20260710_discovery_search_natural_key_indexes",
    description:
      "Create btree indexes on the denormalized set-code + card-number natural key for structured point lookups ahead of full-text fallback.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_set_code_card_number_idx
  ON discovery_search_items (set_code, card_number);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_blueprint_set_code_card_number_idx
  ON discovery_search_items (blueprint_id, set_code, card_number);`,
    ],
  },
  {
    migrationId: "20260710_discovery_search_reference_record_slug_index",
    description:
      "Create the unique index on the set/expansion browse-page slug so the natural-key-derived slug addresses exactly one reference record.",
    statements: [
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_catalog_reference_records_slug_idx
  ON discovery_search_catalog_reference_records (slug) WHERE slug <> ''`,
    ],
  },
  {
    migrationId: "20260714_discovery_search_market_signal_indexes",
    description:
      "Create status-filtered Search Index keyset indexes for buyer-visible lowest-price sorting in both directions.",
    statements: [
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_status_price_asc_idx
  ON discovery_search_items (status, lowest_price_amount ASC NULLS LAST, catalog_item_id ASC);`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_status_price_desc_idx
  ON discovery_search_items (status, lowest_price_amount DESC NULLS LAST, catalog_item_id DESC);`,
    ],
  },
  {
    migrationId: "20260723_discovery_search_category_lifecycle",
    description:
      "Track Search Index category lifecycle and source revision so deprecated or archived categories stop contributing filters without stale-event overwrite.",
    statements: [
      `ALTER TABLE discovery_search_catalog_categories
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS last_global_position bigint NOT NULL DEFAULT 0;`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_catalog_categories_status_idx
  ON discovery_search_catalog_categories (status);`,
    ],
  },
  {
    migrationId: "20261228_discovery_search_dimension_option_applies_when",
    description: "Mirror each Option's applicability; existing rows take none, which means the Option always applies.",
    statements: [
      "SET LOCAL lock_timeout = '5s';",
      `ALTER TABLE discovery_search_catalog_dimension_options
  ADD COLUMN IF NOT EXISTS applies_when jsonb NOT NULL DEFAULT '[]'::jsonb`,
    ],
  },
  {
    migrationId: "20261229_discovery_search_index_copies",
    description: "Leave the Search Index one index of each kind, without the copies that rebuilds and boots added.",
    statements: [
      `SET lock_timeout = '5s'`,
      // New names: the table a rebuild retired can still hold the old ones. Where an index
      // already exists, the last step drops the one built here.
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_search_text_lookup_idx
  ON discovery_search_items USING gin (search_text)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_search_text_simple_lookup_idx
  ON discovery_search_items USING gin (search_text_simple)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_status_lookup_idx
  ON discovery_search_items (status)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_blueprint_lookup_idx
  ON discovery_search_items (blueprint_id)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_tags_lookup_idx
  ON discovery_search_items USING gin (tags)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_category_slugs_lookup_idx
  ON discovery_search_items USING gin (category_slugs)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS discovery_search_items_category_names_lookup_idx
  ON discovery_search_items USING gin (category_names)`,
      // The copies have generated names, so they are found by what they index. No
      // query can use the indexes on whole filter-value lists: Search reads those
      // lists through the token indexes or element by element.
      `DO $$
DECLARE
  spare regclass;
BEGIN
  -- Wait for a running rebuild first, so the lookup below finds the table it swapped in.
  LOCK TABLE discovery_search_items IN ACCESS EXCLUSIVE MODE;
  FOR spare IN
    SELECT found.indexrelid::regclass
    FROM (
      SELECT entry.indexrelid, shape.definition,
        ROW_NUMBER() OVER (
          PARTITION BY entry.indisunique, shape.definition
          ORDER BY entry.indisvalid DESC, entry.indexrelid
        ) AS copy_number
      FROM pg_index AS entry
      CROSS JOIN LATERAL (
        SELECT substring(pg_get_indexdef(entry.indexrelid) FROM ' USING (.*)$') AS definition
      ) AS shape
      WHERE entry.indrelid = 'discovery_search_items'::regclass
        AND NOT entry.indisprimary
    ) AS found
    WHERE found.copy_number > 1
      OR found.definition IN (
        'gin (field_filter_values)', 'gin (reference_filter_values)', 'gin (dimension_filter_values)'
      )
  LOOP
    EXECUTE format('DROP INDEX %s', spare);
  END LOOP;
END
$$`,
    ],
  },
  {
    migrationId: "20261229_discovery_search_dimension_list_key",
    description: "Name each distinct list of dimension values, so Search unpacks a list once and not once per item.",
    statements: [
      `SET lock_timeout = '5s'`,
      discoverySearchDimensionListKeySql,
      // Only a second attempt finds this index, often on the table a rebuild retired. Build it anew.
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_search_items_dimension_list_key_idx`,
      `CREATE INDEX CONCURRENTLY discovery_search_items_dimension_list_key_idx
  ON discovery_search_items (dimension_list_key)`,
      // Without the index Search reads every item once per list. A rebuild that copied the table
      // before the index existed swaps in one without it, so wait for a running rebuild, then look.
      // The bootstrap retries this error like a lock timeout.
      `DO $$
BEGIN
  LOCK TABLE discovery_search_items IN ACCESS EXCLUSIVE MODE;
  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indrelid = 'discovery_search_items'::regclass
      AND indisvalid
      AND pg_get_indexdef(indexrelid) LIKE '% USING btree (dimension_list_key)'
  ) THEN
    RAISE lock_not_available USING MESSAGE = 'A rebuild replaced discovery_search_items while its dimension list index was built.';
  END IF;
END
$$`,
    ],
  },
  {
    migrationId: "20261231_discovery_search_waiting_embedding_indexes",
    description: "Find the items that wait for an embedding without reading every active item.",
    statements: [
      `SET lock_timeout = '5s'`,
      // Only a second attempt finds these, unfinished or on the table a rebuild retired. Build them anew.
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_search_items_without_embedding_idx`,
      `CREATE INDEX CONCURRENTLY discovery_search_items_without_embedding_idx
  ON discovery_search_items (embedding_updated_at)
  WHERE status = 'active' AND embedding_updated_at IS NULL`,
      `DROP INDEX CONCURRENTLY IF EXISTS discovery_search_items_active_embedding_model_idx`,
      `CREATE INDEX CONCURRENTLY discovery_search_items_active_embedding_model_idx
  ON discovery_search_items (embedding_model)
  WHERE status = 'active'`,
      // As above: a rebuild that copied the table before these existed swaps in one without them.
      `DO $$
BEGIN
  LOCK TABLE discovery_search_items IN ACCESS EXCLUSIVE MODE;
  IF (
    SELECT count(DISTINCT substring(pg_get_indexdef(indexrelid) FROM ' USING (.*) WHERE '))
    FROM pg_index
    WHERE indrelid = 'discovery_search_items'::regclass
      AND indisvalid
      AND pg_get_indexdef(indexrelid) ~ ' USING btree \\((embedding_updated_at|embedding_model)\\) WHERE '
  ) < 2 THEN
    RAISE lock_not_available USING MESSAGE = 'A rebuild replaced discovery_search_items while its embedding indexes were built.';
  END IF;
END
$$`,
    ],
  },
];

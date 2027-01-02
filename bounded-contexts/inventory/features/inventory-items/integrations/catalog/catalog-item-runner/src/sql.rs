//! The incumbent's statements, with Inventory's mirror table names in place of
//! `catalog-mirror.ts`'s `${tables.*}` placeholders. Generated from the
//! TypeScript sources; `tests.rs` re-derives each one.

/// `loadNameMap` over the dimensions.
pub const NAMES: &str = r#"SELECT dimension_id AS id, name AS name FROM inventory_catalog_dimensions WHERE dimension_id = ANY($1)"#;

/// `buildVersionSchema`'s blueprint read.
pub const BLUEPRINT: &str = r#"SELECT * FROM inventory_catalog_blueprints WHERE blueprint_id = $1"#;

/// `buildVersionSchema`'s option read.
pub const CHOICES: &str = r#"SELECT option_id, code, label_i18n, label, applies_when
           FROM inventory_catalog_dimension_options
           WHERE option_id = ANY($1)"#;

/// `refreshCatalogMirrorItem`'s item read.
pub const ITEM: &str = r#"SELECT catalog_item_id, language_code, title, subtitle, blueprint_id, status, updated_at
     FROM inventory_catalog_items
     WHERE catalog_item_id = $1"#;

/// `refreshCatalogMirrorItem`'s write.
pub const ITEM_SCHEMA: &str = r#"UPDATE inventory_catalog_items
     SET product_schema = $2,
         updated_at = $3
     WHERE catalog_item_id = $1"#;

/// `refreshCatalogMirrorItemsByBlueprint`.
pub const BLUEPRINT_SCHEMA: &str = r#"UPDATE inventory_catalog_items
     SET product_schema = $2::jsonb,
         updated_at = inventory_catalog_items.updated_at
     WHERE blueprint_id = $1
       AND product_schema IS DISTINCT FROM $2::jsonb"#;

/// A blueprint's items behind one, for `BLUEPRINT_SCHEMA` in pages.
pub const PAGE_ITEMS: &str = "SELECT catalog_item_id FROM inventory_catalog_items
     WHERE blueprint_id = $1 AND catalog_item_id > $2 ORDER BY catalog_item_id";

/// `BLUEPRINT_SCHEMA` for a page of its items.
pub const PAGE_SCHEMA: &str = r#"UPDATE inventory_catalog_items
     SET product_schema = $3::text::jsonb,
         updated_at = inventory_catalog_items.updated_at
     WHERE catalog_item_id = ANY($1)
       AND blueprint_id = $2
       AND product_schema IS DISTINCT FROM $3::text::jsonb"#;

/// `findBlueprintIdsByDimension`.
pub const BY_DIMENSION: &str = r#"SELECT blueprint_id
     FROM inventory_catalog_blueprints
     WHERE dimension_rules @> $1::jsonb
        OR canonical_dimension_order @> $2::jsonb
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(dimension_rules) AS rule
          WHERE EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(rule->'appliesWhen', '[]'::jsonb)) AS clause
            WHERE clause->>'dimensionId' = $3
          )
        )
     ORDER BY blueprint_id ASC"#;

/// `findBlueprintIdsByDimensionOption`.
pub const BY_OPTION: &str = r#"SELECT blueprint_id
     FROM inventory_catalog_blueprints
     WHERE EXISTS (
       SELECT 1
       FROM jsonb_array_elements(dimension_rules) AS rule
       WHERE (rule->'allowedOptionIds') @> to_jsonb(ARRAY[$1]::text[])
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(COALESCE(rule->'appliesWhen', '[]'::jsonb)) AS clause
            WHERE (clause->'optionIds') @> to_jsonb(ARRAY[$1]::text[])
          )
     )
     ORDER BY blueprint_id ASC"#;

/// `setItemStatusHandler`: retired and archived.
pub const ITEM_STATUS: &str = r#"UPDATE inventory_catalog_items
         SET status = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#;

/// `upsertDimension`.
pub const DIMENSION: &str = r#"INSERT INTO inventory_catalog_dimensions (
         dimension_id,
         name,
         updated_at
       ) VALUES ($1, $2, $3)
       ON CONFLICT (dimension_id) DO UPDATE SET
         name = EXCLUDED.name,
         updated_at = EXCLUDED.updated_at"#;

/// `upsertDimensionOption`.
pub const OPTION: &str = r#"INSERT INTO inventory_catalog_dimension_options (
         option_id,
         dimension_id,
         code,
         label_i18n,
         label,
         updated_at,
         applies_when
       ) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::jsonb, '[]'::jsonb))
       ON CONFLICT (option_id) DO UPDATE SET
         dimension_id = EXCLUDED.dimension_id,
         code = EXCLUDED.code,
         label_i18n = EXCLUDED.label_i18n,
         label = EXCLUDED.label,
         updated_at = EXCLUDED.updated_at,
         applies_when = COALESCE($7::jsonb, inventory_catalog_dimension_options.applies_when)"#;

/// `catalog.catalog-item.created`.
pub const ITEM_CREATED: &str = r#"INSERT INTO inventory_catalog_items (
           catalog_item_id,
           language_code,
           title,
           subtitle,
           status,
           updated_at
         ) VALUES ($1, $2, $3, $4, 'draft', $5)
         ON CONFLICT (catalog_item_id) DO UPDATE SET
           language_code = EXCLUDED.language_code,
           title = EXCLUDED.title,
           subtitle = EXCLUDED.subtitle,
           updated_at = EXCLUDED.updated_at"#;

/// `catalog.catalog-item.blueprint-assigned`.
pub const BLUEPRINT_ASSIGNED: &str = r#"UPDATE inventory_catalog_items
         SET blueprint_id = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#;

/// `catalog.catalog-item.published`.
pub const ITEM_PUBLISHED: &str = r#"UPDATE inventory_catalog_items
         SET status = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#;

/// `catalog.blueprint.created` without draft status.
pub const BLUEPRINT_CREATED: &str = r#"INSERT INTO inventory_catalog_blueprints (
           blueprint_id,
           name,
           updated_at
         ) VALUES ($1, $2, $3)
         ON CONFLICT (blueprint_id) DO UPDATE SET
           name = EXCLUDED.name,
           updated_at = EXCLUDED.updated_at"#;

/// `catalog.blueprint.revised` without draft status.
pub const BLUEPRINT_REVISED: &str = r#"INSERT INTO inventory_catalog_blueprints (
             blueprint_id,
             name,
             updated_at
           ) VALUES ($1, $2, $3)
           ON CONFLICT (blueprint_id) DO UPDATE SET
             name = EXCLUDED.name,
             updated_at = EXCLUDED.updated_at"#;

/// `catalog.blueprint.dimensions-set`.
pub const BLUEPRINT_RULES: &str = r#"UPDATE inventory_catalog_blueprints
         SET dimension_rules = $2,
             updated_at = $3
         WHERE blueprint_id = $1"#;

/// `catalog.blueprint.product-resolution-rules-set`.
pub const BLUEPRINT_ORDER: &str = r#"UPDATE inventory_catalog_blueprints
         SET canonical_dimension_order = $2,
             updated_at = $3
         WHERE blueprint_id = $1"#;

/// `catalog.blueprint.published` without draft status.
pub const BLUEPRINT_PUBLISHED: &str = r#"UPDATE inventory_catalog_blueprints
           SET updated_at = $2
           WHERE blueprint_id = $1"#;

/// `catalog.catalog-item.display-identity-resolved`.
pub const DISPLAY_IDENTITY: &str = r#"UPDATE inventory_catalog_items
         SET language_code = $2,
             title = $3,
             subtitle = $4,
             updated_at = $5
         WHERE catalog_item_id = $1"#;

/// `mirrorCardEvidence` for the Card Variant.
pub const CARD_VARIANT: &str = r#"UPDATE inventory_catalog_items SET card_variant = $2
             WHERE catalog_item_id = $1 AND card_variant IS DISTINCT FROM $2::text"#;

/// `mirrorCardEvidence` for the card number.
pub const CARD_NUMBER: &str = r#"UPDATE inventory_catalog_items SET card_number = $2
             WHERE catalog_item_id = $1 AND card_number IS DISTINCT FROM $2::text"#;

/// `catalog.catalog-item.external-product-reference-linked`.
pub const PRODUCT_REFERENCE_LINKED: &str = r#"INSERT INTO inventory_catalog_external_product_references (
           provider_key,
           external_key,
           catalog_item_id,
           selected_options,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           selected_options = EXCLUDED.selected_options,
           updated_at = EXCLUDED.updated_at"#;

/// `catalog.catalog-item.external-catalog-item-reference-linked`.
pub const CATALOG_ITEM_REFERENCE_LINKED: &str = r#"INSERT INTO inventory_catalog_external_catalog_item_references (
           provider_key,
           external_key,
           catalog_item_id,
           updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (provider_key, external_key) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           updated_at = EXCLUDED.updated_at"#;

/// `catalog.catalog-item.external-product-reference-unlinked`.
pub const PRODUCT_REFERENCE_UNLINKED: &str = r#"DELETE FROM inventory_catalog_external_product_references
         WHERE provider_key = $1
           AND external_key = $2"#;

/// `catalog.catalog-item.external-catalog-item-reference-unlinked`.
pub const CATALOG_ITEM_REFERENCE_UNLINKED: &str = r#"DELETE FROM inventory_catalog_external_catalog_item_references
         WHERE provider_key = $1
           AND external_key = $2"#;

/// `catalog.catalog-item.gtin-linked`.
pub const GTIN_LINKED: &str = r#"INSERT INTO inventory_catalog_gtins (
           gtin,
           catalog_item_id,
           product_form,
           updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (gtin) DO UPDATE SET
           catalog_item_id = EXCLUDED.catalog_item_id,
           product_form = EXCLUDED.product_form,
           updated_at = EXCLUDED.updated_at"#;

/// `catalog.catalog-item.gtin-unlinked`.
pub const GTIN_UNLINKED: &str = r#"DELETE FROM inventory_catalog_gtins WHERE gtin = $1"#;

/// `reopenChannelSkuLinksForCatalogItem`.
pub const REOPEN: &str = r#"WITH fenced AS MATERIALIZED (
       SELECT fence.account_id, fence.provider_key, fence.sku_id
       FROM inventory_channel_sku_fences AS fence
       JOIN inventory_channel_sku_links AS affected
         ON affected.account_id = fence.account_id AND affected.provider_key = fence.provider_key
        AND affected.sku_id = fence.sku_id
       WHERE affected.catalog_item_id = $1 AND affected.state IN ('matched', 'needs-you', 'excluded')
       ORDER BY fence.account_id, length(fence.sku_id), fence.sku_id
       FOR UPDATE OF fence
     )
     UPDATE inventory_channel_sku_links AS link SET
       state = 'matching', reason = NULL, catalog_item_id = NULL, dimension_id = NULL,
       question_options = '[]'::jsonb, selected_options = '[]'::jsonb, product_id = NULL,
       seller_selection = '[]'::jsonb, form_evidence = NULL, raw_candidate = NULL,
       attempts = 0, claim_generation = link.claim_generation + 1,
       next_attempt_at = $2, revision = link.revision + 1, updated_at = GREATEST(link.updated_at, $2::timestamptz)
     FROM fenced
     WHERE link.account_id = fenced.account_id AND link.provider_key = fenced.provider_key
       AND link.sku_id = fenced.sku_id
       AND link.catalog_item_id = $1 AND link.state IN ('matched', 'needs-you', 'excluded')"#;

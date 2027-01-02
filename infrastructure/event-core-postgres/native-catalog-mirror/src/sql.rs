//! `catalog-mirror.ts`'s statements. [`statements!`] substitutes a consumer's
//! four mirror tables for its `${tables.*}` placeholders; `tests.rs`
//! re-derives every statement from the TypeScript source.

/// One consumer's statements, in the source's order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Statements {
    /// `loadNameMap` over the dimensions.
    pub names: &'static str,
    /// `buildVersionSchema`'s blueprint read.
    pub blueprint: &'static str,
    /// `buildVersionSchema`'s option read.
    pub choices: &'static str,
    /// `refreshCatalogMirrorItem`'s item read.
    pub item: &'static str,
    /// `refreshCatalogMirrorItem`'s write.
    pub item_schema: &'static str,
    /// `refreshCatalogMirrorItemsByBlueprint`, which the consumers run in pages.
    pub blueprint_schema: &'static str,
    /// A blueprint's items behind one, for `blueprint_schema` in pages.
    pub page_items: &'static str,
    /// `blueprint_schema` for a page of its items.
    pub page_schema: &'static str,
    /// `findBlueprintIdsByDimension`.
    pub by_dimension: &'static str,
    /// `findBlueprintIdsByDimensionOption`.
    pub by_option: &'static str,
    /// `setItemStatusHandler`: retired and archived.
    pub item_status: &'static str,
    /// `upsertDimension`.
    pub dimension: &'static str,
    /// `upsertDimensionOption`.
    pub option: &'static str,
    /// `catalog.catalog-item.created`.
    pub item_created: &'static str,
    /// `catalog.catalog-item.blueprint-assigned`.
    pub blueprint_assigned: &'static str,
    /// `catalog.catalog-item.published`.
    pub item_published: &'static str,
    /// `catalog.blueprint.created` with draft status.
    pub blueprint_created_draft: &'static str,
    /// `catalog.blueprint.created` without draft status.
    pub blueprint_created: &'static str,
    /// `catalog.blueprint.revised` with draft status.
    pub blueprint_revised_draft: &'static str,
    /// `catalog.blueprint.revised` without draft status.
    pub blueprint_revised: &'static str,
    /// `catalog.blueprint.dimensions-set`.
    pub blueprint_rules: &'static str,
    /// `catalog.blueprint.product-resolution-rules-set`.
    pub blueprint_order: &'static str,
    /// `catalog.blueprint.published` with draft status.
    pub blueprint_published_draft: &'static str,
    /// `catalog.blueprint.published` without draft status.
    pub blueprint_published: &'static str,
    /// `catalog.catalog-item.metadata-revised`.
    pub metadata_revised: &'static str,
    /// `catalog.catalog-item.display-identity-resolved`.
    pub display_identity: &'static str,
}

/// The statements for a consumer's items, blueprints, dimensions and
/// dimension options tables, given as string literals.
#[macro_export]
macro_rules! statements {
    ($items:literal, $blueprints:literal, $dimensions:literal, $options:literal $(,)?) => {
        $crate::sql::Statements {
            names: concat!(r#"SELECT dimension_id AS id, name AS name FROM "#, $dimensions, r#" WHERE dimension_id = ANY($1)"#),
            blueprint: concat!(r#"SELECT * FROM "#, $blueprints, r#" WHERE blueprint_id = $1"#),
            choices: concat!(r#"SELECT option_id, code, label_i18n, label, applies_when
           FROM "#, $options, r#"
           WHERE option_id = ANY($1)"#),
            item: concat!(r#"SELECT catalog_item_id, language_code, title, subtitle, blueprint_id, status, updated_at
     FROM "#, $items, r#"
     WHERE catalog_item_id = $1"#),
            item_schema: concat!(r#"UPDATE "#, $items, r#"
     SET product_schema = $2,
         updated_at = $3
     WHERE catalog_item_id = $1"#),
            blueprint_schema: concat!(r#"UPDATE "#, $items, r#"
     SET product_schema = $2::jsonb,
         updated_at = "#, $items, r#".updated_at
     WHERE blueprint_id = $1
       AND product_schema IS DISTINCT FROM $2::jsonb"#),
            page_items: concat!("SELECT catalog_item_id FROM ", $items, "
     WHERE blueprint_id = $1 AND catalog_item_id > $2 ORDER BY catalog_item_id"),
            page_schema: concat!(r#"UPDATE "#, $items, r#"
     SET product_schema = $3::text::jsonb,
         updated_at = "#, $items, r#".updated_at
     WHERE catalog_item_id = ANY($1)
       AND blueprint_id = $2
       AND product_schema IS DISTINCT FROM $3::text::jsonb"#),
            by_dimension: concat!(r#"SELECT blueprint_id
     FROM "#, $blueprints, r#"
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
     ORDER BY blueprint_id ASC"#),
            by_option: concat!(r#"SELECT blueprint_id
     FROM "#, $blueprints, r#"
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
     ORDER BY blueprint_id ASC"#),
            item_status: concat!(r#"UPDATE "#, $items, r#"
         SET status = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#),
            dimension: concat!(r#"INSERT INTO "#, $dimensions, r#" (
         dimension_id,
         name,
         updated_at
       ) VALUES ($1, $2, $3)
       ON CONFLICT (dimension_id) DO UPDATE SET
         name = EXCLUDED.name,
         updated_at = EXCLUDED.updated_at"#),
            option: concat!(r#"INSERT INTO "#, $options, r#" (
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
         applies_when = COALESCE($7::jsonb, "#, $options, r#".applies_when)"#),
            item_created: concat!(r#"INSERT INTO "#, $items, r#" (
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
           updated_at = EXCLUDED.updated_at"#),
            blueprint_assigned: concat!(r#"UPDATE "#, $items, r#"
         SET blueprint_id = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#),
            item_published: concat!(r#"UPDATE "#, $items, r#"
         SET status = $2,
             updated_at = $3
         WHERE catalog_item_id = $1"#),
            blueprint_created_draft: concat!(r#"INSERT INTO "#, $blueprints, r#" (
             blueprint_id,
             name,
             status,
             updated_at
           ) VALUES ($1, $2, 'draft', $3)
           ON CONFLICT (blueprint_id) DO UPDATE SET
             name = EXCLUDED.name,
             updated_at = EXCLUDED.updated_at"#),
            blueprint_created: concat!(r#"INSERT INTO "#, $blueprints, r#" (
           blueprint_id,
           name,
           updated_at
         ) VALUES ($1, $2, $3)
         ON CONFLICT (blueprint_id) DO UPDATE SET
           name = EXCLUDED.name,
           updated_at = EXCLUDED.updated_at"#),
            blueprint_revised_draft: concat!(r#"INSERT INTO "#, $blueprints, r#" (
             blueprint_id,
             name,
             status,
             updated_at
           ) VALUES (
             $1,
             $2,
             COALESCE((SELECT status FROM "#, $blueprints, r#" WHERE blueprint_id = $1), 'draft'),
             $3
           )
           ON CONFLICT (blueprint_id) DO UPDATE SET
             name = EXCLUDED.name,
             updated_at = EXCLUDED.updated_at"#),
            blueprint_revised: concat!(r#"INSERT INTO "#, $blueprints, r#" (
             blueprint_id,
             name,
             updated_at
           ) VALUES ($1, $2, $3)
           ON CONFLICT (blueprint_id) DO UPDATE SET
             name = EXCLUDED.name,
             updated_at = EXCLUDED.updated_at"#),
            blueprint_rules: concat!(r#"UPDATE "#, $blueprints, r#"
         SET dimension_rules = $2,
             updated_at = $3
         WHERE blueprint_id = $1"#),
            blueprint_order: concat!(r#"UPDATE "#, $blueprints, r#"
         SET canonical_dimension_order = $2,
             updated_at = $3
         WHERE blueprint_id = $1"#),
            blueprint_published_draft: concat!(r#"UPDATE "#, $blueprints, r#"
           SET status = 'active',
               updated_at = $2
           WHERE blueprint_id = $1"#),
            blueprint_published: concat!(r#"UPDATE "#, $blueprints, r#"
           SET updated_at = $2
           WHERE blueprint_id = $1"#),
            metadata_revised: concat!(r#"UPDATE "#, $items, r#"
         SET language_code = $2,
             title = $3,
             subtitle = $4,
             updated_at = $5
         WHERE catalog_item_id = $1"#),
            display_identity: concat!(r#"UPDATE "#, $items, r#"
         SET language_code = $2,
             title = $3,
             subtitle = $4,
             updated_at = $5
         WHERE catalog_item_id = $1"#),
        }
    };
}

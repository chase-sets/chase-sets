use crate::{CategoryStatus, ItemStatus, Plan, Refresh, Write, items};
use serde::Serialize;

const CREATE: &str = "INSERT INTO discovery_category_catalog_categories
    (category_id, key, slug, name, description, parent_category_id, display_order, updated_at, status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'draft') ON CONFLICT (category_id) DO UPDATE SET
    key=EXCLUDED.key, slug=EXCLUDED.slug, name=EXCLUDED.name, description=EXCLUDED.description,
    parent_category_id=EXCLUDED.parent_category_id, display_order=EXCLUDED.display_order, updated_at=EXCLUDED.updated_at";
// Both CTEs use the pre-update statement snapshot. Missing categories and
// unchanged or empty previous slugs never produce a redirect.
const REVISE: &str = "WITH revised AS (
    UPDATE discovery_category_catalog_categories SET key=$2, slug=$3, name=$4, description=$5,
    parent_category_id=$6, display_order=$7, updated_at=$8 WHERE category_id=$1 RETURNING category_id, slug, updated_at
    ) INSERT INTO discovery_slug_redirects (entity_kind, slug, entity_id, target_slug, updated_at)
    SELECT 'category', old.slug, revised.category_id, revised.slug, revised.updated_at FROM revised
    JOIN discovery_category_catalog_categories old USING (category_id) WHERE old.slug <> '' AND old.slug <> revised.slug
    ON CONFLICT (entity_kind,slug) DO UPDATE SET entity_id=EXCLUDED.entity_id,
    target_slug=EXCLUDED.target_slug, updated_at=EXCLUDED.updated_at";
const STATUS: &str = "UPDATE discovery_category_catalog_categories SET status=$1, updated_at=$2 WHERE category_id=$3";

// A category's active items, counted. Every one of them is read.
macro_rules! counted {
    () => {
        "(SELECT count(*) FROM discovery_category_catalog_items i WHERE i.status='active'
            AND i.category_ids @> jsonb_build_array(c.category_id))"
    };
}

// The stored count and what the item's change adds to it. `$change` compares the item's row
// `i` with the change, so the statement runs before the one that writes that row. Without a
// stored count the items are counted, as they still are then.
macro_rules! moved {
    ($change:literal) => {
        concat!(
            "COALESCE((SELECT stored.item_count FROM discovery_categories stored WHERE stored.category_id=c.category_id), ",
            counted!(),
            ") + COALESCE((SELECT ", $change, " FROM discovery_category_catalog_items i WHERE i.catalog_item_id=$2), 0)"
        )
    };
}

// Materialize only the IDs requested by this plan, including deleting an
// orphaned output when the requested category has no corresponding source.
macro_rules! refresh {
    ($targets:literal, $count:expr) => {
        concat!("WITH targets(id) AS (", $targets, "), removed AS (
            DELETE FROM discovery_categories d USING targets t WHERE d.category_id=t.id AND NOT EXISTS
            (SELECT 1 FROM discovery_category_catalog_categories c WHERE c.category_id=t.id))
            INSERT INTO discovery_categories (category_id,key,slug,name,description,status,parent_category_id,
            parent_category,display_order,item_count,updated_at)
            SELECT c.category_id,c.key,c.slug,c.name,c.description,c.status,c.parent_category_id,
            CASE WHEN p.category_id IS NOT NULL THEN jsonb_build_object('categoryId',p.category_id,'name',p.name) END,
            c.display_order,", $count, ",c.updated_at
            FROM discovery_category_catalog_categories c LEFT JOIN discovery_category_catalog_categories p
            ON c.parent_category_id <> '' AND p.category_id=c.parent_category_id WHERE c.category_id IN (SELECT id FROM targets)
            ON CONFLICT (category_id) DO UPDATE SET key=EXCLUDED.key,slug=EXCLUDED.slug,name=EXCLUDED.name,
            description=EXCLUDED.description,status=EXCLUDED.status,parent_category_id=EXCLUDED.parent_category_id,
            parent_category=EXCLUDED.parent_category,display_order=EXCLUDED.display_order,item_count=EXCLUDED.item_count,
            updated_at=EXCLUDED.updated_at")
    };
}

const CATEGORY: &str = refresh!("SELECT $1::text", counted!());
const CATEGORY_AND_CHILDREN: &str = refresh!(
    "SELECT $1::text UNION ALL SELECT category_id
            FROM discovery_category_catalog_categories WHERE parent_category_id=$1",
    counted!()
);
// A category an item has more than once counts it once.
const ITEM_ASSIGNED: &str = refresh!(
    "SELECT $1::text",
    moved!("(i.status='active' AND NOT i.category_ids @> jsonb_build_array($1::text))::int")
);
const ITEM_REMOVED: &str = refresh!(
    "SELECT $1::text",
    moved!("-(i.status='active' AND i.category_ids @> jsonb_build_array($1::text))::int")
);
const ITEM_STATUS: &str = refresh!(
    "SELECT elem #>> '{}' FROM discovery_category_catalog_items,
            LATERAL jsonb_array_elements(category_ids) elem WHERE catalog_item_id=$2 AND jsonb_typeof(elem)='string'",
    moved!("($1::text='active')::int - (i.status='active')::int")
);

#[derive(Clone, Copy, Serialize)]
#[serde(untagged)]
pub enum Bind<'a> {
    Text(&'a str),
    Nullable(Option<&'a str>),
    Integer(i32),
}

/// Emit in execution order; every statement must use the supplied event transaction. A change of
/// a category counts its items; a change of an item adds to the stored count or takes from it.
pub fn apply<E>(
    plan: &Plan,
    mut execute: impl FnMut(&'static str, &[Bind<'_>]) -> Result<(), E>,
) -> Result<(), E> {
    use Bind::{Integer, Nullable, Text};
    let id = Text(&plan.id);
    let at = Text(&plan.recorded_at);
    let item_status = |status: &ItemStatus| match status {
        ItemStatus::Active => "active",
        ItemStatus::Archived => "archived",
    };
    // These compare the item's row with its change, so they come before it.
    match &plan.write {
        Write::AppendCategory(c) => execute(ITEM_ASSIGNED, &[Text(c), id])?,
        Write::RemoveAllCategory(c) => execute(ITEM_REMOVED, &[Text(c), id])?,
        Write::SetItemStatus(s) => execute(ITEM_STATUS, &[Text(item_status(s)), id])?,
        _ => {}
    }
    match &plan.write {
        Write::UpsertDraftCategory(s) | Write::ReviseCategory(s) => execute(
            if matches!(plan.write, Write::ReviseCategory(_)) {
                REVISE
            } else {
                CREATE
            },
            &[
                id,
                Text(&s.key),
                Text(&s.slug),
                Text(&s.name),
                Text(&s.description),
                Nullable(s.parent_category_id.as_deref()),
                Integer(s.display_order),
                at,
            ],
        )?,
        Write::SetCategoryStatus(s) => execute(
            STATUS,
            &[
                Text(match s {
                    CategoryStatus::Active => "active",
                    CategoryStatus::Deprecated => "deprecated",
                    CategoryStatus::Archived => "archived",
                }),
                at,
                id,
            ],
        )?,
        Write::UpsertDraftItem => execute(items::CREATE, &[id, at])?,
        Write::AppendCategory(c) => execute(items::ASSIGN, &[Text(c), at, id])?,
        Write::RemoveAllCategory(c) => execute(items::REMOVE, &[Text(c), at, id])?,
        Write::SetItemStatus(s) => execute(items::STATUS, &[Text(item_status(s)), at, id])?,
    }
    match plan.refresh() {
        // An item's categories are refreshed above.
        Refresh::Category(_) if matches!(plan.write, Write::UpsertDraftCategory(_)) => {
            execute(CATEGORY, &[id])
        }
        Refresh::CategoryAndDirectChildren(_) => execute(CATEGORY_AND_CHILDREN, &[id]),
        _ => Ok(()),
    }
}

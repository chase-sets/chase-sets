//! What keeps a draft from being archived: published records that use it. `draft-archive.ts`.

use crate::{Refused, Stop, table::Row};
use chase_sets_api_mounts::rows::{self, Bind};
use chase_sets_event_store::Pool;

/// The published records that use one of a kind, by what they are called.
pub const CATEGORY: &str = "SELECT 'category' AS kind, name FROM catalog_admin_category_list_pages WHERE parent_category_id = $1 AND status IN ('active', 'deprecated') UNION ALL SELECT 'item', title FROM catalog_items WHERE category_ids ? $1 AND status = 'active' UNION ALL SELECT 'display template', name FROM catalog_display_templates WHERE target_kind = 'category' AND target_id = $1 AND status = 'active' UNION ALL SELECT 'product measure profile', name FROM catalog_product_measure_profiles WHERE match_category_ids ? $1 AND status <> 'archived'";
pub const BLUEPRINT: &str = "SELECT 'item' AS kind, title AS name FROM catalog_items WHERE blueprint_id = $1 AND status = 'active' UNION ALL SELECT 'display template', name FROM catalog_display_templates WHERE target_kind = 'blueprint' AND target_id = $1 AND status = 'active' UNION ALL SELECT 'product measure profile', name FROM catalog_product_measure_profiles WHERE match_blueprint_id = $1 AND status <> 'archived'";
pub const ITEM: &str = "SELECT 'item' AS kind, title AS name FROM catalog_items WHERE status = 'active' AND catalog_item_id IN ( SELECT container_catalog_item_id FROM catalog_resolved_product_contents WHERE contained_catalog_item_id = $1 ) UNION ALL SELECT 'display template', name FROM catalog_display_templates WHERE target_kind = 'catalog-item' AND target_id = $1 AND status = 'active'";

/// `assertDraftIsUnused`
pub async fn none(db: &Pool, uses: &str, id: &str) -> Result<(), Stop> {
    let sql = format!(
        "SELECT kind, name, COUNT(*) OVER ()::integer AS total FROM ({uses}) AS uses ORDER BY kind, name LIMIT 3"
    );
    let rows = rows::all(db, &sql, &[Bind::Text(id)]).await?;
    match told(&rows).ok_or_else(rows::unread)? {
        None => Ok(()),
        Some(told) => Err(Refused(told).into()),
    }
}

/// What a caller is told about these uses, the first few of all there are. None for a row that
/// cannot be read.
fn told(rows: &[Row]) -> Option<Option<String>> {
    let Some(first) = rows.first() else {
        return Some(None);
    };
    let text = |row: &Row, column: &str| Some(row.get(column)?.as_str()?.to_owned());
    let named = rows
        .iter()
        .map(|row| Some(format!("{} \"{}\"", text(row, "kind")?, text(row, "name")?)));
    let named = named.collect::<Option<Vec<_>>>()?.join(", ");
    let more = match first.get("total")?.as_u64()? as usize - rows.len() {
        0 => String::new(),
        more => format!(" and {more} more"),
    };
    Some(Some(format!(
        "This draft can't be archived because something published uses it: {named}{more}."
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn rows(names: &[&str], total: usize) -> Vec<Row> {
        let row = |name: &&str| match json!({ "kind": "item", "name": name, "total": total }) {
            Value::Object(row) => row,
            _ => unreachable!("a row is an object"),
        };
        names.iter().map(row).collect()
    }

    #[test]
    fn a_refusal_names_the_first_few_uses_and_counts_the_rest() {
        assert_eq!(told(&[]), Some(None));
        let one = "This draft can't be archived because something published uses it: item \"Box\".";
        assert_eq!(told(&rows(&["Box"], 1)), Some(Some(one.into())));
        let many = told(&rows(&["A", "B", "C"], 5)).unwrap().unwrap();
        assert!(many.ends_with(": item \"A\", item \"B\", item \"C\" and 2 more."));
        assert_eq!(told(&[Row::new()]), None);
    }
}

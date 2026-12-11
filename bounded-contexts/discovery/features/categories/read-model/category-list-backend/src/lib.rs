pub mod detail;

use serde::{Deserialize, Serialize};
use serde_json::Value;

const BY_STATUS: &str = "SELECT category_id, key, slug, name, description, status, \
    parent_category_id, parent_category, display_order, item_count, updated_at \
    FROM discovery_categories WHERE status = $1 ORDER BY display_order ASC";
const BY_STATUS_AND_PARENT: &str = "SELECT category_id, key, slug, name, description, status, \
    parent_category_id, parent_category, display_order, item_count, updated_at \
    FROM discovery_categories WHERE status = $1 AND parent_category_id = $2 ORDER BY display_order ASC";

#[derive(Debug, PartialEq, Eq)]
pub struct CategoryListQuery<'a> {
    pub statement: &'static str,
    pub bindings: Vec<&'a str>,
}

/// Accepts decoded query values, not an HTTP URL. Empty values match omitted values.
pub fn category_list_query<'a>(
    status: Option<&'a str>,
    parent_category_id: Option<&'a str>,
) -> CategoryListQuery<'a> {
    let status = status
        .filter(|status| !status.is_empty())
        .unwrap_or("active");
    match parent_category_id.filter(|parent| !parent.is_empty()) {
        Some(parent) => CategoryListQuery {
            statement: BY_STATUS_AND_PARENT,
            bindings: vec![status, parent],
        },
        None => CategoryListQuery {
            statement: BY_STATUS,
            bindings: vec![status],
        },
    }
}

#[derive(Debug, Deserialize, Serialize)]
pub struct CategoryListRow {
    pub category_id: String,
    pub key: String,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub status: String,
    pub parent_category_id: Option<String>,
    pub parent_category: Option<Value>,
    pub display_order: i32,
    pub item_count: i32,
    // The parity bridge passes the incumbent PostgreSQL client's UTC JSON timestamp.
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
pub struct CategoryListResponse {
    pub items: Vec<CategoryListRow>,
    pub total: usize,
    pub count: usize,
}

pub fn category_list_response(rows: Vec<CategoryListRow>) -> CategoryListResponse {
    let items: Vec<_> = rows.into_iter().filter(|row| row.item_count > 0).collect();
    CategoryListResponse {
        total: items.len(),
        count: items.len(),
        items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn binds_first_decoded_values_without_case_folding_or_trimming() {
        for (status, parent) in [(None, None), (Some(""), Some(""))] {
            assert_eq!(
                category_list_query(status, parent),
                CategoryListQuery {
                    statement: BY_STATUS,
                    bindings: vec!["active"],
                }
            );
        }
        assert_eq!(
            category_list_query(Some("Archived"), Some(" parent ")),
            CategoryListQuery {
                statement: BY_STATUS_AND_PARENT,
                bindings: vec!["Archived", " parent "],
            }
        );
        assert_eq!(category_list_query(Some(" "), None).bindings, vec![" "]);
    }

    #[test]
    fn keeps_database_order_and_exact_wire_fields_for_nonempty_categories() {
        let root = json!({
            "category_id": "cat_root", "key": "cards", "slug": "trading-cards",
            "name": "Trading Cards", "description": "", "status": "active",
            "parent_category_id": null, "parent_category": null,
            "display_order": 40, "item_count": 4, "updated_at": "2026-02-04T00:10:11.123Z"
        });
        let mut child = root.clone();
        child["category_id"] = json!("cat_child");
        child["parent_category_id"] = json!("cat_root");
        child["parent_category"] = json!({"categoryId": "cat_root", "name": "Trading Cards"});
        child["display_order"] = json!(10);
        let mut zero = child.clone();
        zero["item_count"] = json!(0);
        let mut negative = child.clone();
        negative["item_count"] = json!(-1);
        let rows = serde_json::from_value(json!([zero, negative, child, root])).unwrap();

        assert_eq!(
            serde_json::to_value(category_list_response(rows)).unwrap(),
            json!({"items": [child, root], "total": 2, "count": 2})
        );
        assert_eq!(
            serde_json::to_value(category_list_response(vec![])).unwrap(),
            json!({"items": [], "total": 0, "count": 0})
        );
    }
}

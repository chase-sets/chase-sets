use crate::CategoryListRow;
use serde::Serialize;
use serde_json::{Value, json};

const BY_REFERENCE: &str = "SELECT category.* FROM discovery_categories AS category \
    LEFT JOIN discovery_slug_redirects AS redirect ON redirect.entity_kind = 'category' AND redirect.slug = $1 \
    WHERE category.slug = $1 OR category.category_id = $1 OR category.category_id = redirect.entity_id \
    OR category.slug = redirect.target_slug ORDER BY (category.slug = $1) DESC, (category.category_id = $1) DESC LIMIT 1";

/// Like Hono's path parameter, the reference is already percent-decoded.
pub fn category_detail_query(reference: &str) -> (&'static str, [&str; 1]) {
    (BY_REFERENCE, [reference])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetailResponse {
    status: u16,
    content_type: &'static str,
    body: Value,
}

impl DetailResponse {
    pub fn into_parts(self) -> (u16, Value) {
        (self.status, self.body)
    }
}

pub fn category_detail_response(winner: Option<CategoryListRow>) -> DetailResponse {
    let (status, body) = match winner.filter(|row| row.item_count > 0) {
        Some(row) => (200, json!(row)),
        None => (
            404,
            json!({"error": {"code": "not_found", "message": "Category not found."}}),
        ),
    };
    DetailResponse {
        status,
        content_type: "application/json",
        body,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_the_decoded_reference_verbatim() {
        assert_eq!(category_detail_query(" Cards/+ ").1, [" Cards/+ "]);
    }

    #[test]
    fn missing_winner_is_a_json_not_found() {
        let response = category_detail_response(None);
        assert_eq!(response.status, 404);
        assert_eq!(response.content_type, "application/json");
        assert_eq!(response.body["error"]["code"], "not_found");
    }
}

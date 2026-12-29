//! The printings of the items a page names, for a page whose own context does not keep them.

use crate::told;
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_discovery_suggestions::query_parameter;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::{HeaderValue, StatusCode, header::CACHE_CONTROL};
use serde_json::{Map, Value, json};

const MOST: usize = 250;
/// `discovery.features.search.api.route.card.variants.count`
pub const HOW_MANY: &str = "Ask for the printings of 1 to 250 items.";

const PRINTINGS: &str = r#"
SELECT catalog_item_id, card_variant
FROM (
  SELECT printed.catalog_item_id, CASE WHEN printed.blueprint_id IN ('bpr_seed_pokemon_card_single', 'bpr_seed_magic_card_print', 'bpr_seed_one_piece_card_print', 'bpr_seed_lorcana_card_print', 'bpr_seed_yugioh_card_print') THEN nullif(btrim(jsonb_path_query_first(printed.field_filter_values, '$[*] ? (@.fieldId == "fld_seed_card_variant").valueLabel') #>> '{}'), '') END AS card_variant
  FROM discovery_search_items AS printed
  WHERE printed.catalog_item_id = ANY($1::text[]) AND printed.status = 'active'
) AS item
WHERE card_variant IS NOT NULL
ORDER BY catalog_item_id"#;

/// Each item once. There may not be more of them than `MOST`, nor none.
fn named(query: &Query) -> Option<Vec<String>> {
    let ids = query_parameter(query.raw(), "catalogItemIds")?;
    let mut items: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for id in ids.split(',').map(js::trim) {
        if !id.is_empty() && seen.insert(id) {
            items.push(id.to_owned());
        }
    }
    (1..=MOST).contains(&items.len()).then_some(items)
}

/// What was found is anyone's, and may be kept for a while.
pub async fn printings(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let Some(items) = named(query) else {
        let status = StatusCode::BAD_REQUEST;
        return Ok(Answer::error(status, "validation_failed", HOW_MANY));
    };
    let items: Vec<&str> = items.iter().map(String::as_str).collect();
    let found = rows::all(db, PRINTINGS, &[Bind::Texts(&items)]).await?;
    let found: Vec<Map<String, Value>> = found;
    let mut answer = told(200, json!({ "items": found }))?;
    let kept = HeaderValue::from_static("public, max-age=60, stale-while-revalidate=300");
    answer.headers.push((CACHE_CONTROL, kept));
    Ok(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_discovery_search_paging::lexical::card_variant_column;

    #[test]
    fn a_printing_is_what_a_search_tells() {
        let column = card_variant_column("");
        let (_, printing) = column.split_once("(SELECT ").unwrap();
        let (printing, _) = printing.split_once(" FROM ").unwrap();
        assert!(PRINTINGS.contains(&format!("{printing} AS card_variant")));
    }

    #[test]
    fn each_item_is_asked_for_once_and_there_are_not_too_many() {
        let named = |query: &str| named(&Query::parse(Some(query)));
        assert_eq!(
            named("catalogItemIds=cit_1,%20cit_2,,cit_1%EF%BB%BF"),
            Some(vec!["cit_1".into(), "cit_2".into()])
        );
        let ids = |count: usize| {
            let ids: Vec<String> = (0..count).map(|n| n.to_string()).collect();
            format!("catalogItemIds={},0", ids.join(","))
        };
        assert_eq!(named(&ids(MOST)).unwrap().len(), MOST);
        for none in ["", "catalogItemIds", "catalogItemIds=,%20,", &ids(MOST + 1)] {
            assert_eq!(named(none), None);
        }
    }
}

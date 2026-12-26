//! What an account keeps on the marketplace: its latest Saved Lists and its Product Alerts.

use crate::rows::{self, Bind};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::Pool;
use serde_json::{Map, Value, json};

const RECENT: &str = r#"
    SELECT list_id AS "listId", title, line_count AS "lineCount",
           tracked_unit_count AS "trackedUnitCount", list_version AS version,
           changed_at AS "changedAt"
    FROM discovery_saved_list_picker
    WHERE owner_account_id = $1 AND lifecycle = 'active'
    ORDER BY changed_at DESC, list_id DESC
    LIMIT 8"#;

const ALERTS: &str = "
    SELECT alert_id, account_id, market_side, catalog_catalog_item_id, product_id, selected_options,
           product_summary, threshold_amount::text AS threshold_amount, threshold_currency_code,
           status, created_at, updated_at
    FROM discovery_product_alert_pages
    WHERE account_id = $1 AND status <> 'deleted'
    ORDER BY updated_at DESC, alert_id DESC";

pub async fn recent_lists(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let found = rows::all(db, RECENT, &[Bind::Text(account)]).await?;
    Ok(Answer::ok(list(found)))
}

pub async fn alerts(db: &Pool, account: &str) -> Result<Answer, Failed> {
    let mut found = rows::all(db, ALERTS, &[Bind::Text(account)]).await?;
    for alert in &mut found {
        options_only(&mut alert["selected_options"]);
    }
    Ok(Answer::ok(list(found)))
}

/// Leaves the entries that name a dimension and an option. What is no list becomes an empty one.
fn options_only(selected: &mut Value) {
    if let Value::Array(entries) = selected {
        entries.retain(|entry| {
            let has = |name| entry.get(name).is_some();
            has("dimensionId") && has("optionId")
        });
    } else {
        *selected = json!([]);
    }
}

fn list(items: Vec<Map<String, Value>>) -> Value {
    json!({ "count": items.len(), "total": items.len(), "items": items })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_alert_keeps_the_options_that_name_both_halves() {
        let whole = json!({"dimensionId": "d", "optionId": null, "more": 1});
        for (stored, told) in [
            (
                json!([whole, {"optionId": "o"}, "text", [], null]),
                json!([whole]),
            ),
            (json!({"dimensionId": "d", "optionId": "o"}), json!([])),
            (json!(null), json!([])),
        ] {
            let mut selected = stored;
            options_only(&mut selected);
            assert_eq!(selected, told);
        }
    }
}

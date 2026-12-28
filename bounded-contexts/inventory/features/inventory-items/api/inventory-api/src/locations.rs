//! Where a seller keeps stock: `storage-locations/read-model/queries.ts` and the read of its
//! `route.ts`.

use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::json;

const MOST: i64 = 250;

fn sql(is_archived_too: bool, is_limited: bool) -> String {
    let current = if is_archived_too {
        ""
    } else {
        " AND is_archived = false"
    };
    let limit = if is_limited { " LIMIT $2" } else { "" };
    format!(
        "SELECT * FROM inventory_storage_locations WHERE account_id = $1{current} \
         ORDER BY is_archived ASC, name ASC{limit}"
    )
}

/// A limit as it must be written: no sign, no zero before it and nothing around it.
fn limit(given: &str) -> Option<i64> {
    let number: i64 = given.parse().ok()?;
    ((1..=MOST).contains(&number) && number.to_string() == given).then_some(number)
}

/// `GET /storage-locations`
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let given = query.get("limit");
    let limit = given.and_then(limit);
    if given.is_some() && limit.is_none() {
        let code = "invalid-request";
        return Ok(Answer::error(StatusCode::BAD_REQUEST, code, code));
    }
    let mut binds = vec![Bind::Text(account)];
    binds.extend(limit.map(Bind::Whole));
    let is_archived_too = query.get("includeArchived") == Some("true");
    let items = rows::all(db, &sql(is_archived_too, limit.is_some()), &binds).await?;
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": count, "count": count }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_is_read_only_as_it_must_be_written() {
        for (given, read) in [
            ("1", Some(1)),
            ("250", Some(250)),
            ("0", None),
            ("251", None),
            ("", None),
            ("+5", None),
            ("05", None),
            ("5 ", None),
            ("5\n", None),
            ("5.0", None),
            ("\u{665}", None),
        ] {
            assert_eq!(limit(given), read, "{given:?}");
        }
    }
}

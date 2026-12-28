//! Where a seller keeps stock: `storage-locations/read-model/queries.ts` and the read of its
//! `route.ts`.

use crate::counted;
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::json;

const MOST: i64 = 250;

/// The places a caller asks about, on every page.
fn asked(is_archived_too: bool) -> &'static str {
    if is_archived_too {
        "FROM inventory_storage_locations WHERE account_id = $1"
    } else {
        "FROM inventory_storage_locations WHERE account_id = $1 AND is_archived = false"
    }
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
    let asked = asked(query.get("includeArchived") == Some("true"));
    let page = limit.map_or("", |_| " LIMIT $2");
    let sql = format!("SELECT * {asked} ORDER BY is_archived ASC, name ASC{page}");
    let items = rows::all(db, &sql, &binds).await?;
    let count = items.len() as i64;
    // A full page may have left places out. Any other is all of them.
    let total = if limit == Some(count) {
        let sql = format!("SELECT COUNT(*)::integer AS total {asked}");
        counted(rows::all(db, &sql, &binds[..1]).await?.first(), "total")?
    } else {
        count
    };
    Ok(Answer::ok(
        json!({ "items": items, "total": total, "count": count }),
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

//! The accounts: `accounts/api/route.ts` and `accounts/read-model/queries.ts`.

use crate::{
    Row, history, id,
    list::{List, asked, told},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::Value;

pub const NOT_FOUND: &str = "Account not found.";

/// `accountPublicColumns`: not what was done to enforce a policy.
pub const COLUMNS: &str = "account_id, name, display_name, account_type, status, badges, founder_number, \
    founders_window_started_at, founders_window_ends_at, updated_at";
/// `accountBadgeKeys`
pub const BADGES: [&str; 3] = ["founding-account", "manual-payout-review", "trusted-seller"];

pub const ACCOUNTS: List = List {
    columns: COLUMNS,
    from: "identity_accounts",
    status: "status",
    searched: &["name", "display_name"],
    order: "display_name ASC",
};

/// `GET /accounts`. Only an administrator has more than one.
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    if !is_admin {
        let own: Vec<Row> = read(db, &caller.account_id).await?.into_iter().collect();
        let total = own.len() as i64;
        return Ok(told(own, total));
    }
    let search = asked(query, "search");
    let mut page = ACCOUNTS.page(db, query, None, search).await?;
    let items = page.body["items"].as_array_mut();
    for row in items.into_iter().flatten().filter_map(Value::as_object_mut) {
        hold_to_known_badges(row);
    }
    Ok(page)
}

/// The first `limit` accounts a search finds, and how many it does. An empty one finds all.
pub async fn found(db: &Pool, search: &str, limit: i64) -> Result<(Vec<Row>, i64), Failed> {
    let search = Some(search).filter(|search| !search.is_empty());
    let (mut rows, total) = ACCOUNTS.rows(db, None, None, search, (limit, 0)).await?;
    rows.iter_mut().for_each(hold_to_known_badges);
    Ok((rows, total))
}

/// `GET /accounts/{id}`
pub async fn one(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
) -> Result<Answer, Failed> {
    let account = match id(given, "acc", "accountId") {
        Ok(account) => account,
        Err(refused) => return Ok(refused),
    };
    if !is_admin && caller.account_id != account {
        return Ok(crate::forbidden());
    }
    let row = read(db, account).await?;
    Ok(crate::found(row, NOT_FOUND))
}

/// `getAccountForRead`: an account by its row, or by its stream while it has none.
pub async fn read(db: &Pool, account: &str) -> Result<Option<Row>, Failed> {
    match row(db, account).await? {
        Some(row) => Ok(Some(row)),
        None => history::account(db, account).await,
    }
}

/// `getAccount`: an account by its row alone.
pub async fn row(db: &Pool, account: &str) -> Result<Option<Row>, Failed> {
    let sql = ACCOUNTS.one("account_id");
    let mut row = rows::all(db, &sql, &[Bind::Text(account)]).await?.pop();
    if let Some(row) = &mut row {
        hold_to_known_badges(row);
    }
    Ok(row)
}

/// `normalizeAccountBadges`
fn hold_to_known_badges(row: &mut Row) {
    let badges = row.get("badges").and_then(Value::as_array);
    let badges = badges.into_iter().flatten().filter_map(Value::as_str);
    let known: Vec<&str> = badges.filter(|badge| BADGES.contains(badge)).collect();
    let known = Value::from(known);
    row.insert("badges".into(), known);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_known_badges_are_told_in_the_order_they_are_kept() {
        for (kept, told) in [
            (json!([]), json!([])),
            (json!({ "a": 1 }), json!([])),
            (
                json!(["trusted-seller", 1, "other", "founding-account"]),
                json!(["trusted-seller", "founding-account"]),
            ),
        ] {
            let row = json!({ "account_id": "acc_1", "badges": kept, "status": "active" });
            let Value::Object(mut row) = row else {
                unreachable!()
            };
            hold_to_known_badges(&mut row);
            let want = json!({ "account_id": "acc_1", "badges": told, "status": "active" });
            assert_eq!(Value::Object(row).to_string(), want.to_string());
        }
    }
}

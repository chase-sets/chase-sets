//! What a caller is shown as: `GET /current-actor-display` of `api.ts` and `buildCurrentActorDisplay`.

use crate::{Row, accounts, history, some};
use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

const MEMBERSHIP: &str = "SELECT membership_id, role_key FROM identity_memberships \
    WHERE user_id = $1 AND account_id = $2 AND status = 'active' ORDER BY updated_at DESC LIMIT 1";
const USER: &str = "SELECT display_name, primary_email FROM identity_users WHERE user_id = $1";

pub async fn current(db: &Pool, caller: &Caller, acting: &Acting) -> Result<Answer, Failed> {
    let account = accounts::read(db, &caller.account_id)
        .await?
        .unwrap_or_default();
    let (membership_id, role_key) = membership(db, caller, acting).await?;
    let user = Bind::Text(&caller.user_id);
    let row = rows::all(db, USER, &[user]).await?.pop();
    let user = user_shown(history::user(db, &caller.user_id).await?, row);
    let of = |name: &str| account.get(name).cloned().unwrap_or_default();
    let badges = account.get("badges").cloned();
    Ok(Answer::ok(json!({
        "account": {
            "account_id": caller.account_id,
            "display_name": of("display_name"),
            "name": of("name"),
            "badges": badges.unwrap_or_else(|| json!([])),
        },
        "membership": { "membership_id": membership_id, "role_key": role_key },
        "user": {
            "user_id": caller.user_id,
            "display_name": user.0,
            "primary_email": user.1,
        },
    })))
}

/// Where a user is reached by e-mail, as they are shown it.
pub async fn primary_email(db: &Pool, user: &str) -> Result<Option<String>, Failed> {
    let of = [Bind::Text(user)];
    let row = rows::all(db, USER, &of).await?.pop();
    let (_, email) = user_shown(history::user(db, user).await?, row);
    Ok(email.as_str().map(str::to_owned))
}

/// The caller's membership of the account by its row, by its stream while it has none, and else as
/// their session has it.
async fn membership(
    db: &Pool,
    caller: &Caller,
    acting: &Acting,
) -> Result<(String, String), Failed> {
    let of = [Bind::Text(&caller.user_id), Bind::Text(&caller.account_id)];
    if let Some(row) = rows::all(db, MEMBERSHIP, &of).await?.pop() {
        return Ok((
            crate::text(&row, "membership_id")?,
            crate::text(&row, "role_key")?,
        ));
    }
    let of = history::membership(db, &acting.membership_id).await?;
    let is_theirs = of.is_active
        && of.user_id.as_ref() == Some(&caller.user_id)
        && of.account_id.as_ref() == Some(&caller.account_id);
    let streamed = of.id.zip(of.role_key).filter(|_| is_theirs);
    Ok(streamed.unwrap_or_else(|| (acting.membership_id.clone(), acting.role_key.clone())))
}

/// A display name and an e-mail address. The stream is ahead of the row, which fills in for it.
fn user_shown(stream: Option<history::User>, row: Option<Row>) -> (Value, Value) {
    let row = row.unwrap_or_default();
    let of = |name: &str| row.get(name).cloned().unwrap_or_default();
    let Some(user) = stream else {
        return (of("display_name"), of("primary_email"));
    };
    let name = user.display_name.filter(|name| !name.is_empty());
    let name = name.or_else(|| some(row.get("display_name")).map(str::to_owned));
    let email = user.primary_email.map(Value::String);
    (name.into(), email.unwrap_or_else(|| of("primary_email")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_user_is_shown_as_their_stream_says_and_else_as_their_row() {
        let stream = |name: Option<&str>, email: Option<&str>| {
            Some(history::User {
                display_name: name.map(str::to_owned),
                primary_email: email.map(str::to_owned),
            })
        };
        let row = |name: &str, email: Value| {
            json!({ "display_name": name, "primary_email": email })
                .as_object()
                .cloned()
        };
        for (stream, row, shown) in [
            (None, None, json!([null, null])),
            (None, row("", Value::Null), json!(["", null])),
            (None, row("A", "a".into()), json!(["A", "a"])),
            (stream(Some("B"), None), None, json!(["B", null])),
            (
                stream(Some("B"), None),
                row("A", "a".into()),
                json!(["B", "a"]),
            ),
            (
                stream(Some(""), Some("")),
                row("A", "a".into()),
                json!(["A", ""]),
            ),
            (
                stream(None, Some("b")),
                row("", "a".into()),
                json!([null, "b"]),
            ),
        ] {
            let (name, email) = user_shown(stream, row);
            assert_eq!(json!([name, email]), shown);
        }
    }
}

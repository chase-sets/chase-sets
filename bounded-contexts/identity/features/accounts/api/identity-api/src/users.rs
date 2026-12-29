//! The people themselves: `users/api/route.ts` and `users/read-model/queries.ts`.

use crate::{
    Row, id,
    list::{List, asked, told},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;

pub const NOT_FOUND: &str = "User not found.";

/// All a row holds. A way to sign in is told by its id, which opens nothing.
pub const COLUMNS: &str = "user_id, display_name, given_name, family_name, primary_email, status, contact_methods, \
    auth_methods, password_credential_id, passkey_credential_ids, social_login_links, updated_at";

const USERS: List = List {
    columns: COLUMNS,
    from: "identity_users",
    status: "status",
    searched: &["display_name", "primary_email", "given_name", "family_name"],
    order: "display_name ASC",
};

/// `GET /users`. Only an administrator is told of others.
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    if is_admin {
        return USERS.page(db, query, None, asked(query, "search")).await;
    }
    let own: Vec<Row> = read(db, &caller.user_id).await?.into_iter().collect();
    let total = own.len() as i64;
    Ok(told(own, total))
}

/// `GET /users/{id}`
pub async fn one(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
) -> Result<Answer, Failed> {
    let user = match id(given, "usr", "userId") {
        Ok(user) => user,
        Err(refused) => return Ok(refused),
    };
    if !is_admin && caller.user_id != user {
        return Ok(crate::forbidden());
    }
    let row = read(db, user).await?;
    Ok(crate::found(row, NOT_FOUND))
}

async fn read(db: &Pool, user: &str) -> Result<Option<Row>, Failed> {
    let sql = format!("SELECT {COLUMNS} FROM identity_users WHERE user_id = $1");
    Ok(rows::all(db, &sql, &[Bind::Text(user)]).await?.pop())
}

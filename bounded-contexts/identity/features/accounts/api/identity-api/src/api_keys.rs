//! The keys programs sign in with: `api-keys/api/route.ts` and `api-keys/read-model/queries.ts`. A key is
//! known by its first characters. What proves one is in a table of its own and in its stream. Neither is
//! read here.

use crate::list::List;
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;

pub const NOT_FOUND: &str = "API key not found.";

pub const KEYS: List = List {
    columns: "api_keys.api_key_id, api_keys.user_id, users.display_name AS user_display_name, \
        users.primary_email AS user_primary_email, api_keys.name, api_keys.key_prefix, api_keys.status, \
        api_keys.last_used_at, api_keys.updated_at",
    from: "identity_api_keys AS api_keys \
        LEFT JOIN identity_users AS users ON users.user_id = api_keys.user_id",
    status: "api_keys.status",
    searched: &[
        "api_keys.name",
        "api_keys.user_id",
        "api_keys.key_prefix",
        "users.display_name",
        "users.primary_email",
    ],
    order: "api_keys.updated_at DESC",
};

/// The keys of those with a membership of an account, whatever became of it.
pub const OF_ACCOUNT: &str = "EXISTS (SELECT 1 FROM identity_memberships AS memberships \
    WHERE memberships.account_id = $1 AND memberships.user_id = api_keys.user_id)";

/// `GET /api-keys`. Anybody but an administrator has their own.
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    let own = ("api_keys.user_id = $1", caller.user_id.as_str());
    KEYS.scoped(db, query, is_admin, own, OF_ACCOUNT).await
}

/// `GET /api-keys/{id}`. Any text may be asked for, and one nobody has is told before whose it is.
pub async fn one(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
) -> Result<Answer, Failed> {
    let sql = KEYS.one("api_keys.api_key_id");
    let row = rows::all(db, &sql, &[Bind::Text(given)]).await?.pop();
    let own = ("user_id", caller.user_id.as_str());
    Ok(crate::owned(row, own, is_admin, NOT_FOUND))
}

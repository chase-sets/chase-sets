//! Who belongs to an account: `memberships/api/route.ts` and `memberships/read-model/queries.ts`.

use crate::list::List;
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;

pub const NOT_FOUND: &str = "Membership not found.";

pub const MEMBERSHIPS: List = List {
    columns: "memberships.membership_id, memberships.user_id, users.display_name AS user_display_name, \
        users.primary_email AS user_primary_email, memberships.account_id, \
        accounts.display_name AS account_display_name, accounts.name AS account_name, memberships.role_key, \
        memberships.role_permissions, memberships.status, memberships.updated_at",
    from: "identity_memberships AS memberships \
        LEFT JOIN identity_users AS users ON users.user_id = memberships.user_id \
        LEFT JOIN identity_accounts AS accounts ON accounts.account_id = memberships.account_id",
    status: "memberships.status",
    searched: &[
        "memberships.membership_id",
        "memberships.user_id",
        "users.display_name",
        "users.primary_email",
        "memberships.account_id",
        "accounts.display_name",
        "accounts.name",
        "memberships.role_key",
    ],
    order: "memberships.updated_at DESC",
};

/// `GET /memberships`
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    let of = "memberships.account_id = $1";
    let own = (of, caller.account_id.as_str());
    MEMBERSHIPS.scoped(db, query, is_admin, own, of).await
}

/// `GET /memberships/{id}`. Any text may be asked for, and one nobody has is told before whose it is.
pub async fn one(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
) -> Result<Answer, Failed> {
    let sql = MEMBERSHIPS.one("memberships.membership_id");
    let row = rows::all(db, &sql, &[Bind::Text(given)]).await?.pop();
    let own = ("account_id", caller.account_id.as_str());
    Ok(crate::owned(row, own, is_admin, NOT_FOUND))
}

//! Who is asked to join an account: `invitations/api/route.ts`, `getInvitationForRead` and
//! `invitations/read-model/queries.ts`. What proves an invitation is never read out of its stream.

use crate::{
    Row,
    commands::{Commands, Ended, refused},
    history, id,
    list::List,
    owners::{Invitation, event},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Invitation not found.";
const DECLINED: &str = "identity.invitation.declined";

pub const INVITATIONS: List = List {
    columns: "invitations.invitation_id, invitations.account_id, accounts.display_name AS account_display_name, \
        accounts.name AS account_name, invitations.email, invitations.role_key, invitations.status, \
        invitations.expires_at, invitations.accepted_by_user_id, \
        accepted_users.display_name AS accepted_by_user_display_name, \
        accepted_users.primary_email AS accepted_by_user_primary_email, invitations.updated_at",
    from: "identity_invitations AS invitations \
        LEFT JOIN identity_accounts AS accounts ON accounts.account_id = invitations.account_id \
        LEFT JOIN identity_users AS accepted_users ON accepted_users.user_id = invitations.accepted_by_user_id",
    status: "invitations.status",
    searched: &[
        "invitations.email",
        "invitations.role_key",
        "invitations.account_id",
        "accounts.display_name",
        "accounts.name",
        "accepted_users.display_name",
        "accepted_users.primary_email",
    ],
    order: "invitations.updated_at DESC",
};

/// `GET /invitations`
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    query: &Query,
) -> Result<Answer, Failed> {
    let of = "invitations.account_id = $1";
    let own = (of, caller.account_id.as_str());
    INVITATIONS.scoped(db, query, is_admin, own, of).await
}

/// `GET /invitations/{id}`. One nobody has is told before whose it is.
pub async fn one(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
) -> Result<Answer, Failed> {
    let invitation = match id(given, "ivt", "invitationId") {
        Ok(invitation) => invitation,
        Err(refused) => return Ok(refused),
    };
    let row = read(db, invitation).await?;
    let own = ("account_id", caller.account_id.as_str());
    Ok(crate::owned(row, own, is_admin, NOT_FOUND))
}

/// `getInvitationForRead`
async fn read(db: &Pool, invitation: &str) -> Result<Option<Row>, Failed> {
    let sql = INVITATIONS.one("invitations.invitation_id");
    let row = rows::all(db, &sql, &[Bind::Text(invitation)]).await?.pop();
    Ok(merged(history::invitation(db, invitation).await?, row))
}

/// `POST /invitations/:id/decline`, by who may manage it. Whoever is invited declines by what they were sent.
pub async fn decline(
    commands: &Commands<'_>,
    account: &str,
    is_admin: bool,
    id: &str,
) -> Result<Answer, Ended> {
    let row = read(commands.db, id).await?;
    let found = crate::owned(row, ("account_id", account), is_admin, NOT_FOUND);
    if found.status != StatusCode::OK {
        return Err(found.into());
    }
    let done = commands.carry_out(id, |invitation: &Invitation| {
        if invitation.account.is_none() {
            return Err(refused("Invitation must be created first."));
        }
        if invitation.status != "pending" {
            return Err(refused("Only pending invitations can change."));
        }
        Ok(Some(event(DECLINED, json!({}))))
    });
    Ok(Answer::ok(done.await?.told(id)))
}

/// `invitationRowFromState`: the stream is ahead of the row, which has the names and when it changed.
fn merged(stream: Option<history::Invitation>, row: Option<Row>) -> Option<Row> {
    let Some(stream) = stream else {
        return row;
    };
    let row = row.unwrap_or_default();
    let of = |name: &str| row.get(name).cloned().unwrap_or_default();
    let changed = match of("updated_at") {
        Value::Null => "".into(),
        changed => changed,
    };
    let told = [
        ("invitation_id", stream.id.into()),
        ("account_id", stream.account_id.into()),
        ("account_display_name", of("account_display_name")),
        ("account_name", of("account_name")),
        ("email", stream.email.into()),
        ("role_key", stream.role_key.into()),
        ("status", stream.status.into()),
        ("expires_at", stream.expires_at.into()),
        ("accepted_by_user_id", stream.accepted_by.into()),
        (
            "accepted_by_user_display_name",
            of("accepted_by_user_display_name"),
        ),
        (
            "accepted_by_user_primary_email",
            of("accepted_by_user_primary_email"),
        ),
        ("updated_at", changed),
    ];
    let told = told.into_iter();
    Some(told.map(|(name, value)| (name.to_owned(), value)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_stream_is_ahead_of_its_row_and_has_no_names() {
        let stream = history::Invitation {
            id: "ivt_1".into(),
            account_id: "acc_1".into(),
            email: "a@example.test".into(),
            role_key: "viewer".into(),
            status: "accepted",
            expires_at: "2".into(),
            accepted_by: Some("usr_1".into()),
        };
        let row = json!({
            "invitation_id": "ivt_1", "account_id": "acc_1", "account_display_name": "Shop", "account_name": null,
            "email": "a@example.test", "role_key": "viewer", "status": "pending", "expires_at": "1",
            "accepted_by_user_id": null, "accepted_by_user_display_name": null,
            "accepted_by_user_primary_email": null, "updated_at": "3",
        });
        let row = row.as_object().cloned();
        let told = |stream, row| merged(stream, row).map(|row| Value::Object(row).to_string());
        assert_eq!(told(None, None), None);
        assert_eq!(
            told(None, row.clone()),
            row.clone().map(|row| Value::Object(row).to_string())
        );
        assert_eq!(
            told(Some(stream.clone()), row).unwrap(),
            r#"{"invitation_id":"ivt_1","account_id":"acc_1","account_display_name":"Shop","account_name":null,"email":"a@example.test","role_key":"viewer","status":"accepted","expires_at":"2","accepted_by_user_id":"usr_1","accepted_by_user_display_name":null,"accepted_by_user_primary_email":null,"updated_at":"3"}"#
        );
        assert_eq!(
            told(Some(stream), None).unwrap(),
            r#"{"invitation_id":"ivt_1","account_id":"acc_1","account_display_name":null,"account_name":null,"email":"a@example.test","role_key":"viewer","status":"accepted","expires_at":"2","accepted_by_user_id":"usr_1","accepted_by_user_display_name":null,"accepted_by_user_primary_email":null,"updated_at":""}"#
        );
    }
}

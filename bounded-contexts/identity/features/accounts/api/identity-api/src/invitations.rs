//! Who is asked to join an account: `invitations/api/route.ts`, `getInvitationForRead` and
//! `invitations/read-model/queries.ts`. What proves an invitation is never read out of its stream.

use crate::{
    Row, accounts,
    attempts::is_expiry,
    commands::{Commands, Ended, json_of, refused, text},
    history, id,
    list::List,
    memberships,
    owners::{CANCELLED, INVITED, Invitation, RESENT, event},
    user_commands,
};
use chase_sets_api_mounts::{
    Acting, Answer, Body, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Invitation not found.";
pub const NO_SUCH_ACCOUNT: &str =
    "Account not found. Select an existing account before creating an invitation.";
pub const NO_SUCH_END: &str =
    "Invitation expiry must be a date and time, such as 2026-12-31T00:00:00Z.";
pub const OVER: &str = "Only pending invitations can change.";
pub const DECLINED: &str = "identity.invitation.declined";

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
pub async fn read(db: &Pool, invitation: &str) -> Result<Option<Row>, Failed> {
    let sql = INVITATIONS.one("invitations.invitation_id");
    let row = rows::all(db, &sql, &[Bind::Text(invitation)]).await?.pop();
    Ok(merged(history::invitation(db, invitation).await?, row))
}

/// `POST /invitations` without a key: with the id it is given, for an account that is there.
pub async fn create(
    commands: &Commands<'_>,
    account: &str,
    acting: &Acting,
    body: &Value,
) -> Result<Answer, Ended> {
    let given = |name: &str| body[name].as_str().unwrap_or_default();
    let invitation = id(given("invitationId"), "ivt", "invitationId")?;
    let of = id(given("accountId"), "acc", "accountId")?;
    if !acting.is_platform_admin() && account != of {
        return Err(crate::forbidden().into());
    }
    let role = memberships::role(body, &acting.role_key)?;
    let until = until(body)?;
    if accounts::read(commands.db, of).await?.is_none() {
        return Err(crate::found(None, NO_SUCH_ACCOUNT).into());
    }
    let email = || text(body, "email");
    invite(commands, invitation, of, role, email, until).await
}

/// `CreateInvitation`, once it is known that its account is there and that whoever asks may give the role.
pub async fn invite<'a>(
    commands: &Commands<'_>,
    id: &str,
    account: &str,
    role: &str,
    email: impl FnOnce() -> Result<&'a str, Ended>,
    until: &str,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |it: &Invitation| {
        if it.account.is_some() {
            return Err(refused("Invitation has already been created."));
        }
        let created = json!({
            "invitationId": id,
            "accountId": account,
            "email": user_commands::email(email()?),
            "roleKey": role,
            "expiresAt": until,
        });
        Ok(Some(event(INVITED, created)))
    });
    let told = done.await?.told(id);
    Ok(Answer::new(StatusCode::CREATED, told))
}

/// When an invitation ends.
fn until(body: &Value) -> Result<&str, Ended> {
    let until = body["expiresAt"].as_str().filter(|until| is_expiry(until));
    until.ok_or_else(|| refused(NO_SUCH_END))
}

/// `POST /invitations/:id/resend` without a key. What is sent is no matter of this.
pub async fn resend(
    commands: &Commands<'_>,
    account: &str,
    is_admin: bool,
    id: &str,
    body: Body,
) -> Result<Answer, Ended> {
    let body = json_of(body).await?;
    is_managed(commands, account, is_admin, id).await?;
    let until = until(&body)?;
    settle(commands, id, RESENT, json!({ "expiresAt": until })).await
}

/// `POST /invitations/:id/cancel` without a key
pub async fn cancel(
    commands: &Commands<'_>,
    account: &str,
    is_admin: bool,
    id: &str,
) -> Result<Answer, Ended> {
    is_managed(commands, account, is_admin, id).await?;
    settle(commands, id, CANCELLED, json!({})).await
}

/// `POST /invitations/:id/decline`, by who may manage it. Whoever is invited declines by what they were sent.
pub async fn decline(
    commands: &Commands<'_>,
    account: &str,
    is_admin: bool,
    id: &str,
) -> Result<Answer, Ended> {
    is_managed(commands, account, is_admin, id).await?;
    settle(commands, id, DECLINED, json!({})).await
}

/// Whether there is such an invitation, of an account the caller manages.
async fn is_managed(
    commands: &Commands<'_>,
    account: &str,
    is_admin: bool,
    id: &str,
) -> Result<(), Ended> {
    let row = read(commands.db, id).await?;
    let found = crate::owned(row, ("account_id", account), is_admin, NOT_FOUND);
    if found.status != StatusCode::OK {
        return Err(found.into());
    }
    Ok(())
}

/// What becomes of one that waits: `requirePendingInvitation`. Whether its time is over is not looked at.
pub async fn settle(
    commands: &Commands<'_>,
    id: &str,
    kind: &'static str,
    payload: Value,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(id, |invitation: &Invitation| {
        if invitation.account.is_none() {
            return Err(refused("Invitation must be created first."));
        }
        if invitation.status != "pending" {
            return Err(refused(OVER));
        }
        Ok(Some(event(kind, payload)))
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

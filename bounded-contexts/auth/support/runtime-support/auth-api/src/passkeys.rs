//! The passkeys of the person signed in: `features/sign-in/api/passkey-removal.ts`.

use crate::{
    changes::{Ended, late},
    providers::{self, Providers},
    switched_off::COMPANY,
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Session, Type, column};
use chase_sets_identity_api::{SwitchedOff, switched_off};
use serde_json::{Map, Value, json};

pub const OWN_SESSION: &str = "Only the person signed in can see or remove their passkeys.";

/// Newest first. The row is written when a passkey is added and at each sign-in with it, so a later
/// `updated_at` is its last use, to the millisecond an answer tells.
const LISTED: &str = "SELECT credential_id AS id, created_at AS \"addedAt\", \
    CASE WHEN isfinite(updated_at) \
        AND date_trunc('milliseconds', updated_at) > date_trunc('milliseconds', created_at) \
        THEN updated_at END AS \"lastUsedAt\" \
    FROM identity_passkey_credentials WHERE user_id = $1 ORDER BY created_at DESC, credential_id";

/// The ways to sign in with an e-mail address, in the order an answer names them.
const BY_EMAIL: [&str; 3] = ["password", "magic-link", "passkey"];

/// Which of them they have without the passkey `$2`: a password that is in use, a link to an address
/// they confirmed or another passkey. Somebody without an address has none, and no row.
const OTHER_WAYS: &str = "SELECT \
        EXISTS (SELECT 1 FROM identity_password_credentials \
            WHERE user_id = $1 AND set_aside_at IS NULL) AS \"password\", \
        bool_or(emails.is_verified) AS \"magic-link\", \
        EXISTS (SELECT 1 FROM identity_passkey_credentials \
            WHERE user_id = $1 AND credential_id <> $2) AS \"passkey\" \
    FROM auth_identity_user_emails AS emails WHERE emails.user_id = $1 HAVING count(*) > 0";

/// The logins linked to them, and when they first proved an address or a number as theirs, if that
/// ended what was set up before it.
const LINKS: &str = "SELECT social_login_links AS links, \
        (SELECT proven_at FROM auth_first_contact_proofs \
            WHERE user_id = $1 AND ended_earlier) AS proven \
    FROM auth_identity_users WHERE user_id = $1";

/// Whether a login with another company lets them in no more, since they have proved an address or a number.
pub async fn is_ended(
    db: &Pool,
    user: &str,
    provider: &str,
    subject: &str,
) -> Result<bool, Failed> {
    let rows = rows::all(db, LINKS, &[Bind::Text(user)]).await?;
    let row = rows.first();
    let of = row.and_then(|row| Some((&row["links"], row["proven"].as_str()?)));
    Ok(of.is_some_and(|(links, proven)| providers::is_ended(links, provider, subject, proven)))
}

/// `listOwnPasskeys`: with how they can sign in without any one of them. The one passkey that is
/// their only way in cannot be removed. A way that somebody switched off for them is none, as Identity's own
/// database says it, because Auth's copy may be behind.
pub async fn listed(
    db: &Pool,
    identity: &Pool,
    providers: &Providers,
    user: &str,
) -> Result<Value, Failed> {
    let items = rows::all(db, LISTED, &[Bind::Text(user)]).await?;
    let mut ways = vec![];
    if let Some(first) = items.first() {
        let first = first.get("id").and_then(Value::as_str);
        let first = first.ok_or_else(rows::unread)?;
        let off = switched_off(identity, user).await?;
        ways = by_email(db, user, first).await?;
        ways.retain(|way| !off.has(way));
        if !off.has(COMPANY) {
            let logins = logins(db, providers, user).await?;
            ways.extend(logins.into_iter().map(|(provider, _)| provider));
        }
    }
    Ok(told(items, ways))
}

/// Each way once, where it is first.
fn told(items: Vec<Map<String, Value>>, ways: Vec<&'static str>) -> Value {
    let mut others: Vec<&str> = vec![];
    for way in ways {
        if !others.contains(&way) {
            others.push(way);
        }
    }
    json!({ "items": items, "otherWays": others, "canRemove": !others.is_empty() })
}

async fn by_email(db: &Pool, user: &str, passkey: &str) -> Result<Vec<&'static str>, Failed> {
    let binds = [Bind::Text(user), Bind::Text(passkey)];
    let row = rows::all(db, OTHER_WAYS, &binds).await?.pop();
    let has = |way: &&str| row.as_ref().and_then(|row| row.get(*way)) == Some(&Value::Bool(true));
    Ok(BY_EMAIL.into_iter().filter(has).collect())
}

/// Whether they can sign in by email without a passkey, as whoever has the transaction sees it. None that is `off`
/// counts.
pub async fn has_another_way(
    session: &mut Session,
    user: &str,
    passkey: &str,
    off: &SwitchedOff,
) -> Result<bool, Ended> {
    let of = [(&user as _, Type::TEXT), (&passkey as _, Type::TEXT)];
    let rows = session.query(OTHER_WAYS, &of).await.map_err(late)?;
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    for (at, way) in BY_EMAIL.iter().enumerate() {
        if column::<Option<bool>>(row, at)? == Some(true) && !off.has(way) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The logins linked to them that still sign them in, of the providers that are on here.
pub async fn logins(
    db: &Pool,
    providers: &Providers,
    user: &str,
) -> Result<Vec<(&'static str, Value)>, Failed> {
    match rows::all(db, LINKS, &[Bind::Text(user)]).await?.pop() {
        Some(row) => providers.linked(&row["links"], row["proven"].as_str()),
        None => Ok(vec![]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_passkey_is_told_by_its_id_and_its_two_times() {
        let row = json!({
            "id": "pky_1",
            "addedAt": "2026-12-01T00:00:00.000Z",
            "lastUsedAt": null,
        });
        let items = vec![row.as_object().cloned().unwrap()];
        assert_eq!(
            told(items, vec!["magic-link", "google", "google"]).to_string(),
            r#"{"items":[{"id":"pky_1","addedAt":"2026-12-01T00:00:00.000Z","lastUsedAt":null}],"otherWays":["magic-link","google"],"canRemove":true}"#
        );
        assert_eq!(
            told(vec![], vec![]).to_string(),
            r#"{"items":[],"otherWays":[],"canRemove":false}"#
        );
    }
}

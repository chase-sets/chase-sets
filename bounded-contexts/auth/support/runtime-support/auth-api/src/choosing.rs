//! Choosing the account to sign in for: `support/api-support/account-selection-routes.ts`.

use crate::{
    changes::{Changes, Ended, Evidence, USE_UP},
    destinations::Destination,
    passwords, secrets,
    starting::{Given, Lifetimes, Proven, is_unavailable},
    switched_off,
};
use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, Type};
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const OVER: &str = "Account selection is invalid or has expired.";
pub const INCOMPLETE: &str = "Account selection could not be completed.";

/// `resolveRoleLabel`: how the page calls each role, and any other.
pub const ROLES: [(&str, &str); 5] = [
    ("platform-admin", "Platform administrator"),
    ("owner", "Owner"),
    ("manager", "Manager"),
    ("fulfillment", "Fulfillment"),
    ("viewer", "Viewer"),
];
pub const ANY_ROLE: &str = "Member";

/// `getAccountSelectionTokenByHash`. `created_at` to the millisecond, as Node reads it.
const LOOK: &str = "SELECT user_id, authentication_method, admin_destination, \
        date_trunc('milliseconds', created_at)::text AS since \
    FROM identity_account_selection_tokens \
    WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now()";
/// `listAccountSelectionMemberships`
const CHOICES: &str = "SELECT memberships.account_id AS \"accountId\", \
        COALESCE(NULLIF(TRIM(accounts.display_name), ''), accounts.name) AS \"accountName\", \
        memberships.role_key AS \"roleLabel\" \
    FROM auth_identity_user_memberships AS memberships \
    INNER JOIN auth_identity_accounts AS accounts ON accounts.account_id = memberships.account_id \
    WHERE memberships.user_id = $1 AND memberships.status = 'active' AND accounts.status = 'active' \
    ORDER BY memberships.updated_at DESC";

/// A sign-in that waits for its account.
struct Waiting {
    user: String,
    method: String,
    since: Option<String>,
    destination: Value,
}

impl Waiting {
    async fn find(changes: &Changes<'_>, hash: &str) -> Result<Option<Self>, Failed> {
        let found = rows::all(changes.db, LOOK, &[Bind::Text(hash)]).await?;
        let read = |mut row: Map<String, Value>| {
            let mut text = |name: &str| match row.remove(name) {
                Some(Value::String(text)) => Some(text),
                _ => None,
            };
            Some(Self {
                user: text("user_id")?,
                method: text("authentication_method")?,
                since: text("since"),
                destination: row.remove("admin_destination").unwrap_or_default(),
            })
        };
        let found = found.into_iter().next();
        found
            .map(|row| read(row).ok_or_else(rows::unread))
            .transpose()
    }

    /// The page they signed in for. None where they signed in for none, and an error where they may not.
    fn destination(&self) -> Result<Option<Destination>, Ended> {
        if self.destination.is_null() {
            return Ok(None);
        }
        let read = Destination::read(&self.destination);
        let read = read.filter(|_| self.method == "google");
        read.ok_or(Ended::NotEligible).map(Some)
    }
}

fn over() -> Answer {
    Answer::new(StatusCode::UNAUTHORIZED, json!({ "error": OVER }))
}

pub fn denied() -> Answer {
    Answer::new(StatusCode::FORBIDDEN, json!({ "error": INCOMPLETE }))
}

/// What a body says of a sign-in that waits: `String(body.selectionToken ?? "")`.
fn named(body: &Value) -> Result<String, Failed> {
    let token = coerce::text(body.get("selectionToken"));
    token.ok_or_else(|| Failed("a token that is no text".into()))
}

/// The accounts to choose from. The token stays as it is.
pub async fn choices(changes: &Changes<'_>, body: &Value) -> Result<Answer, Ended> {
    let hash = secrets::hashed(&named(body)?);
    let Some(waiting) = Waiting::find(changes, &hash).await? else {
        return Ok(over());
    };
    let user = &waiting.user;
    let mut choices = rows::all(changes.db, CHOICES, &[Bind::Text(user)]).await?;
    if let Some(destination) = waiting.destination()? {
        let eligible = changes.memberships(user, Some(&destination)).await?;
        let is_eligible = |account: &Value| eligible.iter().any(|one| one["accountId"] == *account);
        choices.retain(|choice| is_eligible(&choice["accountId"]));
        if choices.is_empty() {
            return Ok(denied());
        }
    }
    for choice in &mut choices {
        let name = choice["roleLabel"].as_str().map_or(ANY_ROLE, called);
        choice["roleLabel"] = name.into();
    }
    Ok(Answer::ok(
        json!({ "userId": user, "memberships": choices }),
    ))
}

fn called(role: &str) -> &'static str {
    let known = ROLES.iter().find(|(key, _)| *key == role);
    known.map_or(ANY_ROLE, |(_, name)| name)
}

/// Signs in for the account they chose. The token is used up together with what they are given for it, so a refused
/// choice leaves it as it was, and one that ended meanwhile leads to nothing.
pub async fn complete(
    changes: &Changes<'_>,
    lifetimes: Lifetimes,
    identity: &Pool,
    body: &Value,
) -> Result<Answer, Ended> {
    let hash = secrets::hashed(&named(body)?);
    let Some(waiting) = Waiting::find(changes, &hash).await? else {
        return Ok(over());
    };
    if switched_off::is_off(identity, &waiting.user, &waiting.method).await? {
        return Ok(over());
    }
    let account = body["accountId"].as_str();
    let destination = waiting.destination()?;
    let has_named = account.is_some_and(|account| !account.is_empty());
    if destination.is_some() && !has_named {
        return Ok(denied());
    }
    if destination.is_none() && is_unavailable(changes.status(&waiting.user).await?.as_deref()) {
        return Ok(passwords::unavailable());
    }
    let proven = Proven {
        evidence: Evidence {
            user: &waiting.user,
            since: waiting.since.as_deref(),
            selection: Some(&hash),
            settles: false,
        },
        method: &waiting.method,
        account,
        destination: destination.as_ref(),
        memberships: None,
    };
    let Given::Session { mut told, .. } = changes.sign_in(lifetimes, proven).await? else {
        let told = json!({ "error": INCOMPLETE });
        return Ok(Answer::new(StatusCode::BAD_REQUEST, told));
    };
    if let Some(destination) = destination {
        told["returnTo"] = destination.return_to.into();
    }
    Ok(Answer::ok(told))
}

/// Uses up a token nobody was given yet.
pub async fn take_back(changes: &Changes<'_>, token: &str) -> Result<(), Failed> {
    let hash = secrets::hashed(token);
    let mut session = changes.db.session().await?;
    session.execute(USE_UP, &[(&hash as _, Type::TEXT)]).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_role_has_the_name_the_page_gives_it() {
        assert_eq!(called("owner"), "Owner");
        assert_eq!(called("platform-admin"), "Platform administrator");
        for other in ["", "Owner", "guest-buyer"] {
            assert_eq!(called(other), "Member");
        }
    }

    #[test]
    fn only_who_signed_in_with_google_has_a_page_to_go_to() {
        let waiting = |method: &str, destination: Value| Waiting {
            user: "usr_1".into(),
            method: method.into(),
            since: None,
            destination,
        };
        let page = || json!({ "returnTo": "/catalog", "policy": "catalog", "surface": "pilot" });
        assert!(
            waiting("password", Value::Null)
                .destination()
                .unwrap()
                .is_none()
        );
        let found = waiting("google", page()).destination().unwrap().unwrap();
        assert_eq!(found.return_to, "/catalog");
        for refused in [
            waiting("password", page()),
            waiting("google", json!({})),
            waiting("google", json!(false)),
        ] {
            assert_eq!(refused.destination().unwrap_err(), Ended::NotEligible);
        }
    }

    #[test]
    fn a_body_that_names_no_token_names_an_empty_one() {
        for (body, token) in [
            (json!({}), Some("")),
            (json!({ "selectionToken": null }), Some("")),
            (json!({ "selectionToken": 5 }), Some("5")),
            (json!([]), Some("")),
            (json!("selectionToken"), Some("")),
            (json!({ "selectionToken": { "toString": 1 } }), None),
        ] {
            assert_eq!(named(&body).ok().as_deref(), token, "{body}");
        }
    }
}

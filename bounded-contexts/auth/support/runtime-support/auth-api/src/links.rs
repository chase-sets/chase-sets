//! Signing in or registering with a link that was sent to an address: `POST /magic-link/consume` of
//! `support/api-support/magic-link-routes.ts`.
//!
//! A link that holds the details of a registration is not used up here, and whoever has it is told to come back.
//! Nothing makes such a link, which `incumbent_tests.rs` looks at.

use crate::{
    attempts::{Attempts, Surface, Try},
    changes::{Changes, Ended},
    member,
    reached::{self, Shown, With},
    secrets,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Answer, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_identity_api::for_auth::Sort;
use http::StatusCode;
use serde_json::{Value, json};

pub const REFUSED: &str = "Magic link is invalid or has expired.";
pub const LATER: &str = "Sign-in is temporarily unavailable. Try again in a few seconds.";
const METHOD: &str = "magic-link";

const fn ten_minutes(max: u32) -> Limit {
    Limit {
        max,
        window_ms: 10 * 60 * 1000,
        disabled: false,
    }
}
/// How often one link is tried, whoever has it, and how often a place tries any.
pub const BY_LINK: Limit = ten_minutes(5);
pub const BY_PLACE: Limit = ten_minutes(10);
pub const TRIES: [Surface; 2] = [
    Surface {
        name: "auth.magic-link.consume.token",
        key: "AUTH_MAGIC_LINK_CONSUME_TOKEN",
    },
    Surface {
        name: "auth.magic-link.consume.ip",
        key: "AUTH_MAGIC_LINK_CONSUME_IP",
    },
];

/// `consumeMagicLinkToken`
const USE: &str = "UPDATE identity_magic_link_tokens SET consumed_at = now() \
    WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > now() \
        AND pending_registration IS NULL \
    RETURNING token_id, user_id, email";
/// `restoreMagicLinkToken`
const AGAIN: &str = "UPDATE identity_magic_link_tokens SET consumed_at = NULL \
    WHERE token_id = $1 AND expires_at > now() AND pending_registration IS NULL";
/// `hasPendingMagicLinkRegistration`
const PENDING: &str = "SELECT token_id FROM identity_magic_link_tokens \
    WHERE token_hash = $1 AND pending_registration IS NOT NULL AND consumed_at IS NULL \
        AND expires_at > now()";

pub struct Links {
    tries: Attempts,
}

/// What came with the link. An answer that the browser kept names the link it was given for, and counts for no other.
fn brought<'a>(body: &'a Value, link: &str) -> Option<&'a Value> {
    let is_for_it = body
        .get("registrationConsentTokenId")
        .is_none_or(|it| it == link);
    body.get("registrationConsent").filter(|_| is_for_it)
}

impl Links {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            tries: Attempts::new(hosted, [BY_LINK, BY_PLACE], TRIES),
        }
    }

    pub async fn sign_in(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        with: With<'_>,
        body: &Value,
        from: &str,
    ) -> Result<Answer, Ended> {
        let db = changes.db;
        let hash = secrets::hashed(&member(body, "token")?);
        if let Some(refused) = self.tries.one_more(db, Try { who: &hash, from }).await? {
            return Ok(refused);
        }
        let of = [Bind::Text(&hash)];
        let Some(used) = rows::all(db, USE, &of).await?.pop() else {
            let is_pending = !rows::all(db, PENDING, &of).await?.is_empty();
            let (status, why) = match is_pending {
                true => (StatusCode::SERVICE_UNAVAILABLE, LATER),
                false => (StatusCode::UNAUTHORIZED, REFUSED),
            };
            return Ok(Answer::new(status, json!({ "error": why })));
        };
        let text = |name: &str| used[name].as_str().ok_or_else(rows::unread);
        let (token, email) = (text("token_id")?, text("email")?);
        let shown = Shown {
            contact: (Sort::Email, email),
            method: METHOD,
            account: body["accountId"].as_str(),
            name: None,
            refused: REFUSED,
            brought: brought(body, token),
            again: (AGAIN, token),
        };
        let user = used["user_id"].as_str();
        reached::sign_in(changes, lifetimes, with, user, shown).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_browser_kept_counts_for_one_link() {
        let agreed = json!({ "affirmed": true });
        for (named, is_heard) in [
            (json!({}), true),
            (json!({ "registrationConsentTokenId": "cmd_1" }), true),
            (json!({ "registrationConsentTokenId": "cmd_2" }), false),
            (json!({ "registrationConsentTokenId": "" }), false),
            (json!({ "registrationConsentTokenId": null }), false),
            (json!({ "registrationConsentTokenId": ["cmd_1"] }), false),
        ] {
            let mut body = named.clone();
            body["registrationConsent"] = agreed.clone();
            let wanted = is_heard.then_some(&agreed);
            assert_eq!(brought(&body, "cmd_1"), wanted, "{named}");
            assert_eq!(brought(&named, "cmd_1"), None);
        }
    }
}

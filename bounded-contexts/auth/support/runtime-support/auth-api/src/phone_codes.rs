//! Signing in or registering with a code that was sent to a phone: `POST /phone-code/consume` of
//! `support/api-support/phone-code-routes.ts`.

use crate::{
    attempts::{Attempts, Surface, Try},
    changes::{Changes, Ended},
    member,
    reached::{self, Shown, With},
    requests, secrets,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Answer, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_identity_api::for_auth::Sort;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const NO_CODE: &str = "Phone and code are required.";
pub const REFUSED: &str = "Phone code is invalid or has expired.";
const METHOD: &str = "sms-code";
/// `PHONE_CODE_MAX_FAILED_ATTEMPTS`: a code is worth nothing after so many wrong tries.
const MOST_WRONG: i64 = 5;

const fn ten_minutes(max: u32) -> Limit {
    Limit {
        max,
        window_ms: 10 * 60 * 1000,
        disabled: false,
    }
}
pub const BY_WHOM: Limit = ten_minutes(MOST_WRONG as u32);
pub const BY_PLACE: Limit = ten_minutes(10);
pub const TRIES: [Surface; 2] = [
    Surface {
        name: "auth.phone-code.consume.identifier",
        key: "AUTH_PHONE_CODE_CONSUME_IDENTIFIER",
    },
    Surface {
        name: "auth.phone-code.consume.ip",
        key: "AUTH_PHONE_CODE_CONSUME_IP",
    },
];

/// `verifyPhoneCodeToken`: the right code uses it up, and a wrong one counts.
const VERIFY: &str = "WITH active_phone_code AS ( \
        SELECT token_id, code_hash = $3 AS code_matches FROM identity_phone_code_tokens \
        WHERE token_id = $1 AND phone = $2 AND consumed_at IS NULL AND invalidated_at IS NULL \
            AND expires_at > now() \
        FOR UPDATE \
    ) \
    UPDATE identity_phone_code_tokens AS token \
    SET consumed_at = CASE WHEN active.code_matches THEN now() ELSE token.consumed_at END, \
        invalidated_at = CASE \
            WHEN NOT active.code_matches AND token.failed_attempt_count + 1 >= $4 THEN now() \
            ELSE token.invalidated_at END, \
        failed_attempt_count = CASE WHEN active.code_matches THEN token.failed_attempt_count \
            ELSE token.failed_attempt_count + 1 END, \
        delivery_code = CASE \
            WHEN active.code_matches OR token.failed_attempt_count + 1 >= $4 THEN NULL \
            ELSE token.delivery_code END \
    FROM active_phone_code AS active WHERE token.token_id = active.token_id \
    RETURNING token.user_id, active.code_matches";
/// `restorePhoneCodeToken`. How often it was tried wrong still counts.
const AGAIN: &str = "UPDATE identity_phone_code_tokens SET consumed_at = NULL \
    WHERE token_id = $1 AND invalidated_at IS NULL AND expires_at > now()";

pub struct PhoneCodes {
    tries: Attempts,
}

impl PhoneCodes {
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            tries: Attempts::new(hosted, [BY_WHOM, BY_PLACE], TRIES),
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
        let token = member(body, "tokenId")?;
        let token = js::trim(&token);
        let phone = requests::phone(&member(body, "phone")?);
        let code = digits(&member(body, "code")?);
        if phone.is_empty() {
            return Ok(requests::no_phone());
        }
        if code.is_empty() {
            return Ok(told(StatusCode::BAD_REQUEST, NO_CODE));
        }
        let who = format!("phone:{phone}");
        if let Some(refused) = self.tries.one_more(db, Try { who: &who, from }).await? {
            return Ok(refused);
        }
        let hash = secrets::hashed(&format!("{phone}:{code}"));
        let verify = [
            Bind::Text(token),
            Bind::Text(&phone),
            Bind::Text(&hash),
            Bind::Whole(MOST_WRONG),
        ];
        let used = rows::all(db, VERIFY, &verify).await?.pop();
        let Some(used) = used.filter(|used| used["code_matches"] == true) else {
            return Ok(told(StatusCode::UNAUTHORIZED, REFUSED));
        };

        let shown = Shown {
            contact: (Sort::Phone, &phone),
            method: METHOD,
            account: body["accountId"].as_str(),
            name: body["displayName"].as_str(),
            refused: REFUSED,
            brought: body.get("registrationConsent"),
            again: (AGAIN, token),
        };
        let user = used["user_id"].as_str();
        reached::sign_in(changes, lifetimes, with, user, shown).await
    }
}

/// `normalizePhoneCode`
fn digits(code: &str) -> String {
    let is_kept = |it: &char| *it != '-' && !js::is_whitespace(*it);
    js::trim(code).chars().filter(is_kept).collect()
}

fn told(status: StatusCode, why: &str) -> Answer {
    Answer::new(status, json!({ "error": why }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_is_the_same_however_it_is_written() {
        for (written, code) in [
            ("123456", "123456"),
            (" 123 456 ", "123456"),
            ("123-456", "123456"),
            ("12\u{a0}34\t- 56", "123456"),
            (" - ", ""),
            ("abc", "abc"),
        ] {
            assert_eq!(digits(written), code, "{written:?}");
        }
    }
}

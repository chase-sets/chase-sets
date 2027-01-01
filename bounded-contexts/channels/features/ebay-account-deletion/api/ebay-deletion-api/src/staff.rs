//! What our staff may ask about notices: whether one came for an eBay user, and how much of eBay users' data is here
//! (`ebay-account-deletion/api/staff-route.ts`).

use crate::{
    LOOKUP,
    notice::{self, Text, closed, instant, subject},
};
use chase_sets_api_mounts::{
    Answer, Call, Failed,
    rows::{self, Bind},
};
use chase_sets_channels_ebay::Keyring;
use chase_sets_event_store::{Pool, now, room::changes_only_databases};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::time::Duration;
use tokio::time::timeout;

/// The most bytes a lookup may have.
pub const LARGEST: usize = 8192;
/// `ebayReceiptLookupLimits`
const MOST: usize = 32;
const LARGEST_ANSWER: usize = 65536;
const LONGEST: Duration = Duration::from_secs(5);

const MAY: &str = "support.platform.manage";
const INVALID: &str = "invalid_lookup";
const UNAVAILABLE: &str = "receipt_lookup_unavailable";

pub const MATCHES: &str = "SELECT notification_id AS \"notificationId\", event_date AS \"eventDate\", expires_at AS \"expiresAt\"
         FROM channels_ebay_account_deletion_receipts
         WHERE subject_fingerprint = $1 AND expires_at > statement_timestamp() ORDER BY expires_at, notification_id LIMIT 33";

pub const COUNTS: &str = "SELECT
        (SELECT count(*)::int FROM channel_connections WHERE provider_key='ebay' AND environment='production'
          AND status <> 'disconnected') AS connections,
        (SELECT count(*)::int FROM channels_connection_credentials credential
          JOIN channel_connections connection ON connection.connection_id = credential.connection_id
          AND connection.account_id = credential.account_id
          WHERE connection.provider_key='ebay' AND connection.environment='production' AND connection.status <> 'disconnected'
          AND credential.provider_key='ebay' AND credential.environment='production') AS \"credentialEnvelopes\"";

fn refused(status: StatusCode, code: &str) -> Answer {
    Answer::new(status, json!({ "error": code }))
}

pub async fn answer(db: &Pool, keys: Option<&Keyring>, path: &str, call: Call) -> Answer {
    changes_only_databases();
    // Without a session it may be the service that only the TypeScript knows.
    if !has_session(&call.header("cookie").unwrap_or_default()) {
        return Answer::relayed();
    }
    let Some(caller) = &call.caller else {
        return refused(StatusCode::UNAUTHORIZED, "authentication_required");
    };
    if !caller.may(MAY) {
        return refused(StatusCode::FORBIDDEN, "authorization_forbidden");
    }
    let told = match path {
        LOOKUP => lookup(db, keys, call).await,
        _ => counted(db).await,
    };
    told.unwrap_or_else(|why| {
        // It names what failed, and never whom somebody asked about.
        tracing::warn!(%why, "What is kept of eBay's notices could not be read.");
        refused(StatusCode::SERVICE_UNAVAILABLE, UNAVAILABLE)
    })
}

fn has_session(cookies: &str) -> bool {
    let mut cookies = cookies.split(';').map(js::trim);
    cookies.any(|cookie| cookie.starts_with("chase_sets_session="))
}

async fn lookup(db: &Pool, keys: Option<&Keyring>, call: Call) -> Result<Answer, Failed> {
    let invalid = || Ok(refused(StatusCode::BAD_REQUEST, INVALID));
    let body = match call.body.read_up_to(LARGEST).await {
        Ok(body) => body,
        Err(unread) => return Ok(unread),
    };
    let asked = match notice::parse(&body) {
        Text::Json(asked) => asked,
        Text::Empty => return invalid(),
        Text::Garbled => return Err(Failed("a lookup is no text".into())),
        Text::Unclear => return Ok(Answer::relayed()),
    };
    let user = closed(&asked, &["userId"]).and_then(|asked| subject(&asked["userId"]));
    let Some(user) = user else {
        return invalid();
    };
    let fingerprint = keys.and_then(|keys| keys.fingerprint(&user));
    let fingerprint = fingerprint.ok_or_else(|| Failed("there is no key to look with".into()))?;
    let binds = [Bind::Text(&fingerprint)];
    let Ok(found) = timeout(LONGEST, rows::all(db, MATCHES, &binds)).await else {
        let code = "receipt_lookup_deadline_exceeded";
        return Ok(refused(StatusCode::REQUEST_TIMEOUT, code));
    };
    let Parsed::Ms(now) = time::parse(&now()) else {
        return Err(Failed("this host's clock could not be read".into()));
    };
    Ok(told(found?, now))
}

/// `serializeEbayReceiptMatches`
fn told(found: Vec<Map<String, Value>>, now: i64) -> Answer {
    let is_too_many = found.len() > MOST;
    let all = json!({ "matches": found });
    if is_too_many || js::stringify(&all).len() > LARGEST_ANSWER {
        return refused(StatusCode::PAYLOAD_TOO_LARGE, "receipt_response_too_large");
    }
    let mut matches = Vec::with_capacity(found.len());
    for receipt in found {
        let text = |name: &str| receipt.get(name).and_then(Value::as_str);
        let id = text("notificationId");
        let is_id = id.is_some_and(|id| (1..=1024).contains(&js::length(id)));
        let times = [text("eventDate"), text("expiresAt")];
        let is_whole = is_id && times.iter().all(|time| time.is_some_and(is_utc));
        let Some(Parsed::Ms(until)) = times[1].map(time::parse).filter(|_| is_whole) else {
            return refused(StatusCode::BAD_REQUEST, INVALID);
        };
        if until > now {
            matches.push(Value::Object(receipt));
        }
    }
    Answer::ok(json!({ "matches": matches }))
}

/// `instant` of `domain/responses.ts`: a time that is written in UTC.
fn is_utc(time: &str) -> bool {
    let is_written_so = time.ends_with('Z') && time.as_bytes().get(10) == Some(&b'T');
    is_written_so && instant(time).is_some()
}

async fn counted(db: &Pool) -> Result<Answer, Failed> {
    let counts = rows::all(db, COUNTS, &[]).await?.into_iter().next();
    Ok(Answer::ok(Value::Object(counts.ok_or_else(rows::unread)?)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_is_one_cookie_of_any() {
        for (cookies, has_one) in [
            ("chase_sets_session=a", true),
            ("a=b; chase_sets_session=", true),
            ("chase_sets_sessions=a", false),
            ("a=chase_sets_session=b", false),
            ("", false),
        ] {
            assert_eq!(has_session(cookies), has_one, "{cookies}");
        }
    }

    #[test]
    fn only_receipts_that_still_count_are_told() {
        let receipt = |id: &str, event: &str, until: &str| {
            let receipt = json!({ "notificationId": id, "eventDate": event, "expiresAt": until });
            receipt.as_object().unwrap().clone()
        };
        let day = |day: u32| format!("2026-10-{day}T00:00:00.000Z");
        let Parsed::Ms(now) = time::parse(&day(12)) else {
            panic!("a time");
        };
        let two = vec![
            receipt("a", &day(11), &day(12)),
            receipt("b", &day(11), &day(13)),
        ];
        let answer = told(two, now);
        assert_eq!(answer.body["matches"].as_array().unwrap().len(), 1);
        assert_eq!(answer.body["matches"][0]["notificationId"], "b");
        for (found, status) in [
            (vec![receipt("a", &day(11), &day(13)); MOST], 200),
            (vec![receipt("a", &day(11), &day(13)); MOST + 1], 413),
            (
                vec![receipt(&"\u{e9}".repeat(1025), &day(11), &day(13))],
                400,
            ),
            (vec![receipt("", &day(11), &day(13))], 400),
            (vec![receipt("a", "2026-10-11t00:00:00Z", &day(13))], 400),
            (
                vec![receipt("a", "2026-10-11T00:00:00+00:00", &day(13))],
                400,
            ),
            (vec![receipt("a", "0000-10-11T00:00:00Z", &day(13))], 400),
            (
                vec![receipt(&"\u{20ac}".repeat(1000), &day(11), &day(13)); 22],
                413,
            ),
        ] {
            assert_eq!(told(found, now).status.as_u16(), status);
        }
    }
}

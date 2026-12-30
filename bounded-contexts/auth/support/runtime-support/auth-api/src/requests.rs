//! Asking for something to sign in with: `POST /magic-link/request` of `support/api-support/magic-link-routes.ts` and
//! `POST /phone-code/request` of `support/api-support/phone-code-routes.ts`.
//!
//! Nothing is sent here. The worker sends what is stored, the link once it has read the event and the code from
//! the outbox.

use crate::{
    admission::Admission,
    attempts::{Attempts, Surface, Try},
    changes::{Changes, Ended},
    member, secrets,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Answer, Hosted, Limit,
    rows::{self, Bind},
};
use chase_sets_event_store::{NewEvent, create_id, now};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const REQUESTED: &str = "auth.magic-link.requested";
/// Where a link leads that names no page of this site.
const LANDING: &str = "/sign-in/magic";
pub const NO_PHONE: &str = "Phone is required.";

const BY_EMAIL: &str = "SELECT users.user_id FROM auth_identity_user_emails AS emails \
    INNER JOIN auth_identity_users AS users ON users.user_id = emails.user_id \
    WHERE emails.email = $1";
const BY_PHONE: &str = "SELECT users.user_id FROM auth_identity_user_phones AS phones \
    INNER JOIN auth_identity_users AS users ON users.user_id = phones.user_id \
    WHERE phones.phone = $1";
/// `insertMagicLinkToken`
const KEEP_LINK: &str = "INSERT INTO identity_magic_link_tokens \
        (token_id, user_id, email, token_hash, delivery_token, expires_at, pending_registration, created_at) \
    VALUES ($1, $2, $3, $4, $5, $6::text::timestamptz, NULL, now())";
/// `insertPhoneCodeToken`
const KEEP_CODE: &str = "INSERT INTO identity_phone_code_tokens \
        (token_id, user_id, phone, code_hash, delivery_code, expires_at, created_at) \
    VALUES ($1, $2, $3, $4, $5, $6::text::timestamptz, now())";
/// `enqueueNotification` of `infrastructure/notification-outbox`, for a delivery that nobody has asked for before.
const SEND: &str = "INSERT INTO notification_outbox \
        (delivery_id, idempotency_key, channel, message_type, criticality, correlation_id, message_json, \
        channel_json, source_event_id, source_global_position, source_occurred_at, projection_name, status, \
        attempt_count, max_attempts, next_attempt_at, created_at, updated_at) \
    VALUES ($1, $2, 'sms', $3, 'security', $4, $5, $6, $7, 0, $8::text::timestamptz, $9, 'pending', 0, 3, \
        $8::text::timestamptz, $8::text::timestamptz, $8::text::timestamptz)";
const PROJECTION: &str = "auth-phone-code-notification-intent";
const MESSAGE: &str = "auth.phone-code.requested";

const fn an_hour(max: u32) -> Limit {
    Limit {
        max,
        window_ms: 60 * 60 * 1000,
        disabled: false,
    }
}
/// How often somebody may ask in an hour, by the address or number and by where they come from.
pub const BY_WHOM: Limit = an_hour(3);
pub const BY_PLACE: Limit = an_hour(10);
pub const LINKS: [Surface; 2] = [
    Surface {
        name: "auth.magic-link.request.identifier",
        key: "AUTH_MAGIC_LINK_REQUEST_IDENTIFIER",
    },
    Surface {
        name: "auth.magic-link.request.ip",
        key: "AUTH_MAGIC_LINK_REQUEST_IP",
    },
];
pub const CODES: [Surface; 2] = [
    Surface {
        name: "auth.phone-code.request.identifier",
        key: "AUTH_PHONE_CODE_REQUEST_IDENTIFIER",
    },
    Surface {
        name: "auth.phone-code.request.ip",
        key: "AUTH_PHONE_CODE_REQUEST_IP",
    },
];

pub struct Requests {
    admission: Admission,
    links: Attempts,
    codes: Attempts,
}

impl Requests {
    pub fn new(hosted: &Hosted) -> Self {
        let limits = |surfaces| Attempts::new(hosted, [BY_WHOM, BY_PLACE], surfaces);
        Self {
            admission: Admission::of(hosted),
            links: limits(LINKS),
            codes: limits(CODES),
        }
    }

    /// The id of whoever has the address or the number, or what somebody is answered who may not register.
    async fn asker(
        &self,
        changes: &Changes<'_>,
        (sql, contact): (&str, &str),
        email: &str,
    ) -> Result<Result<Option<String>, Answer>, Ended> {
        let user = rows::all(changes.db, sql, &[Bind::Text(contact)]).await?;
        if let Some(row) = user.first() {
            let user = row["user_id"].as_str().ok_or_else(rows::unread)?;
            return Ok(Ok(Some(user.to_owned())));
        }
        let refused = self.admission.refused(changes.db, email).await?;
        Ok(refused.map_or(Ok(None), Err))
    }

    /// `site` is where the page is, `from` where the request comes from.
    pub async fn link(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        body: &Value,
        (site, from): (&str, &str),
    ) -> Result<Answer, Ended> {
        let email = js::trim(&member(body, "email")?).to_lowercase();
        let who = match email.as_str() {
            "" => "email:unknown".to_owned(),
            email => format!("email:{email}"),
        };
        if let Some(refused) = self
            .links
            .one_more(changes.db, Try { who: &who, from })
            .await?
        {
            return Ok(refused);
        }
        let user = match self.asker(changes, (BY_EMAIL, &email), &email).await? {
            Ok(user) => user,
            Err(refused) => return Ok(refused),
        };
        let (id, token, expires_at) = (
            create_id("cmd"),
            secrets::opaque("magic"),
            lifetimes.link_ends()?,
        );
        let hash = secrets::hashed(&token);
        let binds = [
            Bind::Text(&id),
            Bind::Maybe(user.as_deref()),
            Bind::Text(&email),
            Bind::Text(&hash),
            Bind::Text(&token),
            Bind::Text(&expires_at),
        ];
        rows::all(changes.db, KEEP_LINK, &binds).await?;
        let payload = json!({
            "tokenId": id,
            "userId": user,
            "email": email,
            "expiresAt": expires_at,
            "origin": site,
            "landingPath": page(&body["landingPath"]).unwrap_or(LANDING),
            "returnTo": page(&body["returnTo"]),
        });
        let requested = NewEvent {
            kind: REQUESTED,
            payload,
            metadata: Value::Null,
        };
        changes
            .first(&format!("auth.magic-link-{id}"), requested)
            .await?;
        Ok(Answer::ok(
            json!({ "tokenId": id, "expiresAt": expires_at }),
        ))
    }

    pub async fn code(
        &self,
        changes: &Changes<'_>,
        lifetimes: Lifetimes,
        body: &Value,
        from: &str,
    ) -> Result<Answer, Ended> {
        let phone = phone(&member(body, "phone")?);
        if phone.is_empty() {
            let error = json!({
                "code": "validation_failed",
                "message": NO_PHONE,
                "details": [{ "field": "phone", "code": "phone_required", "message": NO_PHONE }],
            });
            let body = json!({ "error": error });
            return Ok(Answer::new(StatusCode::BAD_REQUEST, body));
        }
        let who = format!("phone:{phone}");
        if let Some(refused) = self
            .codes
            .one_more(changes.db, Try { who: &who, from })
            .await?
        {
            return Ok(refused);
        }
        let user = match self.asker(changes, (BY_PHONE, &phone), "").await? {
            Ok(user) => user,
            Err(refused) => return Ok(refused),
        };
        let (id, code, expires_at) = (
            create_id("cmd"),
            secrets::code(),
            lifetimes.challenge_ends()?,
        );
        let hash = secrets::hashed(&format!("{phone}:{code}"));
        let binds = [
            Bind::Text(&id),
            Bind::Maybe(user.as_deref()),
            Bind::Text(&phone),
            Bind::Text(&hash),
            Bind::Text(&code),
            Bind::Text(&expires_at),
        ];
        rows::all(changes.db, KEEP_CODE, &binds).await?;

        let trace = changes.context.trace.as_ref();
        let request = trace.map_or(id.as_str(), |trace| &trace.trace_id);
        let key = format!("auth:phone-code:{id}");
        let (message, channel) = message(&phone, &code, &key, request);
        let (message, channel) = (message.to_string(), channel.to_string());
        // A channel other than an email is named in the delivery's id.
        let delivery = format!("notification-delivery:v1:auth%3Aphone-code%3A{id}:sms:1");
        let binds = [
            &delivery,
            &key,
            MESSAGE,
            request,
            &message,
            &channel,
            &id,
            &now(),
            PROJECTION,
        ];
        rows::all(changes.db, SEND, &binds.map(Bind::Text)).await?;
        Ok(Answer::ok(
            json!({ "tokenId": id, "phone": phone, "expiresAt": expires_at }),
        ))
    }
}

/// `mapPhoneCodeRequestedToNotification`, with the one channel it has.
fn message(phone: &str, code: &str, key: &str, request: &str) -> (Value, Value) {
    let text = format!("Your Chase Sets code is {code}. It expires soon.");
    let channel = json!({ "channel": "sms", "to": { "e164": phone }, "body": text });
    let message = json!({
        "messageType": MESSAGE,
        "criticality": "security",
        "title": "Your Chase Sets sign-in code",
        "body": text,
        "templateId": "auth_phone_code",
        "templateVersion": 1,
        "locale": "en",
        "templateData": { "code": code },
        "channels": [channel],
        "idempotencyKey": key,
        "correlationId": request,
        "actor": { "userId": null, "accountId": null },
    });
    (message, channel)
}

/// `getSafeSameSitePath` with `trim`. One that begins with a single slash and has no backslash stays on the site.
fn page(path: &Value) -> Option<&str> {
    let path = path.as_str()?;
    if path.contains(|it: char| it == '\\' || it.is_ascii_control()) {
        return None;
    }
    let path = js::trim(path);
    (path.starts_with('/') && !path.starts_with("//")).then_some(path)
}

/// `normalizeAuthPhoneNumber`
fn phone(written: &str) -> String {
    let written = js::trim(written);
    let is_kept = |it: &char| {
        !matches!(it, '(' | ')' | '-' | '.') && !js::trim(it.encode_utf8(&mut [0; 4])).is_empty()
    };
    let has_plus = written.chars().find(is_kept) == Some('+');
    let digits: String = written.chars().filter(char::is_ascii_digit).collect();
    match digits.len() {
        _ if has_plus => format!("+{digits}"),
        0 => written.to_owned(),
        10 => format!("+1{digits}"),
        _ => format!("+{digits}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_is_the_same_however_it_is_written() {
        for (written, number) in [
            ("+1 (555) 010-0199", "+15550100199"),
            ("555.010.0199", "+15550100199"),
            ("1 555 010 0199", "+15550100199"),
            ("(+44) 20 7946 0000", "+442079460000"),
            ("442079460000", "+442079460000"),
            ("\u{a0}5550100199\u{feff}", "+15550100199"),
            ("x+15550100199", "+15550100199"),
            ("555 010 019", "+555010019"),
            ("+", "+"),
            ("+x", "+"),
            (" call me ", "call me"),
            ("( )", "( )"),
            ("", ""),
            (" \u{3000}", ""),
        ] {
            assert_eq!(phone(written), number, "{written}");
        }
    }

    #[test]
    fn a_link_leads_to_a_page_of_this_site() {
        for (path, leads) in [
            (json!("/sell?x=1#y"), Some("/sell?x=1#y")),
            (json!(" /sell\u{a0}"), Some("/sell")),
            (json!("/"), Some("/")),
            (json!("//elsewhere.example"), None),
            (json!(" //elsewhere.example"), None),
            (json!("/\\elsewhere.example"), None),
            (json!("/a\tb"), None),
            (json!("/a\u{7f}"), None),
            (json!("https://elsewhere.example"), None),
            (json!(""), None),
            (json!(7), None),
            (Value::Null, None),
        ] {
            assert_eq!(page(&path), leads, "{path}");
        }
    }

    #[test]
    fn a_code_is_told_in_the_message_and_in_its_channel() {
        let (message, channel) =
            message("+15550100199", "123456", "auth:phone-code:cmd_1", "trace");
        let body = "Your Chase Sets code is 123456. It expires soon.";
        assert_eq!(
            channel.to_string(),
            format!(r#"{{"channel":"sms","to":{{"e164":"+15550100199"}},"body":"{body}"}}"#)
        );
        assert_eq!(message["channels"], json!([channel]));
        assert_eq!(message["body"], body);
        assert_eq!(message["templateData"]["code"], "123456");
    }
}

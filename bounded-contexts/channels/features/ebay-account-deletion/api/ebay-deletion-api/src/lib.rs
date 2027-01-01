//! What eBay tells us when one of its users closes their account, and what our staff may ask about it:
//! `createEbayAccountDeletionRoutes` and `createEbayReceiptStaffRoutes`, for the platform API's native host.
//! README.md says what each route answers.
//!
//! No log line, error or answer here holds who a notice is about, except the answer a staff member asked for.

mod authority;
#[cfg(test)]
mod incumbent_tests;
mod names;
mod notice;
mod receipts;
mod reported;
mod settings;
mod signature;
mod staff;

pub use settings::Settings;

use authority::{Authority, Keys};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Asked, Call, Context, Hosted, Mount, Refusals, Relayed,
    Rule, Setting, Waits,
};
use chase_sets_channels_ebay::Keyring;
use chase_sets_event_store::{
    Pool,
    room::{Most, changes_only_databases},
};
use chase_sets_projection_runner::js;
use http::{Method, StatusCode};
use names::Names;
use notice::{Notice, Text};
use receipts::Kept;
use reported::Report;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::timeout;

/// The mount. Its rows are in the database of Channels.
pub const NAME: &str = "ebay-account-deletion";
const CHANNELS: &str = "channels";

const NOTICES: &str = "/api/channels-webhooks/ebay/account-deletion";
const LOOKUP: &str = "/api/channels/staff/ebay-account-deletion/lookup";
const COUNT: &str = "/api/channels/staff/ebay-account-deletion/subject-data-count";

/// The most bytes a notice may have, and how long it may take to arrive.
const LARGEST: usize = 64 * 1024;
const LONGEST: Duration = Duration::from_secs(5);

/// Every refusal is told here, because no caller is told one in the host's words.
const fn rule(method: Method, path: &'static str, access: Access, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access,
        refusals: Refusals {
            signed_out: None,
            forbidden: None,
        },
        waits,
    }
}

const fn relayed(method: Method, path: &'static str, asked: Option<Asked>) -> Relayed {
    Relayed {
        method,
        path,
        asked,
    }
}

const fn optional(name: &'static str) -> Setting {
    Setting {
        name,
        is_needed: false,
    }
}

pub static CONTEXT: Context = Context {
    mount: &Mount {
        name: NAME,
        rules: &[
            rule(Method::GET, NOTICES, Access::Open, Waits::All),
            rule(Method::POST, NOTICES, Access::Open, Waits::None),
            rule(Method::POST, LOOKUP, Access::Optional, Waits::None),
            rule(Method::GET, COUNT, Access::Optional, Waits::All),
        ],
        relayed: &[
            // It is refused, which no handler of a `GET` can tell from one.
            relayed(Method::HEAD, NOTICES, None),
            // Who signs in with a token, or with nothing, is a service on staging, whom only the TypeScript knows.
            relayed(Method::POST, LOOKUP, Some(Asked::Header("authorization"))),
            relayed(Method::GET, COUNT, Some(Asked::Header("authorization"))),
            relayed(Method::POST, LOOKUP, Some(Asked::NoHeader("cookie"))),
            relayed(Method::GET, COUNT, Some(Asked::NoHeader("cookie"))),
            relayed(
                Method::POST,
                LOOKUP,
                Some(Asked::Larger(Most::fixed(staff::LARGEST))),
            ),
        ],
        projections: chase_sets_channels_api::PROJECTIONS,
    },
    reads: &[CHANNELS],
    settings: &[
        optional(settings::ENDPOINT),
        optional(settings::TOKEN),
        optional(settings::CLIENT_ID),
        optional(settings::CLIENT_SECRET),
        optional(settings::KEYRING),
        optional(settings::STAND_IN),
        optional(settings::ENVIRONMENT),
    ],
    answers: |hosted| Arc::new(Deletions::new(hosted)),
};

/// Why a notice was not taken in.
#[derive(Debug, Eq, PartialEq)]
enum Stop {
    Refused(StatusCode, &'static str),
    /// Only the TypeScript API can tell what this is. Nothing was stored.
    Left,
}

impl Stop {
    fn refused(status: u16, code: &'static str) -> Self {
        let status = StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
        Self::Refused(status, code)
    }
}

const NOT_CONFIGURED: &str = "ebay_account_deletion_not_configured";
const NO_AUTHORITY: &str = "ebay_account_deletion_key_authority_unavailable";
const NOT_SIGNED: &str = "ebay_account_deletion_signature_invalid";
const NO_BODY: &str = "ebay_account_deletion_body_invalid";

struct Deletions {
    db: Pool,
    /// None where no notices are taken.
    told: Option<settings::Told>,
    /// None where eBay's keys cannot be asked for.
    keys: Option<Arc<Keys>>,
    keyring: Option<Keyring>,
}

impl Deletions {
    /// # Panics
    /// On settings the host did not look at before, which it does when it starts.
    fn new(hosted: &Hosted) -> Self {
        let settings = Settings::read(|name| hosted.setting(name));
        let settings = settings.unwrap_or_else(|(name, why)| panic!("{name} {why}"));
        let db = hosted.database(CHANNELS);
        let keys = settings.application.map(|application| {
            let names = Names {
                db: db.clone(),
                environment: application.environment,
            };
            Arc::new(Keys::new(application, Some(names)))
        });
        Self {
            db,
            told: settings.told,
            keys,
            keyring: settings.keyring,
        }
    }

    /// eBay asks whether this address is ours before it sends anything there.
    fn challenged(&self, call: &Call) -> (StatusCode, Value) {
        let error = |status, code: &str| (status, json!({ "error": { "code": code } }));
        let Some(told) = &self.told else {
            return error(StatusCode::SERVICE_UNAVAILABLE, NOT_CONFIGURED);
        };
        let mut codes = call.query.all("challenge_code");
        match (codes.next(), codes.next()) {
            (Some(code), None) if !code.is_empty() => {
                let response = told.challenge_response(code);
                (StatusCode::OK, json!({ "challengeResponse": response }))
            }
            _ => error(
                StatusCode::BAD_REQUEST,
                "ebay_account_deletion_challenge_invalid",
            ),
        }
    }

    /// Takes a notice in once it is sure that eBay sent it. The order of the refusals is the TypeScript's.
    async fn hear(&self, call: Call, report: &mut Report) -> Result<(), Stop> {
        if self.told.is_none() {
            return Err(Stop::refused(503, NOT_CONFIGURED));
        }
        let Some(keys) = &self.keys else {
            return Err(Stop::refused(503, NO_AUTHORITY));
        };
        if !is_json(&call.header("content-type").unwrap_or_default()) {
            return Err(Stop::refused(415, "ebay_account_deletion_media_invalid"));
        }
        let header = call.header("x-ebay-signature");
        let signature = signature::read(header.as_deref()).map_err(|why| {
            report.refusal = Some(why);
            Stop::refused(412, NOT_SIGNED)
        })?;
        let body = timeout(LONGEST, call.body.read_up_to(LARGEST)).await;
        let body = body.map_err(|_| Stop::refused(408, NO_BODY))?;
        let body = body.map_err(|unread| Stop::Refused(unread.status, NO_BODY))?;
        let payload = match notice::parse(&body) {
            Text::Json(payload) => payload,
            Text::Garbled | Text::Empty => return Err(Stop::refused(400, NO_BODY)),
            Text::Unclear => return Err(Stop::Left),
        };
        let authority = keys.of(&signature.kid, &mut report.asked).await;
        let authority = authority.ok_or(Stop::refused(503, NO_AUTHORITY))?;
        let why = match authority {
            Authority::Foreign => return Err(Stop::Left),
            Authority::Known { digest, .. } if digest != signature.digest => "digest-mismatch",
            Authority::Known { key, digest } => {
                let signed = notice::rewritten(&payload);
                match signature::is_by(&key, digest, signed.as_bytes(), &signature.bytes) {
                    true => "",
                    false => "signature-mismatch",
                }
            }
        };
        if !why.is_empty() {
            report.refusal = Some(why);
            return Err(Stop::refused(412, NOT_SIGNED));
        }
        let notice = Notice::read(&payload)
            .ok_or(Stop::refused(400, "ebay_account_deletion_payload_invalid"))?;
        match receipts::keep(&self.db, self.keyring.as_ref(), &notice).await {
            Ok(Kept::Recorded | Kept::Before) => {
                keys.keep_name(&signature.kid).await;
                Ok(())
            }
            Ok(Kept::Otherwise) => {
                Err(Stop::refused(409, "ebay_account_deletion_receipt_conflict"))
            }
            // What was not kept for certain is never acknowledged, so eBay sends it again.
            Err(_) => Err(Stop::refused(
                503,
                "ebay_account_deletion_receipt_unavailable",
            )),
        }
    }

    async fn noticed(&self, call: Call) -> Answer {
        // Another host may ask eBay for the same key again.
        changes_only_databases();
        let mut report = Report::default();
        match self.hear(call, &mut report).await {
            Ok(()) => {
                report.of_notice(StatusCode::OK);
                Answer::ok(json!({ "received": true }))
            }
            Err(Stop::Refused(status, code)) => {
                report.of_notice(status);
                Answer::refused(status, code, None)
            }
            Err(Stop::Left) => Answer::relayed(),
        }
    }
}

/// `/^application\/json(?:\s*;|$)/i`
fn is_json(kind: &str) -> bool {
    const JSON: &str = "application/json";
    let named = kind.get(..JSON.len());
    let rest = || kind[JSON.len()..].trim_start_matches(js::is_whitespace);
    named.is_some_and(|named| named.eq_ignore_ascii_case(JSON))
        && (kind.len() == JSON.len() || rest().starts_with(';'))
}

impl Answers for Deletions {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            Ok(match (rule.path, &rule.method) {
                (NOTICES, &Method::GET) => {
                    let (status, body) = self.challenged(&call);
                    reported::of_challenge(status);
                    Answer::new(status, body)
                }
                (NOTICES, _) => self.noticed(call).await,
                (path, _) => staff::answer(&self.db, self.keyring.as_ref(), path, call).await,
            })
        })
    }

    fn always(&self, _rule: &Rule) -> &'static [(&'static str, &'static str)] {
        &[("cache-control", "no-store")]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_json_is_read() {
        for (kind, is_read) in [
            ("application/json", true),
            ("Application/JSON;charset=utf-8", true),
            ("application/json \u{a0}; a", true),
            ("application/json ", false),
            ("application/jsonp", false),
            ("application/json, application/json", false),
            ("text/json", false),
            ("application/jso\u{e9}", false),
            ("", false),
        ] {
            assert_eq!(is_json(kind), is_read, "{kind:?}");
        }
    }
}

//! A person reports the profile of an account: `account-profile-reports/api/`.
//!
//! Whoever reports is told that it was received, whether or not the account exists, was reported by theirs
//! before, or can be reported now. What it is about reaches those who look into it as an event.

use crate::{
    NAME,
    attempts::Key,
    changes::{self, Stop},
    nobody, uncached,
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, Type, append, column, create_id,
};
use chase_sets_projection_runner::{js, time};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `identityAccountProfileReportReasons`
pub const REASONS: [&str; 7] = [
    "impersonation-or-deception",
    "harassment-or-abuse",
    "hate-or-discrimination",
    "sexual-exploitation",
    "personal-information",
    "spam-or-manipulation",
    "other",
];
/// `identityAccountProfileReportDetailsMaxLength`
pub const LONGEST: usize = 1_000;

const REPORTED: &str = "identity.account-profile.report-submitted";
const TRY: &str = "INSERT INTO identity_account_profile_report_attempts (attempt_key, request_digest) \
    VALUES ($1, $2) ON CONFLICT (attempt_key) DO NOTHING RETURNING attempt_key";
const TRIED: &str =
    "SELECT request_digest FROM identity_account_profile_report_attempts WHERE attempt_key = $1";
/// Whether theirs did not report it before, and it is there and open.
const ELIGIBLE: &str = "SELECT NOT EXISTS (SELECT 1 FROM event_store_streams WHERE stream_id = $1) \
    AND COALESCE(( \
      SELECT event_type IN ('identity.account.created', 'identity.account.reactivated') \
      FROM event_store_events \
      WHERE stream_id = $2 AND tenant_id = $3 \
        AND event_type IN ('identity.account.created', 'identity.account.suspended', \
                           'identity.account.reactivated', 'identity.account.closed') \
      ORDER BY stream_version DESC LIMIT 1 \
    ), false)";

/// What a request says.
#[derive(Debug, Eq, PartialEq)]
struct Report {
    attempt: Key,
    reason: &'static str,
    details: Option<String>,
}

impl Report {
    /// `parseAccountProfileReportSubmission`
    fn read(body: &Value) -> Option<Self> {
        let body = body.as_object().filter(|body| body.len() == 3)?;
        let reason = body.get("reason")?.as_str()?;
        let details = match body.get("details")? {
            Value::Null => None,
            details => Some(js::trim(details.as_str()?)).filter(|text| !text.is_empty()),
        };
        let is_kept = |text: &str| js::length(text) <= LONGEST && !text.contains('\0');
        details.is_none_or(is_kept).then_some(Self {
            attempt: Key::read(body.get("attemptId")?.as_str()?)?,
            reason: REASONS.into_iter().find(|known| *known == reason)?,
            details: details.map(str::to_owned),
        })
    }
}

/// `parseAccountId`
fn is_account(id: &str) -> bool {
    let is_part = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    id.strip_prefix("acc_")
        .is_some_and(|rest| (1..=128).contains(&rest.len()) && rest.bytes().all(is_part))
}

/// Of texts in their order, whether each is there or not.
fn digest(parts: &Value) -> String {
    let hash = Sha256::digest(js::stringify(parts).as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `POST /accounts/:accountId/profile-reports`
pub async fn submit(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let Some(caller) = call.caller else {
        return Ok(uncached(nobody()));
    };
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(refused) => return Ok(uncached(refused)),
    };
    let report = coerce::parse(&body).and_then(|body| Report::read(&body));
    let target = call.params.get("accountId");
    let (status, told) = match report.filter(|_| is_account(target)) {
        None => (StatusCode::BAD_REQUEST, refused("invalid_profile_report")),
        Some(report) => {
            let context = Context {
                tenant_id: caller.tenant_id,
                performed_by_user_id: caller.user_id,
                for_account_id: caller.account_id,
                trace: call.trace,
            };
            match received(db, &context, target, &report).await {
                Ok(()) => (StatusCode::ACCEPTED, json!({ "status": "received" })),
                Err(Stop::Conflict(code)) => (StatusCode::CONFLICT, refused(code)),
                Err(_) => (
                    StatusCode::SERVICE_UNAVAILABLE,
                    refused("profile_report_unavailable"),
                ),
            }
        }
    };
    Ok(uncached(Answer::new(status, told)))
}

fn refused(code: &str) -> Value {
    json!({ "error": { "code": code } })
}

async fn received(db: &Pool, context: &Context, target: &str, report: &Report) -> Result<(), Stop> {
    if !is_account(&context.for_account_id) {
        return Err(Stop::Unknown);
    }
    let mut session = db.session().await?;
    changes::begin(&mut session).await?;
    let stored = store(&mut session, context, target, report).await;
    changes::finish(&mut session, stored).await
}

/// An attempt is remembered also where nothing comes of it, so that sending it again never reports an account
/// that opened since.
async fn store(
    session: &mut Session,
    context: &Context,
    target: &str,
    report: &Report,
) -> Result<(), Stop> {
    let (tenant, reporter) = (&context.tenant_id, &context.for_account_id);
    let is_own = target == reporter;
    if !is_own {
        changes::hold(session, &json!([NAME, tenant, "account", target])).await?;
    }
    let attempt = digest(&json!([tenant, reporter, report.attempt.text()]));
    let asked = digest(&json!([target, report.reason, report.details]));
    let row = [(&attempt as _, Type::TEXT), (&asked as _, Type::TEXT)];
    if session.query(TRY, &row).await?.is_empty() {
        let tried = session.query(TRIED, &[(&attempt, Type::TEXT)]).await?;
        let tried = tried
            .first()
            .map(|row| column::<&str>(row, 0))
            .transpose()?;
        let is_same = tried == Some(asked.as_str());
        return is_same
            .then_some(())
            .ok_or(Stop::Conflict("attempt_conflict"));
    }
    let stream = digest(&json!([tenant, reporter, target]));
    let stream = format!("identity.account-profile-report-{stream}");
    let account = format!("identity.account-{target}");
    let about = [
        (&stream as _, Type::TEXT),
        (&account as _, Type::TEXT),
        (tenant as _, Type::TEXT),
    ];
    if is_own {
        return Ok(());
    }
    let rows = session.query(ELIGIBLE, &about).await?;
    if !column::<bool>(rows.first().ok_or(Stop::Unknown)?, 0)? {
        return Ok(());
    }
    let payload = json!({
        "version": 1,
        "reportId": create_id("rpt"),
        "targetType": "account-profile",
        "targetId": target,
        "reporterAccountId": reporter,
        "reason": report.reason,
        "details": report.details,
        "submittedAt": time::iso(changes::now() as i64).ok_or(Stop::Unknown)?,
    });
    let events = [NewEvent {
        kind: REPORTED,
        payload,
        metadata: Value::Null,
    }];
    let append = Append {
        stream: &stream,
        expected: Expected::Version(0),
        context,
        events: &events,
    };
    self::append(session, append).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "0F8FAD5B-d9cb-4a3b-8c1d-7a9f2f6b1c2d";

    fn body() -> Value {
        json!({ "attemptId": KEY, "reason": "other", "details": " \u{1f0a1} \u{feff}" })
    }

    #[test]
    fn a_report_says_why_and_may_say_more() {
        let report = Report::read(&body()).unwrap();
        assert_eq!(report.attempt.text(), KEY.to_lowercase());
        assert_eq!(report.details.as_deref(), Some("\u{1f0a1}"));
        for (details, kept) in [
            (Value::Null, None),
            (json!(" \t"), None),
            (json!("\u{1f0a1}".repeat(500)), Some(1_000)),
        ] {
            let mut body = body();
            body["details"] = details;
            let report = Report::read(&body).unwrap();
            assert_eq!(report.details.map(|text| js::length(&text)), kept);
        }
    }

    #[test]
    fn a_report_that_says_anything_else_is_none() {
        for (field, value) in [
            ("attemptId", json!("att_1")),
            ("attemptId", json!(7)),
            ("reason", json!("Other")),
            ("reason", Value::Null),
            ("details", json!(7)),
            ("details", json!("a\0b")),
            ("details", json!("\u{1f0a1}".repeat(501))),
            ("more", Value::Null),
        ] {
            let mut body = body();
            body[field] = value;
            assert_eq!(Report::read(&body), None, "{field}");
        }
        for field in ["attemptId", "reason", "details"] {
            let mut body = body();
            body.as_object_mut().unwrap().remove(field);
            assert_eq!(Report::read(&body), None, "{field}");
        }
        for other in [json!(null), json!([]), json!("x")] {
            assert_eq!(Report::read(&other), None);
        }
    }

    #[test]
    fn an_account_is_named_by_its_id_as_it_is() {
        let longest = format!("acc_{}", "a".repeat(128));
        for id in ["acc_1", "acc_a-B_9", &longest] {
            assert!(is_account(id), "{id}");
        }
        let longer = format!("{longest}a");
        for id in [
            "",
            "acc_",
            " acc_1",
            "acc_1 ",
            "acc_1.",
            "usr_1",
            "acc_\u{e9}",
            &longer,
        ] {
            assert!(!is_account(id), "{id}");
        }
    }

    /// What `digest` of runtime.ts makes of the same.
    #[test]
    fn an_attempt_is_where_the_typescript_looks_for_it() {
        let told = digest(&json!(["acc_1", "other", "Zo\u{eb} \"Q\""]));
        assert_eq!(
            told,
            "e295d32ea1fba3bb136244dcaac0d8cfd8abb0e113d4c9c04bccd795bf29a949"
        );
        assert_eq!(
            digest(&json!(["acc_1", "other", null])),
            "b66576e24012fc6eec07b3468ab0d81db7028f082e38cd0debd042392e85e944"
        );
    }
}

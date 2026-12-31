//! The files that staff take away: the invitations of the dashboard, and the cases someone has to look at.
//! Making one stores it for a while, with who asked for it and why. `csat/api/admin-http.ts` and
//! `attention/api/route.ts`, with `csat/api/runtime.ts` and the retention of `privacy/domain/policy.ts`.

use crate::{
    analytics, attention,
    dashboard::Filters,
    queue::{self, Cursor},
    times,
};
use chase_sets_api_mounts::{
    Answer, Failed, File, Query, coerce,
    csv::{self, Lines, Quotes, Style},
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, create_id, now};
use chase_sets_projection_runner::{js, time};
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};

pub const PERMISSION: &str = "customer-feedback.privacy.export-sensitive-feedback";

const NAME: &str = "customer-feedback-export.csv";
/// `csvCell`
const STYLE: Style = Style {
    quotes: Quotes::Always,
    guarded: &['=', '+', '-', '@'],
};
/// As the file has them, after the mark that tells a spreadsheet how it is written.
const OF_INVITATIONS: &str = "\u{feff}invitation_id,state,survey_version,question_version,outcome_code,customer_role,\
    eligible_at,issued_at,presented_at,submitted_at,rating,follow_up_consent";
const OF_CASES: &str = "case_id,state,reason,priority,owner_id,due_at,triage_due_at";
/// How many invitations are read at once.
const PAGE: i64 = 100;

const POLICY: &str = "customer-feedback.retention-schedule";
/// `decodeRetentionPolicy` wants every one of them, whichever is used.
const TERMS: [&str; 7] = [
    "responseContentDays",
    "directIdentifiersDays",
    "invitationDiagnosticsDays",
    "operatorNotesDays",
    "deliveryArtifactDays",
    KEPT,
    "structuralAuditDays",
];
const KEPT: &str = "exportArtifactHours";
/// For how many hours a file is kept where no policy says so.
const USUAL: i64 = 24;
const HOUR: i64 = 3_600_000;
/// The policy that is in force at a time, to the millisecond.
const IN_FORCE: &str = "SELECT value FROM platform_policy_documents \
    WHERE policy_key = $1 AND status = 'active' \
        AND date_trunc('milliseconds', effective_from) <= $2::timestamptz \
        AND (effective_until IS NULL OR $2::timestamptz < date_trunc('milliseconds', effective_until)) \
    ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

/// `recordAdminExport`: the note of who asked, and the file where there is one, or neither. A handler reads
/// nothing after it: the host may run a read again, or leave it to the TypeScript, whenever rows find no room.
const RECORD: &str = "WITH recorded_audit AS ( \
        INSERT INTO customer_feedback_csat_export_audits \
            (export_id, actor_id, capability, filters, reason, started_at, completed_at, \
             artifact_expires_at, row_count, result, failure_code) \
        VALUES ($1, $2, $3, $4::jsonb, $5, $6::timestamptz, $7::timestamptz, $8::timestamptz, \
             $9, $10, $11) \
        RETURNING export_id, actor_id, started_at, artifact_expires_at) \
    INSERT INTO customer_feedback_csat_export_artifacts \
        (export_id, actor_id, artifact_content, expires_at, created_at) \
    SELECT export_id, actor_id, $12, artifact_expires_at, started_at FROM recorded_audit \
    WHERE $12 IS NOT NULL";

/// `getAdminExportArtifact`: the file of whoever made it, while it is kept. The first time is noted.
const FETCH: &str = "UPDATE customer_feedback_csat_export_audits AS audit \
    SET downloaded_at = COALESCE(audit.downloaded_at, $3::timestamptz) \
    FROM customer_feedback_csat_export_artifacts AS artifact \
    WHERE audit.export_id = $1 AND audit.actor_id = $2 AND audit.result = 'completed' \
        AND artifact.export_id = audit.export_id AND artifact.actor_id = $2 \
        AND artifact.expires_at > $3::timestamptz \
    RETURNING artifact.artifact_content";

fn reason(query: &Query) -> Result<String, Answer> {
    let reason = reason_code(query.get("reason").unwrap_or_default());
    reason.ok_or_else(|| refused(StatusCode::BAD_REQUEST, "export_reason_code_required"))
}

/// `normalizePrivacyReason`: why something is done, as a code that says nothing of its content.
pub fn reason_code(given: &str) -> Option<String> {
    let reason = js::trim(given).to_lowercase();
    let is_known = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
    let is_code = (3..=64).contains(&reason.len())
        && reason.starts_with(|first: char| first.is_ascii_lowercase())
        && reason.bytes().all(is_known);
    is_code.then_some(reason)
}

pub fn refused(status: StatusCode, code: &str) -> Answer {
    Answer::refused(status, code, None)
}

pub fn unkept(mut answer: Answer) -> Answer {
    let header = (header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer.headers.push(header);
    answer
}

/// How long something is kept by the policy that is in force at a time, or `usual` where there is none.
pub async fn term(db: &Pool, at: &str, name: &str, usual: i64) -> Result<i64, Failed> {
    let rows = rows::all(db, IN_FORCE, &[Bind::Text(POLICY), Bind::Text(at)]).await?;
    match rows.first() {
        None => Ok(usual),
        Some(row) => decoded(&row["value"], name).ok_or_else(rows::unread),
    }
}

/// `decodeRetentionPolicy`, of which only this term is needed.
fn decoded(policy: &Value, name: &str) -> Option<i64> {
    let policy = policy.as_object()?;
    let term = |name: &str| {
        let number = coerce::number(policy.get(name)?)?;
        let is_one = number.fract() == 0.0 && (1.0..=10_000.0).contains(&number);
        is_one.then_some(number as i64)
    };
    TERMS
        .iter()
        .all(|name| term(name).is_some())
        .then(|| term(name))?
}

/// One request for a file, from when it was asked for.
struct Export<'a> {
    id: String,
    actor: &'a str,
    reason: String,
    filters: Value,
    at: String,
    expires: String,
}

/// What a file holds: its lines, and how many of them are rows.
struct Content {
    text: String,
    rows: i64,
}

impl Content {
    fn new(heading: &str) -> Self {
        Self {
            text: heading.to_owned(),
            rows: 0,
        }
    }

    fn add<const N: usize>(&mut self, rows: &[[&Value; N]]) -> Result<(), Failed> {
        let mut lines = Lines::more(STYLE);
        for row in rows {
            let cells = row.iter().map(|cell| coerce::text(Some(cell)));
            let cells: Option<Vec<_>> = cells.collect();
            lines.add(cells.ok_or_else(rows::unread)?);
        }
        let lines = lines.into_bytes();
        self.text += std::str::from_utf8(&lines).map_err(|_| rows::unread())?;
        self.rows += rows.len() as i64;
        Ok(())
    }
}

/// Why there is no file.
enum Stop {
    Refused(Answer),
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl<'a> Export<'a> {
    async fn new(
        db: &Pool,
        actor: &'a str,
        reason: String,
        filters: Value,
    ) -> Result<Self, Failed> {
        let at = now();
        let hours = term(db, &at, KEPT, USUAL).await?;
        let since = times::parse(&at).ok_or_else(rows::unread)?;
        let expires = time::iso(since + hours * HOUR).ok_or_else(rows::unread)?;
        Ok(Self {
            id: create_id("cse"),
            actor,
            reason,
            filters,
            at,
            expires,
        })
    }

    /// Notes how it went, and keeps the file if there is one.
    async fn record(&self, db: &Pool, rows: i64, file: Option<&str>) -> Result<(), Failed> {
        let (result, fault) = match file {
            Some(_) => ("completed", None),
            None => ("failed", Some("export-generation-failed")),
        };
        let (filters, ended) = (js::stringify(&self.filters), now());
        let binds = [
            Bind::Text(&self.id),
            Bind::Text(self.actor),
            Bind::Text(PERMISSION),
            Bind::Text(&filters),
            Bind::Text(&self.reason),
            Bind::Text(&self.at),
            Bind::Text(&ended),
            Bind::Text(&self.expires),
            Bind::Whole(rows),
            Bind::Text(result),
            Bind::Maybe(fault),
            Bind::Maybe(file),
        ];
        rows::all(db, RECORD, &binds).await.map(drop)
    }

    /// Keeps what was made and says where it is. One that could not be made is noted before its caller
    /// is told.
    async fn end(
        self,
        db: &Pool,
        mut content: Content,
        made: Result<(), Stop>,
    ) -> Result<Value, Stop> {
        content.text.push('\n');
        let kept = match made {
            Ok(()) => self.record(db, content.rows, Some(&content.text)).await,
            Err(stop) => {
                self.record(db, content.rows, None).await?;
                return Err(stop);
            }
        };
        if let Err(failed) = kept {
            self.record(db, content.rows, None).await?;
            return Err(failed.into());
        }
        Ok(json!({
            "exportId": self.id,
            "rowCount": content.rows,
            "artifactExpiresAt": self.expires,
            "downloadHref": format!("/export/{}", self.id),
        }))
    }
}

fn answered(told: Result<Value, Stop>) -> Result<Answer, Failed> {
    match told {
        Ok(told) => Ok(unkept(Answer::new(StatusCode::CREATED, told))),
        Err(Stop::Refused(refusal)) => Ok(refusal),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// `GET /export`
pub async fn invitations(db: &Pool, query: &Query, actor: &str) -> Result<Answer, Failed> {
    let reason = match reason(query) {
        Ok(reason) => reason,
        Err(refusal) => return Ok(refusal),
    };
    let filters = Filters::read(query).normalized();
    let export = Export::new(db, actor, reason, filters.told()).await?;
    let mut content = Content::new(OF_INVITATIONS);
    let made = chosen(db, &filters, &mut content).await;
    let told = export.end(db, content, made).await.map(|mut told| {
        told["status"] = "completed".into();
        told
    });
    answered(told)
}

/// Every invitation the filters leave, a page at a time.
async fn chosen(db: &Pool, filters: &Filters<'_>, content: &mut Content) -> Result<(), Stop> {
    let time = |text: Option<&str>, field: &str| {
        let read = |text| times::parse(text).ok_or_else(|| analytics::no_time(field));
        text.map(read).transpose().map_err(Stop::Refused)
    };
    let (from, to) = (time(filters.from, "from")?, time(filters.to, "to")?);
    filters.check_ratings().map_err(Stop::Refused)?;
    let mut page = queue::Asked {
        filters,
        from,
        to,
        after: None,
        is_back: false,
        limit: PAGE,
    };
    loop {
        let told = page.read(db).await?;
        let items = told["items"].as_array().ok_or_else(rows::unread)?;
        let rows = items.iter().map(|item| {
            let survey = &item["surveyVersion"];
            [
                &item["invitationId"],
                &item["state"],
                &survey["surveyVersion"],
                &survey["questionVersion"],
                &item["outcomeCode"],
                &item["customerRole"],
                &item["eligibleAt"],
                &item["issuedAt"],
                &item["presentedAt"],
                &item["submittedAt"],
                &item["rating"],
                &item["followUpConsent"],
            ]
        });
        content.add(&rows.collect::<Vec<_>>())?;
        let Some(next) = told["nextCursor"].as_str() else {
            return Ok(());
        };
        let next = Cursor::read(next).ok_or_else(rows::unread)?;
        page.after = Some(next);
    }
}

/// `GET /attention/export`
pub async fn cases(db: &Pool, query: &Query, actor: &str) -> Result<Answer, Failed> {
    let reason = match reason(query) {
        Ok(reason) => reason,
        Err(refusal) => return Ok(refusal),
    };
    let export = Export::new(db, actor, reason, json!({})).await?;
    let mut content = Content::new(OF_CASES);
    let made = match attention::every(db, &export.at).await {
        Ok(items) => content.add(&items.iter().map(of_a_case).collect::<Vec<_>>()),
        Err(failed) => Err(failed),
    };
    answered(export.end(db, content, made.map_err(Stop::Failed)).await)
}

fn of_a_case(item: &Value) -> [&Value; 7] {
    [
        "caseId",
        "state",
        "reason",
        "priority",
        "ownerId",
        "dueAt",
        "triageDueAt",
    ]
    .map(|name| &item[name])
}

/// `GET /export/:exportId`
pub async fn file(db: &Pool, id: &str, actor: &str) -> Result<Answer, Failed> {
    let at = now();
    let binds = [Bind::Text(id), Bind::Text(actor), Bind::Text(&at)];
    let rows = rows::all(db, FETCH, &binds).await?;
    let Some(row) = rows.into_iter().next() else {
        return Ok(refused(
            StatusCode::NOT_FOUND,
            "export_not_found_or_expired",
        ));
    };
    let content = row.get("artifact_content").and_then(Value::as_str);
    let content = content.ok_or_else(rows::unread)?.to_owned();
    Ok(unkept(Answer::file(File::whole(csv::MEDIA, NAME, content))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reason_is_a_code_and_nothing_else() {
        let longest = "a".repeat(64);
        for (given, told) in [
            ("reason=quality-review", Some("quality-review")),
            ("reason=%20%09Quality-REVIEW2%20", Some("quality-review2")),
            ("reason=a--", Some("a--")),
            // The sign of the Kelvin is a small letter like any other.
            ("reason=as%E2%84%AAed", Some("asked")),
            (&format!("reason={longest}"), Some(&*longest)),
            (&format!("reason={longest}a"), None),
            ("reason=ab", None),
            ("reason=2nd-review", None),
            ("reason=-review", None),
            ("reason=a review", None),
            ("reason=a_review", None),
            ("reason=r%C3%A9view", None),
            ("reason=review%0Aabc", None),
            ("reason=", None),
            ("", None),
        ] {
            let read = reason(&Query::parse(Some(given)));
            assert_eq!(read.as_deref().ok(), told, "{given}");
            if let Err(refusal) = read {
                assert_eq!(refusal.status, StatusCode::BAD_REQUEST);
                let code = json!({ "error": { "code": "export_reason_code_required" } });
                assert_eq!(refusal.body, code);
            }
        }
    }

    #[test]
    fn a_policy_is_read_whole_or_not_at_all() {
        let policy = |change: (&str, Value)| {
            let mut policy = json!({ "more": "x" });
            for name in TERMS {
                policy[name] = 30.into();
            }
            policy[change.0] = change.1;
            decoded(&policy, KEPT)
        };
        for (value, told) in [
            (json!(1), Some(1)),
            (json!(10_000), Some(10_000)),
            (json!(48.0), Some(48)),
            // As `Number` reads them.
            (json!(" 0x10 "), Some(16)),
            (json!([5]), Some(5)),
            (json!(true), Some(1)),
            (json!(0), None),
            (json!(10_001), None),
            (json!(1.5), None),
            (json!(null), None),
            (json!("a day"), None),
            (json!({}), None),
        ] {
            assert_eq!(policy((KEPT, value.clone())), told, "{value}");
            let other = policy(("operatorNotesDays", value.clone()));
            assert_eq!(other, told.and(Some(30)), "{value}");
        }
        for none in [json!(null), json!([]), json!("x"), json!({ KEPT: 24 })] {
            assert_eq!(decoded(&none, KEPT), None, "{none}");
        }
    }

    #[test]
    fn a_file_has_its_heading_and_a_line_for_each_row() {
        let mut content = Content::new("a,b,c");
        content.add::<3>(&[]).unwrap();
        assert_eq!((content.text.as_str(), content.rows), ("a,b,c", 0));
        let values = [
            json!("=1+\"2\""),
            json!(null),
            json!(true),
            json!(4),
            json!("x\ny,"),
            json!("-"),
        ];
        let [a, b, c, d, e, f] = &values;
        content.add(&[[a, b, c]]).unwrap();
        content.add(&[[d, e, f], [b, b, b]]).unwrap();
        assert_eq!(content.rows, 3);
        assert_eq!(
            content.text,
            "a,b,c\n\"'=1+\"\"2\"\"\",\"\",\"true\"\n\"4\",\"x\ny,\",\"'-\"\n\"\",\"\",\"\""
        );
    }

    #[test]
    fn the_filters_of_a_file_are_told_once_and_in_order() {
        let query = "outcomeCodes=b,a,B,b&customerRoles=seller,buyer&states=issued,issued&ratings=5,1,5\
            &from=2026-12-01&followUpConsent=granted&surveyVersion=csat.v2";
        let query = Query::parse(Some(query));
        let told = Filters::read(&query).normalized().told();
        let wanted = json!({
            "from": "2026-12-01",
            "surveyVersion": {
                "surveyKind": "transactional-csat",
                "surveyVersion": "csat.v2",
                "questionVersion": "csat.q.v1",
            },
            "outcomeCodes": ["a", "b", "B"],
            "customerRoles": ["buyer", "seller"],
            "states": ["issued"],
            "ratings": [1.0, 5.0],
            "followUpConsent": "granted",
        });
        assert_eq!(told, wanted);
        let none = Query::default();
        assert_eq!(Filters::read(&none).normalized().told(), json!({}));
    }
}

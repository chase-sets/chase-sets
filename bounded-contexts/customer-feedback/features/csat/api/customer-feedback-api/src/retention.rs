//! One step of the retention: what customers wrote longer ago than the policy says is taken away, up to 500
//! invitations at a time, or only counted. `POST /privacy/retention/runs` of `privacy/api/route.ts`, with
//! `runRetentionBatch` and the lease of `event-core-postgres/row-lease.ts`.

use crate::{
    cases::{Maker, Stop},
    exports,
    privacy::{self, Redaction, fields, is_id, told},
    times::{self, DAY},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, ToSql, Type, column, create_id};
use chase_sets_projection_runner::{postgres::row::node_row, time};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::time::{Duration, Instant};

const USUAL: i64 = 100;
const MOST: i64 = 500;
/// For how many days it is kept where no policy says so.
const KEPT: i64 = 365;

const TTL: Duration = Duration::from_secs(60);
const KEY: &str = "response-retention";
/// An exclusive lock that a release before the lease took for the same work.
const EARLIER: &str = "customer-feedback:response-retention";

const TAKE: &str = "WITH swept AS ( \
        DELETE FROM customer_feedback_retention_leases \
        WHERE lease_key <> $1 AND expires_at <= clock_timestamp() - interval '1 hour') \
    INSERT INTO customer_feedback_retention_leases AS lease (lease_key, holder_id, expires_at) \
    VALUES ($1, $2, clock_timestamp() + $3::double precision * interval '1 millisecond') \
    ON CONFLICT (lease_key) DO UPDATE \
        SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at \
        WHERE lease.expires_at <= clock_timestamp() \
    RETURNING holder_id";
const EXTEND: &str = "UPDATE customer_feedback_retention_leases \
    SET expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond' \
    WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()";
const OWNED: &str = "SELECT 1 FROM customer_feedback_retention_leases \
    WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp() FOR SHARE";
const FREE: &str = "SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1, 0))";
const LEAVE: &str = "DELETE FROM customer_feedback_retention_leases \
    WHERE lease_key = $1 AND holder_id = $2";

const START: &str = "INSERT INTO customer_feedback_retention_runs \
        (run_id, policy_version, data_class, mode, state, started_at, updated_at) \
    VALUES ($1, $2, 'response-content', $3, 'running', $4::timestamptz, $4::timestamptz) \
    ON CONFLICT (run_id) DO NOTHING";
const CURSOR: &str = "SELECT cursor_invitation_id FROM customer_feedback_retention_runs \
    WHERE run_id = $1 AND policy_version = $2 AND mode = $3";
const DUE: &str = "SELECT invitation_id, privacy_hold, \
        response_content_redacted_at IS NOT NULL AS content_redacted, \
        direct_identifiers_redacted_at IS NOT NULL AS identifiers_redacted \
    FROM customer_feedback_csat_invitations \
    WHERE submitted_at < $1::timestamptz \
        AND (response_content_redacted_at IS NULL OR direct_identifiers_redacted_at IS NULL) \
        AND ($2::text IS NULL OR invitation_id > $2) \
    ORDER BY invitation_id ASC LIMIT $3";
const COUNT: &str = "UPDATE customer_feedback_retention_runs \
    SET cursor_invitation_id = $2, scanned_count = scanned_count + $3, \
        eligible_count = eligible_count + $4, redacted_count = redacted_count + $5, \
        held_count = held_count + $6, error_count = error_count + $7, state = $8, \
        updated_at = $9::timestamptz, \
        completed_at = CASE WHEN $8 = 'completed' THEN $9::timestamptz ELSE NULL END \
    WHERE run_id = $1";

fn wrong(code: &str, message: &str) -> Answer {
    told(StatusCode::BAD_REQUEST, code, message)
}

fn not_now(code: &str, message: &str) -> Stop {
    Stop::Refused(told(StatusCode::CONFLICT, code, message))
}

/// What was asked for.
#[derive(Debug, PartialEq)]
struct Asked {
    run: String,
    mode: &'static str,
    most: i64,
}

impl Asked {
    fn read(body: &Map<String, Value>) -> Result<Self, Answer> {
        let given = |name: &str| body.get(name).filter(|value| !value.is_null());
        let mode = match given("mode").and_then(Value::as_str) {
            Some("preview") => "preview",
            Some("execute") => "execute",
            _ => {
                let code = "retention_mode_required";
                return Err(Answer::refused(StatusCode::BAD_REQUEST, code, None));
            }
        };
        let most = given("batchLimit")
            .map_or(Some(USUAL), count)
            .ok_or_else(|| {
                wrong(
                    "invalid_batch_limit",
                    "The batch limit must be a whole number from 1 to 500.",
                )
            })?;
        let run = match given("runId") {
            None => Some(create_id("cfrun")),
            Some(id) => id.as_str().filter(|id| is_id(id)).map(str::to_owned),
        };
        let run = run.ok_or_else(|| {
            wrong(
                "invalid_run_id",
                "That run ID isn't valid. Leave it out to start a new run.",
            )
        })?;
        Ok(Self { run, mode, most })
    }
}

/// A safe whole number from 1, which counts as 500 at most.
fn count(value: &Value) -> Option<i64> {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    let number = value.is_number().then(|| coerce::number(value))??;
    let is_one = number.fract() == 0.0 && (1.0..=SAFE).contains(&number);
    is_one.then_some((number as i64).min(MOST))
}

/// `POST /privacy/retention/runs`
pub async fn run(db: &Pool, body: Body, maker: &Maker) -> Result<Answer, Failed> {
    let asked = match fields(body).await.and_then(|body| Asked::read(&body)) {
        Ok(asked) => asked,
        Err(refusal) => return Ok(refusal),
    };
    match alone(db, &asked, maker).await {
        Ok(answer) | Err(Stop::Refused(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// `tryWithRowLease`: one step at a time, whichever host runs it.
async fn alone(db: &Pool, asked: &Asked, maker: &Maker) -> Result<Answer, Stop> {
    let Some(mut lease) = Lease::take(db).await? else {
        return Err(not_now(
            "retention_already_running",
            "A retention run is already going. Try again when it has finished.",
        ));
    };
    let done = step(db, asked, maker, &mut lease).await;
    let left = lease.leave().await;
    let answer = done?;
    left?;
    Ok(answer)
}

/// `runAdmittedRetentionBatch`
async fn step(
    db: &Pool,
    asked: &Asked,
    maker: &Maker,
    lease: &mut Lease<'_>,
) -> Result<Answer, Stop> {
    let started = [
        text(&asked.run),
        text(&privacy::VERSION),
        text(&asked.mode),
        text(&maker.at),
    ];
    lease.stores(START, &started).await?;
    let started = named(db, CURSOR, &started[..3]).await?;
    let started = started.first().ok_or_else(|| {
        not_now(
            "retention_run_mismatch",
            "That run was started in another mode or under an older policy. Start a new run.",
        )
    })?;
    let cursor = started["cursor_invitation_id"].as_str();

    let days = exports::term(db, &maker.at, "responseContentDays", KEPT).await?;
    let before = times::parse(&maker.at).and_then(|at| time::iso(at - days * DAY));
    let before = before.ok_or_else(unread)?;
    let due = [text(&before), text(&cursor), whole(&asked.most)];
    let due = named(db, DUE, &due).await?;

    let (mut redacted, mut held, mut errors) = (0_i64, 0_i64, 0_i64);
    for row in &due {
        if is_held(&row["privacy_hold"]) {
            held += 1;
            continue;
        }
        if asked.mode == "preview" {
            continue;
        }
        let id = row["invitation_id"].as_str().ok_or_else(unread)?;
        lease.confirm().await?;
        let scope = left(row);
        let redaction = Redaction {
            scope,
            reason: "retention-schedule-elapsed".into(),
            actor: "customer-feedback-retention",
            key: format!("{}:{id}:{scope}", privacy::VERSION),
            at: &maker.at,
        };
        match privacy::change(db, id, maker, |one| one.redact(&redaction)).await {
            Ok(_) => redacted += 1,
            // One that was held or changed meanwhile among them. A run that begins later meets it again.
            Err(_) => errors += 1,
        }
    }

    let last = due.last().and_then(|row| row["invitation_id"].as_str());
    let cursor = last.or(cursor);
    let scanned = due.len() as i64;
    let is_done = scanned < asked.most;
    let state = if is_done { "completed" } else { "running" };
    let eligible = scanned - held;
    let counts = [
        text(&asked.run),
        text(&cursor),
        whole(&scanned),
        whole(&eligible),
        whole(&redacted),
        whole(&held),
        whole(&errors),
        text(&state),
        text(&maker.at),
    ];
    lease.stores(COUNT, &counts).await?;
    let told = json!({
        "runId": asked.run,
        "mode": asked.mode,
        "scannedCount": scanned,
        "eligibleCount": eligible,
        "redactedCount": redacted,
        "heldCount": held,
        "errorCount": errors,
        "cursorInvitationId": cursor,
        "state": state,
    });
    let status = if is_done {
        StatusCode::OK
    } else {
        StatusCode::ACCEPTED
    };
    Ok(Answer::new(status, told))
}

/// Whether a hold of the page still holds.
fn is_held(hold: &Value) -> bool {
    let is_none = matches!(hold, Value::Null | Value::Bool(false));
    !is_none && hold.get("releasedAt").is_none_or(Value::is_null)
}

/// What the page still has of a response, some of which staff may have taken away before.
fn left(row: &Map<String, Value>) -> &'static str {
    let is_gone = |part: &str| row[part] == true;
    if is_gone("content_redacted") {
        privacy::IDENTIFIERS
    } else if is_gone("identifiers_redacted") {
        privacy::CONTENT
    } else {
        privacy::ALL
    }
}

fn text(value: &(dyn ToSql + Sync)) -> Param<'_> {
    (value, Type::TEXT)
}

fn whole(value: &i64) -> Param<'_> {
    (value, Type::INT8)
}

async fn named(
    db: &Pool,
    sql: &str,
    params: &[Param<'_>],
) -> Result<Vec<Map<String, Value>>, Failed> {
    let rows = db.session().await?.query(sql, params).await?;
    let rows = rows.iter().map(|row| node_row(row).map_err(|_| unread()));
    rows.collect()
}

/// The right to take the one step that may be taken at a time. The TypeScript extends it by a clock of its own;
/// here it is extended before each invitation.
struct Lease<'a> {
    db: &'a Pool,
    holder: String,
    /// Until when nobody else can have it, counted from before the database was asked.
    until: Instant,
}

impl<'a> Lease<'a> {
    /// None while someone else has it.
    async fn take(db: &'a Pool) -> Result<Option<Self>, Failed> {
        let mut session = db.session().await?;
        let (holder, asked) = (create_id("lease"), Instant::now());
        let params = [text(&KEY), text(&holder), (&millis(), Type::FLOAT8)];
        let taken = session.query(TAKE, &params).await?;
        drop(session);
        let lease = Self {
            db,
            holder,
            until: asked + TTL,
        };
        if taken.is_empty() {
            return Ok(None);
        }
        if lease.is_over() {
            // Someone else may have it already, and whether it could be given back changes nothing.
            let _ = lease.leave().await;
            return Ok(None);
        }
        Ok(Some(lease))
    }

    fn is_over(&self) -> bool {
        Instant::now() >= self.until
    }

    fn own(&self) -> [Param<'_>; 2] {
        [text(&KEY), text(&self.holder)]
    }

    /// Stores with one statement, which does nothing if someone else has the lease by the time it ends.
    async fn stores(&self, sql: &str, params: &[Param<'_>]) -> Result<(), Failed> {
        let mut session = self.db.session().await?;
        session.begin().await?;
        session.execute(sql, params).await?;
        if self.is_over() || session.query(OWNED, &self.own()).await?.is_empty() {
            return Err(lost());
        }
        alone_since_earlier(&mut session).await?;
        Ok(session.commit().await?)
    }

    async fn confirm(&mut self) -> Result<(), Failed> {
        if self.is_over() {
            return Err(lost());
        }
        let asked = Instant::now();
        let mut session = self.db.session().await?;
        let [key, holder] = self.own();
        let params = [key, holder, (&millis(), Type::FLOAT8)];
        if session.execute(EXTEND, &params).await? != 1 {
            return Err(lost());
        }
        alone_since_earlier(&mut session).await?;
        self.until = self.until.max(asked + TTL);
        if self.is_over() { Err(lost()) } else { Ok(()) }
    }

    async fn leave(self) -> Result<(), Failed> {
        let mut session = self.db.session().await?;
        session.execute(LEAVE, &self.own()).await?;
        Ok(())
    }
}

fn millis() -> f64 {
    TTL.as_secs_f64() * 1_000.0
}

/// Refuses while the lock of an earlier release is seen to be held.
async fn alone_since_earlier(session: &mut Session) -> Result<(), Failed> {
    let rows = session.query(FREE, &[text(&EARLIER)]).await?;
    let is_free: bool = column(rows.first().ok_or_else(unread)?, 0)?;
    if is_free { Ok(()) } else { Err(lost()) }
}

fn lost() -> Failed {
    Failed("another run of the retention may have begun".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_is_asked_for_in_full() {
        let read = |body: Value| Asked::read(body.as_object().unwrap());
        let told = |run: &str, mode, most| {
            let run = run.to_owned();
            Ok(Asked { run, mode, most })
        };
        for (body, wanted) in [
            (
                json!({ "mode": "preview", "runId": "run_1", "batchLimit": null }),
                told("run_1", "preview", 100),
            ),
            (
                json!({ "mode": "execute", "runId": "a-B_9", "batchLimit": 1 }),
                told("a-B_9", "execute", 1),
            ),
            (
                json!({ "mode": "execute", "runId": "1", "batchLimit": 7.0 }),
                told("1", "execute", 7),
            ),
            (
                json!({ "mode": "execute", "runId": "1", "batchLimit": 9_007_199_254_740_991_i64 }),
                told("1", "execute", 500),
            ),
        ] {
            assert_eq!(read(body.clone()), wanted, "{body}");
        }
        let new = read(json!({ "mode": "preview" })).unwrap();
        assert!(new.run.starts_with("cfrun_"));
        for (body, code) in [
            (json!({ "mode": "delete" }), "retention_mode_required"),
            (
                json!({ "mode": "execute", "batchLimit": "5" }),
                "invalid_batch_limit",
            ),
            (
                json!({ "mode": "execute", "batchLimit": 1.5 }),
                "invalid_batch_limit",
            ),
            (
                json!({ "mode": "execute", "batchLimit": true }),
                "invalid_batch_limit",
            ),
            (
                json!({ "mode": "execute", "batchLimit": 1e300 }),
                "invalid_batch_limit",
            ),
            (json!({ "mode": "execute", "runId": 7 }), "invalid_run_id"),
            (
                json!({ "mode": "execute", "runId": "a".repeat(129) }),
                "invalid_run_id",
            ),
        ] {
            let refusal = read(body.clone()).unwrap_err();
            assert_eq!(refusal.status, StatusCode::BAD_REQUEST);
            assert_eq!(refusal.body["error"]["code"], code, "{body}");
        }
    }

    #[test]
    fn only_what_is_left_is_taken_away() {
        for (content, identifiers, scope) in [
            (false, false, "all-sensitive"),
            (true, false, "direct-identifiers"),
            (false, true, "response-content"),
        ] {
            let row = json!({ "content_redacted": content, "identifiers_redacted": identifiers });
            assert_eq!(left(row.as_object().unwrap()), scope);
        }
    }

    #[test]
    fn a_hold_holds_until_it_is_released() {
        for (hold, is) in [
            (json!(null), false),
            (json!({ "holdId": "h", "releasedAt": null }), true),
            (json!({ "holdId": "h" }), true),
            (json!({ "releasedAt": "2026-12-30T10:00:00.000Z" }), false),
        ] {
            assert_eq!(is_held(&hold), is, "{hold}");
        }
    }
}

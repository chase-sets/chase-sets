//! What one customer wrote: who may read it, take it from the pages or keep it from being taken away, and the
//! audit of all that. Five of the routes of `privacy/api/route.ts`, with `privacy/api/runtime.ts` and
//! `csat/domain/invitation-decider.ts`; the runs of the retention are in `retention.rs`.
//!
//! No error and no log here holds anything a customer wrote.

use crate::{
    Binds, NAME,
    cases::{Maker, Stop},
    exports::{self, refused, unkept},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{
    Append, Expected, NewEvent, Pool, StoreError, Type, append, column, create_id, now,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// `privacyPermission`
pub const VIEW: &str = "customer-feedback.privacy.view-comments";
pub const REDACT: &str = "customer-feedback.privacy.redact-feedback";
pub const HOLD: &str = "customer-feedback.privacy.manage-feedback-holds";
pub const AUDIT: &str = "customer-feedback.privacy.audit-feedback-privacy";

pub const VERSION: &str = "customer-feedback-privacy.v1";
pub const ALL: &str = "all-sensitive";
pub const CONTENT: &str = "response-content";
pub const IDENTIFIERS: &str = "direct-identifiers";

const HELD: &str = "customer-feedback.response.privacy-hold-placed";
const RELEASED: &str = "customer-feedback.response.privacy-hold-released";
const REDACTED: &str = "customer-feedback.response.redacted";

/// More events than one invitation will ever have.
const MOST: i64 = 10_000;
/// `COMMAND_KEY_MAX_LENGTH`
const LONGEST_KEY: usize = 200;
const MOST_AUDITED: i64 = 500;

const STREAM: &str =
    "SELECT stream_id FROM customer_feedback_csat_invitations WHERE invitation_id = $1";
/// What a customer wrote stays in the database, because nothing is decided on it.
const HISTORY: &str = "SELECT stream_version, event_type, \
        CASE event_type WHEN 'customer-feedback.survey.submitted' THEN '{}'::jsonb ELSE payload END \
    FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT $2";
const RESPONSE: &str = "SELECT invitation_id, comment, follow_up_consent, follow_up_consent_version, \
        follow_up_consent_statement, follow_up_consent_at::text, \
        follow_up_consent_subject_account_id, follow_up_consent_purpose, \
        follow_up_consent_applicability \
    FROM customer_feedback_csat_invitations WHERE invitation_id = $1";
/// Who read what a customer wrote. Nothing may be read after it: the host may run a read again, or leave it to
/// the TypeScript, whenever rows find no room.
const VIEWED: &str = "INSERT INTO customer_feedback_privacy_audit \
        (audit_id, invitation_id, action, actor_id, capability, outcome, occurred_at) \
    VALUES ($1, $2, 'sensitive-response-viewed', $3, 'view-comments', $4, $5::timestamptz)";
const AUDITED: &str = "WITH privacy_audit AS ( \
        SELECT audit_id, invitation_id, action, actor_id, capability, scope, reason, \
            outcome, metadata, occurred_at \
        FROM customer_feedback_privacy_audit \
        UNION ALL \
        SELECT audit_id, invitation_id, action, actor_id, capability, scope, reason, \
            outcome, metadata, occurred_at \
        FROM customer_feedback_response_privacy_audit \
        UNION ALL \
        SELECT export_id AS audit_id, NULL AS invitation_id, 'sensitive-export' AS action, \
            actor_id, capability, NULL AS scope, reason, \
            CASE WHEN result = 'completed' THEN 'succeeded' ELSE 'failed' END AS outcome, \
            jsonb_build_object( \
                'normalizedFilters', filters, \
                'rowCount', row_count, \
                'artifactExpiresAt', artifact_expires_at, \
                'failureCode', failure_code) AS metadata, \
            started_at AS occurred_at \
        FROM customer_feedback_csat_export_audits) \
    SELECT audit_id, invitation_id, action, actor_id, capability, scope, reason, \
        outcome, metadata, occurred_at::text \
    FROM privacy_audit";

/// `refused` of the route file.
pub fn told(status: StatusCode, code: &str, message: &str) -> Answer {
    Answer::error(status, code, message)
}

fn wrong(code: &str, message: &str) -> Answer {
    told(StatusCode::BAD_REQUEST, code, message)
}

/// `readBody`: one with fields.
pub async fn fields(body: Body) -> Result<Map<String, Value>, Answer> {
    match coerce::parse(&body.read().await?) {
        Some(Value::Object(fields)) => Ok(fields),
        _ => Err(wrong(
            "invalid_request",
            "We couldn't read this request, so nothing was changed. Check it and try again.",
        )),
    }
}

/// `isId`
pub fn is_id(text: &str) -> bool {
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-');
    (1..=128).contains(&text.len()) && text.bytes().all(is_known)
}

/// `privacyReason` of a body, whose code says nothing of what it is about.
fn reason(body: &Map<String, Value>, code: &str) -> Result<String, Answer> {
    let given = body.get("reason").and_then(Value::as_str);
    let reason = given.and_then(exports::reason_code);
    reason.ok_or_else(|| refused(StatusCode::BAD_REQUEST, code))
}

/// `GET /privacy/responses/:invitationId`. What was taken away since the page was written is not told, whatever
/// the page still says, and nothing is told before it is noted who asked. The page is read before the events, so
/// a redaction that is stored between the two is seen.
pub async fn response(db: &Pool, invitation: &str, actor: &str) -> Result<Answer, Failed> {
    let at = now();
    let mut found = rows::all(db, RESPONSE, &[Bind::Text(invitation)]).await?;
    let scopes = match Invitation::load(db, invitation).await {
        Ok((_, _, invitation)) => invitation.scopes,
        Err(Unread::Unknown) => Vec::new(),
        Err(Unread::Unopened) => return Ok(missing()),
        Err(Unread::Failed(failed)) => return Err(failed),
    };
    let row = found.pop().map(|row| masked(row, &scopes));
    let outcome = if row.is_some() { "succeeded" } else { "failed" };
    let id = create_id("cfpa");
    let note = [
        Bind::Text(&id),
        Bind::Text(invitation),
        Bind::Text(actor),
        Bind::Text(outcome),
        Bind::Text(&at),
    ];
    rows::all(db, VIEWED, &note).await?;
    Ok(match row {
        Some(row) => unkept(Answer::ok(json!({ "response": row }))),
        None => refused(StatusCode::NOT_FOUND, "not_found"),
    })
}

/// `maskLaggingSensitiveResponse`
fn masked(mut row: Map<String, Value>, scopes: &[Value]) -> Map<String, Value> {
    let is_gone = |scope: &str| scopes.iter().any(|gone| gone == scope || gone == ALL);
    if is_gone(CONTENT) {
        row["comment"] = Value::Null;
    }
    if is_gone(IDENTIFIERS) {
        row["follow_up_consent"] = false.into();
        row["follow_up_consent_at"] = Value::Null;
        row["follow_up_consent_subject_account_id"] = Value::Null;
    }
    row
}

/// `GET /privacy/audit`
pub async fn audit(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let Some(limit) = query.get("limit").map_or(Some(100), limit) else {
        return Ok(wrong(
            "invalid_limit",
            "The limit must be a whole number from 1 to 500.",
        ));
    };
    let mut binds = Binds::default();
    let mut wanted = Vec::new();
    for (name, column) in [("invitationId", "invitation_id"), ("action", "action")] {
        if let Some(text) = query.get(name).filter(|text| !text.is_empty()) {
            wanted.push(format!("{column} = {}", binds.add(Bind::Text(text))));
        }
    }
    let wanted = match wanted.is_empty() {
        true => String::new(),
        false => format!("WHERE {} ", wanted.join(" AND ")),
    };
    let limit = binds.add(Bind::Whole(limit));
    let sql = format!("{AUDITED} {wanted}ORDER BY occurred_at DESC, audit_id DESC LIMIT {limit}");
    let items = rows::all(db, &sql, &binds.0).await?;
    Ok(unkept(Answer::ok(json!({ "items": items }))))
}

/// A whole number from 1, of up to nine digits after its zeros, which counts as 500 at most.
fn limit(text: &str) -> Option<i64> {
    let digits = text.trim_start_matches('0');
    let is_one =
        (1..=9).contains(&digits.len()) && digits.bytes().all(|byte| byte.is_ascii_digit());
    is_one
        .then(|| digits.parse().ok())?
        .map(|limit: i64| limit.min(MOST_AUDITED))
}

/// `POST /privacy/responses/:invitationId/redactions`
pub async fn redact(
    db: &Pool,
    invitation: &str,
    body: Body,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let asked = match fields(body)
        .await
        .and_then(|body| Redaction::read(&body, maker))
    {
        Ok(asked) => asked,
        Err(refusal) => return Ok(refusal),
    };
    let done = change(db, invitation, maker, |one| one.redact(&asked)).await;
    answered(done, |one| {
        Answer::ok(json!({ "invitationId": one.id, "redactedScopes": one.scopes }))
    })
}

/// `POST /privacy/responses/:invitationId/holds`
pub async fn hold(
    db: &Pool,
    invitation: &str,
    body: Body,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let asked = fields(body).await.and_then(|body| {
        let reason = reason(&body, "hold_reason_code_required")?;
        let id = match body.get("holdId") {
            None | Some(Value::Null) => "",
            Some(Value::String(id)) => js::trim(id),
            Some(_) => return Err(no_hold()),
        };
        match id {
            "" => Ok((create_id("cfhold"), reason)),
            id if is_id(id) => Ok((id.to_owned(), reason)),
            _ => Err(no_hold()),
        }
    });
    let (id, reason) = match asked {
        Ok(asked) => asked,
        Err(refusal) => return Ok(refusal),
    };
    let done = change(db, invitation, maker, |one| one.hold(&id, &reason, maker)).await;
    answered(done, |one| Answer::new(StatusCode::CREATED, one.held()))
}

fn no_hold() -> Answer {
    wrong(
        "invalid_hold_id",
        "That hold ID isn't valid. Leave it out to get a new one.",
    )
}

/// `POST /privacy/responses/:invitationId/holds/:holdId/release`
pub async fn release(
    db: &Pool,
    invitation: &str,
    hold: &str,
    body: Body,
    maker: &Maker,
) -> Result<Answer, Failed> {
    let asked = fields(body).await;
    let reason = match asked.and_then(|body| reason(&body, "hold_release_reason_code_required")) {
        Ok(reason) => reason,
        Err(refusal) => return Ok(refusal),
    };
    let done = change(db, invitation, maker, |one| {
        one.release(hold, &reason, maker)
    })
    .await;
    answered(done, |one| Answer::ok(one.held()))
}

fn answered(
    done: Result<Invitation, Stop>,
    tell: impl Fn(&Invitation) -> Answer,
) -> Result<Answer, Failed> {
    match done {
        Ok(invitation) => Ok(tell(&invitation)),
        Err(Stop::Refused(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

/// `executePrivacyByInvitationId`: what is decided from the invitation's own events is stored behind them, or
/// nothing is.
pub async fn change(
    db: &Pool,
    invitation: &str,
    maker: &Maker,
    decide: impl Fn(&Invitation) -> Result<Vec<NewEvent>, Stop>,
) -> Result<Invitation, Stop> {
    let (stream, version, mut invitation) = Invitation::load(db, invitation).await?;
    let events = decide(&invitation)?;
    if events.is_empty() {
        return Ok(invitation);
    }
    let appending = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &events,
    };
    let mut session = db.session().await?;
    let stored = append(&mut session, appending).await;
    let stored = stored.map_err(|error| match error {
        StoreError::Conflict => Stop::second(),
        error => error.into(),
    })?;
    maker.commits.record(NAME, &stored);
    for event in &events {
        invitation.take(event.kind, &event.payload)?;
    }
    Ok(invitation)
}

/// `CsatInvitationDecisionError` of `invitation-not-found`.
fn missing() -> Answer {
    told(
        StatusCode::NOT_FOUND,
        "not_found",
        "We can't find that response.",
    )
}

fn active() -> Stop {
    conflict(
        "privacy_hold_active",
        "This response has an active hold. Release it first.",
    )
}

fn conflict(code: &str, message: &str) -> Stop {
    Stop::Refused(told(StatusCode::CONFLICT, code, message))
}

/// Why there is no invitation.
enum Unread {
    /// No page knows it, or no event of it was ever stored.
    Unknown,
    /// Its events do not begin with it.
    Unopened,
    Failed(Failed),
}

impl<E: Into<Failed>> From<E> for Unread {
    fn from(error: E) -> Self {
        Self::Failed(error.into())
    }
}

impl From<Unread> for Stop {
    fn from(unread: Unread) -> Self {
        match unread {
            Unread::Unknown | Unread::Unopened => Self::Refused(missing()),
            Unread::Failed(failed) => Self::Failed(failed),
        }
    }
}

/// One redaction that was asked for, by staff or by the retention.
pub struct Redaction<'a> {
    pub scope: &'a str,
    pub reason: String,
    pub actor: &'a str,
    pub key: String,
    pub at: &'a str,
}

impl<'a> Redaction<'a> {
    fn read(body: &Map<String, Value>, maker: &'a Maker) -> Result<Self, Answer> {
        let refuse = |code| refused(StatusCode::BAD_REQUEST, code);
        let mut scopes = [CONTENT, IDENTIFIERS, ALL].into_iter();
        let scope = scopes.find(|scope| body.get("scope").is_some_and(|given| given == *scope));
        let scope = scope.ok_or_else(|| refuse("invalid_redaction_scope"))?;
        let needed = "redaction_reason_and_idempotency_required";
        let reason = reason(body, needed)?;
        let key = body.get("idempotencyKey").and_then(Value::as_str);
        let key = js::trim(key.unwrap_or_default());
        let odd = |message| Err(wrong("invalid_idempotency_key", message));
        if key.is_empty() {
            return Err(refuse(needed));
        }
        if js::length(key) > LONGEST_KEY {
            return odd("The idempotency key must be 200 characters or fewer.");
        }
        if key.contains(char::is_control) {
            return odd("The idempotency key contains characters that cannot be used.");
        }
        Ok(Self {
            scope,
            reason,
            actor: maker.actor(),
            key: key.to_owned(),
            at: &maker.at,
        })
    }
}

/// What the changes read of an invitation, and what they tell of it. Nothing a customer wrote is in it.
#[derive(Clone, Debug, PartialEq)]
pub struct Invitation {
    id: String,
    /// The last hold, with when it was released.
    hold: Option<Map<String, Value>>,
    /// The ids of the holds that were released, which are not used again.
    released: Vec<Value>,
    /// What was taken away, once for each time.
    scopes: Vec<Value>,
    keys: Vec<Value>,
}

impl Invitation {
    /// The stream that has it, the version of that stream, and what its events say.
    async fn load(db: &Pool, id: &str) -> Result<(String, i64, Self), Unread> {
        let mut session = db.session().await?;
        let rows = session.query(STREAM, &[(&id, Type::TEXT)]).await?;
        let row = rows.first().ok_or(Unread::Unknown)?;
        let stream: String = column(row, 0)?;
        let params = [(&stream as _, Type::TEXT), (&(MOST + 1) as _, Type::INT8)];
        // Only what the events come to is kept, and their room is given back.
        let read = session.query_into(HISTORY, &params, |rows| {
            let mut events = Vec::with_capacity(rows.len());
            for (row, expected) in rows.iter().zip(1_i64..) {
                let version: i64 = column(row, 0)?;
                let (kind, payload): (String, Value) = (column(row, 1)?, column(row, 2)?);
                if version != expected || version > MOST || !payload.is_object() {
                    return Err(Unread::Failed(unknown()));
                }
                events.push((kind, payload));
            }
            let told = events.iter().map(|(kind, payload)| (&**kind, payload));
            Ok((events.len() as i64, Self::of(told)?))
        });
        let (version, invitation) = read.await??;
        Ok((stream, version, invitation))
    }

    fn of<'a>(events: impl Iterator<Item = (&'a str, &'a Value)>) -> Result<Self, Unread> {
        let mut invitation: Option<Self> = None;
        for (kind, event) in events {
            match (&mut invitation, kind) {
                (_, "customer-feedback.invitation.eligible") => {
                    let id = event["invitationId"].as_str().ok_or_else(unknown)?;
                    invitation = Some(Self {
                        id: id.to_owned(),
                        hold: None,
                        released: Vec::new(),
                        scopes: Vec::new(),
                        keys: Vec::new(),
                    });
                }
                (Some(invitation), kind) => invitation.take(kind, event)?,
                (None, _) => return Err(Unread::Unopened),
            }
        }
        invitation.ok_or(Unread::Unknown)
    }

    /// `evolveCsatInvitation`, for what is read here.
    fn take(&mut self, kind: &str, event: &Value) -> Result<(), Failed> {
        match kind {
            HELD => {
                let mut hold = Map::new();
                for name in ["holdId", "reason", "actorId", "placedAt"] {
                    let value = event.get(name).ok_or_else(unknown)?;
                    hold.insert(name.into(), value.clone());
                }
                hold.insert("releasedAt".into(), Value::Null);
                self.hold = Some(hold);
            }
            RELEASED => {
                let told = |name: &str| event.get(name).ok_or_else(unknown);
                let (id, at) = (told("holdId")?, told("releasedAt")?);
                self.released.push(id.clone());
                if let Some(hold) = &mut self.hold {
                    hold.insert("releasedAt".into(), at.clone());
                }
            }
            REDACTED => {
                let told = |name: &str| event.get(name).cloned().ok_or_else(unknown);
                self.scopes.push(told("scope")?);
                self.keys.push(told("idempotencyKey")?);
            }
            "customer-feedback.invitation.issued"
            | "customer-feedback.invitation.presented"
            | "customer-feedback.invitation.dismissed"
            | "customer-feedback.invitation.expired"
            | "customer-feedback.invitation.suppressed"
            | "customer-feedback.invitation.revoked"
            | "customer-feedback.survey.submitted" => {}
            _ => return Err(unknown()),
        }
        Ok(())
    }

    fn event(&self, kind: &'static str, own: Value) -> Vec<NewEvent> {
        let mut payload = json!({ "eventSchemaVersion": 1, "invitationId": self.id });
        if let (Some(payload), Value::Object(own)) = (payload.as_object_mut(), own) {
            payload.extend(own);
        }
        vec![NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        }]
    }

    fn is_held(&self) -> bool {
        self.hold.as_ref().is_some_and(is_active)
    }

    /// The last hold, where it has this id.
    fn known(&self, id: &str) -> Option<&Map<String, Value>> {
        self.hold.as_ref().filter(|hold| hold["holdId"] == id)
    }

    /// `PlaceCsatResponsePrivacyHold`
    fn hold(&self, id: &str, reason: &str, maker: &Maker) -> Result<Vec<NewEvent>, Stop> {
        if self.is_held() {
            let is_same = self.known(id).is_some();
            return is_same.then(Vec::new).ok_or_else(active);
        }
        if self.released.iter().any(|released| released == id) {
            return Err(conflict(
                "privacy_hold_released",
                "That hold was already released. Use a new hold ID to hold this response again.",
            ));
        }
        let own = json!({
            "holdId": id, "reason": reason, "actorId": maker.actor(), "placedAt": maker.at,
        });
        Ok(self.event(HELD, own))
    }

    /// `ReleaseCsatResponsePrivacyHold`
    fn release(&self, id: &str, reason: &str, maker: &Maker) -> Result<Vec<NewEvent>, Stop> {
        let hold = self.known(id).ok_or_else(|| {
            conflict(
                "privacy_hold_mismatch",
                "That isn't the hold on this response. Check it and try again.",
            )
        })?;
        if !is_active(hold) {
            return Ok(Vec::new());
        }
        let own = json!({
            "holdId": id, "reason": reason, "actorId": maker.actor(), "releasedAt": maker.at,
        });
        Ok(self.event(RELEASED, own))
    }

    /// `RedactCsatResponse`
    pub fn redact(&self, asked: &Redaction<'_>) -> Result<Vec<NewEvent>, Stop> {
        if self.is_gone(asked.scope) {
            return Ok(Vec::new());
        }
        if self.keys.iter().any(|key| *key == *asked.key) {
            return Err(conflict(
                "idempotency_key_reused",
                "That key was used to redact another part of this response. Use a new key.",
            ));
        }
        if self.is_held() {
            return Err(active());
        }
        let own = json!({
            "scope": asked.scope,
            "reason": asked.reason,
            "actorId": asked.actor,
            "idempotencyKey": asked.key,
            "redactedAt": asked.at,
            "policyVersion": VERSION,
        });
        Ok(self.event(REDACTED, own))
    }

    /// `scopeAlreadyRedacted`
    fn is_gone(&self, scope: &str) -> bool {
        let has = |scope: &str| self.scopes.iter().any(|gone| gone == scope);
        has(ALL)
            || match scope {
                ALL => has(CONTENT) && has(IDENTIFIERS),
                scope => has(scope),
            }
    }

    fn held(&self) -> Value {
        json!({ "invitationId": self.id, "hold": self.hold })
    }
}

fn is_active(hold: &Map<String, Value>) -> bool {
    hold["releasedAt"].is_null()
}

/// Of a stored event nothing here writes. No value is in it.
fn unknown() -> Failed {
    Failed("a stored event is not one of an invitation".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Commits;
    use chase_sets_event_store::Context;

    const AT: &str = "2026-12-30T10:00:00.000Z";

    fn maker() -> Maker {
        Maker {
            context: Context {
                tenant_id: "tnt_1".into(),
                performed_by_user_id: " usr_1 ".into(),
                for_account_id: "acc_1".into(),
                trace: None,
            },
            commits: Commits::default(),
            at: AT.into(),
        }
    }

    fn opened() -> Invitation {
        let event = json!({ "invitationId": "csatinv_1" });
        let events = [("customer-feedback.invitation.eligible", &event)];
        Invitation::of(events.into_iter()).unwrap_or_else(|_| panic!("it is one"))
    }

    fn redaction<'a>(scope: &'a str, key: &str) -> Redaction<'a> {
        Redaction {
            scope,
            reason: "asked-for".into(),
            actor: "usr_1",
            key: key.into(),
            at: AT,
        }
    }

    /// The invitation with what was decided.
    fn with(mut one: Invitation, decided: Result<Vec<NewEvent>, Stop>) -> Invitation {
        let events = decided.unwrap();
        assert_eq!(events.len(), 1);
        for event in events {
            assert_eq!(event.payload["eventSchemaVersion"], 1);
            assert_eq!(event.payload["invitationId"], "csatinv_1");
            assert_eq!(event.payload["actorId"], "usr_1");
            one.take(event.kind, &event.payload).unwrap();
        }
        one
    }

    fn code<T: std::fmt::Debug>(told: Result<T, Stop>) -> String {
        match told {
            Err(Stop::Refused(answer)) => {
                assert_eq!(answer.status, StatusCode::CONFLICT);
                answer.body["error"]["code"].as_str().unwrap().to_owned()
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_hold_keeps_what_was_written_until_it_is_released() {
        let maker = maker();
        let held = with(opened(), opened().hold("h1", "legal-case", &maker));
        let hold = json!({
            "holdId": "h1", "reason": "legal-case", "actorId": "usr_1", "placedAt": AT,
            "releasedAt": null,
        });
        assert_eq!(
            held.held(),
            json!({ "invitationId": "csatinv_1", "hold": hold })
        );
        assert_eq!(held.hold("h1", "other", &maker).unwrap().len(), 0);
        assert_eq!(
            code(held.hold("h2", "other", &maker)),
            "privacy_hold_active"
        );
        assert_eq!(
            code(held.redact(&redaction(ALL, "k"))),
            "privacy_hold_active"
        );
        assert_eq!(
            code(held.release("h2", "done", &maker)),
            "privacy_hold_mismatch"
        );
        assert_eq!(
            code(opened().release("h1", "done", &maker)),
            "privacy_hold_mismatch"
        );

        let free = with(held.clone(), held.release("h1", "done", &maker));
        assert_eq!(free.held()["hold"]["releasedAt"], AT);
        assert_eq!(free.held()["hold"]["reason"], "legal-case");
        assert_eq!(free.release("h1", "done", &maker).unwrap().len(), 0);
        let again = with(free.clone(), free.hold("h2", "again", &maker));
        assert_eq!(again.hold("h2", "more", &maker).unwrap().len(), 0);
        assert_eq!(
            code(again.hold("h1", "more", &maker)),
            "privacy_hold_active"
        );
        let both = with(again.clone(), again.release("h2", "done", &maker));
        for (one, id) in [(&free, "h1"), (&both, "h1"), (&both, "h2")] {
            let refused = code(one.hold(id, "again", &maker));
            assert_eq!(refused, "privacy_hold_released");
        }
        assert_eq!(free.redact(&redaction(ALL, "k")).unwrap().len(), 1);
    }

    #[test]
    fn what_is_gone_is_taken_away_once() {
        let first = opened().redact(&redaction(CONTENT, "k1")).unwrap();
        let wanted = json!({
            "eventSchemaVersion": 1,
            "invitationId": "csatinv_1",
            "scope": CONTENT,
            "reason": "asked-for",
            "actorId": "usr_1",
            "idempotencyKey": "k1",
            "redactedAt": AT,
            "policyVersion": VERSION,
        });
        assert_eq!(first[0].payload, wanted);
        let half = with(opened(), opened().redact(&redaction(CONTENT, "k1")));
        for key in ["k1", "k2"] {
            let more = half.redact(&redaction(CONTENT, key)).unwrap();
            assert_eq!(more.len(), 0, "{key}");
        }
        for scope in [ALL, IDENTIFIERS] {
            let refused = code(half.redact(&redaction(scope, "k1")));
            assert_eq!(refused, "idempotency_key_reused", "{scope}");
        }
        let both = with(half.clone(), half.redact(&redaction(IDENTIFIERS, "k2")));
        assert_eq!(both.scopes, [CONTENT, IDENTIFIERS]);
        assert_eq!(both.redact(&redaction(ALL, "k3")).unwrap().len(), 0);
        let all = with(half.clone(), half.redact(&redaction(ALL, "k2")));
        assert_eq!(all.scopes, [CONTENT, ALL]);
        for key in ["k1", "k3"] {
            let more = all.redact(&redaction(IDENTIFIERS, key)).unwrap();
            assert_eq!(more.len(), 0, "{key}");
        }
    }

    #[test]
    fn what_was_taken_away_is_not_told() {
        let row = || {
            let row = json!({
                "invitation_id": "csatinv_1",
                "comment": "written",
                "follow_up_consent": true,
                "follow_up_consent_version": "v1",
                "follow_up_consent_at": AT,
                "follow_up_consent_subject_account_id": "acc_1",
            });
            row.as_object().unwrap().clone()
        };
        let told = |scopes: &[&str]| {
            let scopes: Vec<Value> = scopes.iter().map(|scope| json!(scope)).collect();
            let row = masked(row(), &scopes);
            assert_eq!(row["follow_up_consent_version"], "v1");
            let is_told = |name: &str| !matches!(row[name], Value::Null | Value::Bool(false));
            (
                is_told("comment"),
                [
                    "follow_up_consent",
                    "follow_up_consent_at",
                    "follow_up_consent_subject_account_id",
                ]
                .map(is_told),
            )
        };
        assert_eq!(told(&[]), (true, [true; 3]));
        assert_eq!(told(&[CONTENT]), (false, [true; 3]));
        assert_eq!(told(&[IDENTIFIERS]), (true, [false; 3]));
        assert_eq!(told(&[IDENTIFIERS, CONTENT]), (false, [false; 3]));
        assert_eq!(told(&[ALL]), (false, [false; 3]));
    }

    #[test]
    fn a_history_begins_with_the_invitation_and_holds_only_what_is_written() {
        let (open, none) = (json!({ "invitationId": "csatinv_1" }), json!({}));
        let first = "customer-feedback.invitation.eligible";
        let read = Invitation::of(std::iter::empty());
        assert!(matches!(read, Err(Unread::Unknown)));
        for history in [
            vec![("customer-feedback.invitation.issued", &none)],
            vec![("customer-feedback.case.opened", &none)],
        ] {
            let read = Invitation::of(history.into_iter());
            assert!(matches!(read, Err(Unread::Unopened)));
        }
        for history in [
            vec![(first, &none)],
            vec![
                (first, &open),
                ("customer-feedback.invitation.parked", &none),
            ],
            vec![(first, &open), (HELD, &none)],
            vec![(first, &open), (RELEASED, &none)],
            vec![(first, &open), (REDACTED, &none)],
        ] {
            let read = Invitation::of(history.into_iter());
            assert!(matches!(read, Err(Unread::Failed(_))));
        }
    }

    #[test]
    fn a_limit_is_held_to_500() {
        for (text, told) in [
            ("1", Some(1)),
            ("007", Some(7)),
            ("500", Some(500)),
            ("999999999", Some(500)),
            ("0", None),
            ("", None),
            ("1234567890", None),
            ("+5", None),
            ("5 ", None),
        ] {
            assert_eq!(limit(text), told, "{text}");
        }
    }
}

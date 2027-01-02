//! Keeps what a carrier reports, and does to a shipment or a return what it says:
//! `processPostageProviderWebhook` and `settleReservedCarrierEvent` in `runtime.ts`.
//!
//! A report is stored before anything is done with it, so the worker tries again what stops halfway here.
//! What it does and that it is done are one transaction.

use crate::{
    NAME,
    webhook::{PROVIDER, Report},
};
use chase_sets_api_mounts::Commits;
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Row, Session, StoreError, Stored,
    Type, append, column, now, read_recorded, read_stream,
};
use chase_sets_fulfillment_carrier_event_retry_runner::{
    REFUNDED, TRACKING, Told,
    event::{
        CLAIM, Ending, KEEP, Matched, QUARANTINE, RECEIVE, RECEIVED, RECORD, RETURN, SETTLE,
        SUBJECT, Subject,
    },
    sealed,
};
use chase_sets_fulfillment_order_source_runner::shipment::stream;
use chase_sets_fulfillment_postage_operation_runner::shipment::{
    Event, Shipment, carrier::Unrecorded,
};
use chase_sets_fulfillment_return_label_runner::{
    Return,
    scan::{Milestone, Scan},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::time::Duration;

/// How often it is tried to do what a report says when another writer or the database came between, and
/// the wait before each further try.
const TRIES: usize = 3;
const PAUSE: Duration = Duration::from_millis(100);
/// More events than any shipment or return has.
const MOST: usize = 10_000;

const SHIPMENT: &str = "shipment";
const RETURN_SHIPMENT: &str = "return-shipment";

/// `reservePostageProviderEvent`. It finds no row when another request stored the same report while it ran.
const RESERVE: &str = "\
WITH inserted AS (
  INSERT INTO fulfillment_postage_provider_events (
    provider_event_id, provider_name, provider_mode, event_kind, provider_object_reference,
    subject_kind, subject_id, tracking_identifier, status, status_detail, occurred_at, received_at,
    processing_result, payload_json, payload_hash, handoff_state, receipt_version, event_json
  ) VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, $7, $8, $9::text::timestamptz, $10::text::timestamptz,
    'reserved', $11::text::jsonb, $12, 'reserved', 1, $13::text::jsonb)
  ON CONFLICT (provider_event_id) DO NOTHING
  RETURNING payload_hash, handoff_state, processing_result
)
SELECT payload_hash, handoff_state, processing_result FROM inserted
UNION ALL
SELECT payload_hash, handoff_state, processing_result
FROM fulfillment_postage_provider_events
WHERE provider_event_id = $1 AND NOT EXISTS (SELECT 1 FROM inserted)";
/// The report's row, as long as this request has it.
const HELD: &str = "\
SELECT receipt_version FROM fulfillment_postage_provider_events
WHERE provider_event_id = $1 AND payload_hash = $2 AND claim_token = $3
FOR UPDATE";

/// Why a report is not done, for the log. The carrier sends it again, and the worker tries it too.
#[derive(Debug)]
pub struct Trouble(pub String);

impl From<DbError> for Trouble {
    fn from(error: DbError) -> Self {
        Self(error.to_string())
    }
}

/// Why a try stored nothing, as far as it knows.
enum Halted {
    /// Another try may do it: a stream or a void moved, or the database refused or was lost.
    Again(String),
    /// No other try does.
    Never(&'static str),
    /// Another has the report now.
    Taken,
}

impl From<DbError> for Halted {
    fn from(error: DbError) -> Self {
        match error {
            DbError::Column => Self::Never("a stored row holds something else"),
            error => Self::Again(error.to_string()),
        }
    }
}

impl From<StoreError> for Halted {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Db(error) => error.into(),
            StoreError::Conflict => Self::Again(error.to_string()),
            StoreError::PayloadTooLarge => Self::Never("an event of it is too large"),
            StoreError::Unstorable => Self::Never("an event of it cannot be stored"),
            _ => Self::Never("the stored history is not valid"),
        }
    }
}

/// What a try did.
struct Done {
    answer: Value,
    stored: Vec<Stored>,
}

/// Stores a report, does what it says, and returns what its sender is told.
pub async fn take_in(db: &Pool, commits: &Commits, report: &Report) -> Result<Value, Trouble> {
    let hash = report.hash();
    let mut session = db.session().await?;
    let row = match reserve(&mut session, report, &hash).await? {
        Some(row) => row,
        // The other request has committed by now.
        None => reserve(&mut session, report, &hash)
            .await?
            .ok_or_else(|| Trouble("a report that could not be stored".into()))?,
    };
    if column::<Option<&str>>(&row, 0)? != Some(&*hash) {
        return Ok(repeated(report, "quarantined-hash-mismatch"));
    }
    if ["completed", "quarantined"].contains(&column::<&str>(&row, 1)?) {
        return Ok(repeated(report, column(&row, 2)?));
    }
    let at = now();
    let of: [Param<'_>; 3] = [
        (&report.id, Type::TEXT),
        (&hash, Type::TEXT),
        (&at, Type::TEXT),
    ];
    let claimed = session.query(CLAIM, &of).await?;
    drop(session);
    let Some(claimed) = claimed.first() else {
        return Ok(repeated(report, "pending"));
    };
    let told = Told::read(&report.told).ok_or_else(|| Trouble("an unreadable report".into()))?;
    let claim = Claim {
        report,
        hash: &hash,
        token: column(claimed, 0)?,
        version: column(claimed, 2)?,
        at: &at,
        told,
    };
    let mut unsure = None;
    let mut why = String::new();
    for tries in 0..TRIES {
        if tries > 0 {
            tokio::time::sleep(PAUSE).await;
        }
        match claim.settle(db, &mut unsure).await {
            Ok(done) => {
                commits.record(NAME, &done.stored);
                return Ok(done.answer);
            }
            Err(Halted::Taken) => return Ok(repeated(report, "pending")),
            Err(Halted::Never(why)) => return Err(Trouble(why.into())),
            Err(Halted::Again(error)) => why = error,
        }
    }
    Err(Trouble(why))
}

async fn reserve(
    session: &mut Session,
    report: &Report,
    hash: &str,
) -> Result<Option<Row>, DbError> {
    let (payload, told) = (js::stringify(&report.payload), js::stringify(&report.told));
    let of: [Param<'_>; 13] = [
        (&report.id, Type::TEXT),
        (&PROVIDER, Type::TEXT),
        (&report.mode, Type::TEXT),
        (&report.kind, Type::TEXT),
        (&report.reference, Type::TEXT),
        (&report.tracking, Type::TEXT),
        (&report.status, Type::TEXT),
        (&report.detail, Type::TEXT),
        (&report.at, Type::TEXT),
        (&report.received, Type::TEXT),
        (&payload, Type::TEXT),
        (&hash, Type::TEXT),
        (&told, Type::TEXT),
    ];
    let rows = session.query(RESERVE, &of).await?;
    Ok(rows.into_iter().next())
}

/// The answer to a report that this request does nothing with.
fn repeated(report: &Report, result: &str) -> Value {
    json!({
        "status": "duplicate",
        "providerEventId": report.id,
        "eventKind": report.kind,
        "shipmentId": null,
        "processingResult": result,
    })
}

/// A report this request has.
struct Claim<'a> {
    report: &'a Report,
    hash: &'a str,
    token: &'a str,
    /// The version its row has while nobody has settled it.
    version: i32,
    at: &'a str,
    told: Told<'a>,
}

impl Claim<'_> {
    /// One try. What it did is in `unsure` until the answer to its commit has come.
    async fn settle(&self, db: &Pool, unsure: &mut Option<Done>) -> Result<Done, Halted> {
        let mut session = db.session().await?;
        session.begin().await?;
        let of: [Param<'_>; 3] = [
            (&self.report.id, Type::TEXT),
            (&self.hash, Type::TEXT),
            (&self.token, Type::TEXT),
        ];
        let held = session.query(HELD, &of).await?;
        let held = held.first().ok_or(Halted::Taken)?;
        if column::<i32>(held, 0)? != self.version {
            // An earlier try was stored after all.
            return unsure.take().ok_or(Halted::Taken);
        }
        *unsure = Some(self.apply(&mut session).await?);
        session.commit().await?;
        unsure.take().ok_or(Halted::Taken)
    }

    /// Everything the report does, and that it is done.
    async fn apply(&self, session: &mut Session) -> Result<Done, Halted> {
        let (tracking, parcel) = self.told.names();
        let found = if tracking.is_none() && parcel.is_none() {
            Vec::new()
        } else {
            let is_refund = self.told.kind == REFUNDED;
            let of: [Param<'_>; 5] = [
                (&tracking, Type::TEXT),
                (&parcel, Type::TEXT),
                (&is_refund, Type::BOOL),
                (&self.told.provider, Type::TEXT),
                (&self.told.mode, Type::TEXT),
            ];
            session.query(SUBJECT, &of).await?
        };
        let found = found.iter().map(subject);
        let found: Vec<Subject> = found.collect::<Result<_, _>>()?;
        let mut stored = Vec::new();
        let back;
        let ending = match found.as_slice() {
            [] if self.told.kind == TRACKING => {
                back = self.returned(session, &mut stored).await?;
                match &back {
                    Back::Nowhere => Ending::unmatched(),
                    Back::Came { id, result } => {
                        let named = id.as_deref().map(|id| (RETURN_SHIPMENT, id));
                        Ending::completed(format!("return:{result}"), named)
                    }
                }
            }
            [] => Ending::unmatched(),
            [subject] if subject.kind == SHIPMENT => {
                self.ship(session, subject, &mut stored).await?
            }
            [subject] => Ending::completed("recorded", Some((&subject.kind, &subject.id))),
            _ => Ending::quarantined("multiple-authority-matches"),
        };
        self.record(session, &ending).await?;
        let answer = answer(self.report, &ending, found.first());
        Ok(Done { answer, stored })
    }

    async fn record(&self, session: &mut Session, ending: &Ending<'_>) -> Result<(), Halted> {
        let (kind, id) = ending.subject.unzip();
        let of: [Param<'_>; 7] = [
            (&self.report.id, Type::TEXT),
            (&self.hash, Type::TEXT),
            (&self.token, Type::TEXT),
            (&ending.state, Type::TEXT),
            (&ending.result, Type::TEXT),
            (&kind, Type::TEXT),
            (&id, Type::TEXT),
        ];
        match session.execute(RECORD, &of).await? {
            1 => Ok(()),
            _ => Err(Halted::Taken),
        }
    }

    /// What the report does to its shipment, whose own history says what it holds.
    async fn ship<'s>(
        &self,
        session: &mut Session,
        subject: &'s Subject,
        stored: &mut Vec<Stored>,
    ) -> Result<Ending<'s>, Halted> {
        let stream = stream(&subject.id);
        let history = read_recorded(session, &stream, MOST).await?;
        let is_theirs = |tenant: &str| tenant == subject.tenant;
        let recorded = if history.is_empty() || !history.iter().all(|one| is_theirs(&one.tenant_id))
        {
            Err(Unrecorded::Poisoned)
        } else {
            let of = history
                .iter()
                .map(|one| (one.event.kind.as_str(), &one.event.payload));
            subject.recorded(&self.told, Shipment::of(of))
        };
        let recorded = match recorded {
            Ok(Some(recorded)) => recorded,
            // The label is not on the shipment yet, or it left it.
            Ok(None) => return Ok(Ending::unmatched()),
            Err(Unrecorded::Conflict) => return Ok(Ending::quarantined(CONFLICT)),
            Err(Unrecorded::Poisoned) => {
                let binding: [Param<'_>; 2] =
                    [(&subject.id, Type::TEXT), (&subject.tenant, Type::TEXT)];
                session.execute(QUARANTINE, &binding).await?;
                return Ok(Ending::quarantined("authority-mismatch"));
            }
            Err(Unrecorded::Refused) => {
                return Err(Halted::Never("the shipment does not take it"));
            }
            Err(Unrecorded::Held) => {
                return Err(Halted::Never("the shipment is held by its order group"));
            }
        };
        let context = context(&subject.tenant, "usr_fulfillment_system", &subject.seller);
        let loaded = history.len() as i64;
        *stored = add(session, &context, &stream, loaded, recorded.events).await?;
        // After the append, as the jobs that work on voids do it, so two of them on one shipment do not
        // wait for each other.
        if let (Some(refund), Some(void)) = (recorded.settles, &subject.void) {
            self.end_void(session, subject, void, refund).await?;
        }
        let named = (subject.kind.as_str(), subject.id.as_str());
        Ok(Ending::completed(recorded.result, Some(named)))
    }

    async fn end_void(
        &self,
        session: &mut Session,
        subject: &Subject,
        void: &Matched,
        refund: &str,
    ) -> Result<(), Halted> {
        let reference = self.told.news().reference;
        let of: [Param<'_>; 9] = [
            (&void.id, Type::TEXT),
            (&subject.tenant, Type::TEXT),
            (&subject.id, Type::TEXT),
            (&void.status, Type::TEXT),
            (&void.generation, Type::INT4),
            (&void.updated_at, Type::TEXT),
            (&refund, Type::TEXT),
            (&reference, Type::TEXT),
            (&self.report.at, Type::TEXT),
        ];
        match session.execute(SETTLE, &of).await? {
            1 => Ok(()),
            // It moved since it was read, so all of it is read again.
            _ => Err(Halted::Again("the void moved".into())),
        }
    }

    /// `processReturnShipmentTrackingEvent`
    async fn returned(
        &self,
        session: &mut Session,
        stored: &mut Vec<Stored>,
    ) -> Result<Back, Halted> {
        let sealed = sealed(&self.report.told).ok_or(Halted::Never("no return takes it"))?;
        let id = &self.report.id;
        let receive: [Param<'_>; 2] = [(id, Type::TEXT), (&sealed, Type::TEXT)];
        session.execute(RECEIVE, &receive).await?;
        let of: [Param<'_>; 3] = [
            (id, Type::TEXT),
            (&sealed, Type::TEXT),
            (&self.at, Type::TEXT),
        ];
        let receipt = session.query(RECEIVED, &of).await?;
        let receipt = receipt.first().ok_or(DbError::Column)?;
        let is = |at| column::<bool>(receipt, at);
        let without = |result| Back::Came { id: None, result };
        if !is(0)? {
            return Ok(without("payload-hash-mismatch"));
        }
        if is(1)? {
            return Ok(without("duplicate"));
        }
        // Whoever has it may still end it. The worker's next try sees.
        if is(2)? {
            return Ok(Back::Nowhere);
        }
        let news = self.told.news();
        let milestone = Milestone::of(news.status, news.detail);
        let (tracking, parcel) = self.told.names();
        let names: [Param<'_>; 2] = [(&tracking, Type::TEXT), (&parcel, Type::TEXT)];
        let found = session.query(RETURN, &names).await?;
        let Some(found) = found.first() else {
            self.keep(session, None, milestone, "unmatched").await?;
            return Ok(Back::Nowhere);
        };
        let id: String = column(found, 0)?;
        let (remedy, policy): (&str, &str) = (column(found, 1)?, column(found, 2)?);
        let stream = format!("fulfillment.return-shipment-{id}");
        // Of a scan that says nothing, the return is not asked.
        let (told, loaded) = if milestone == Milestone::Ignored {
            (None, 0)
        } else {
            let history = read_stream(session, &stream, MOST).await?;
            let scan = Scan {
                event: self.told.id,
                remedy,
                policy,
                detail: self.told.detail(),
                at: news.at,
            };
            let of = history.iter().map(|one| (one.kind.as_str(), &one.payload));
            let told = Return::of(of).and_then(|state| state.scan(milestone, &scan));
            let told = told.map_err(|_| Halted::Never("the return does not take it"))?;
            (told, history.len() as i64)
        };
        self.keep(session, Some(&id), milestone, milestone.name())
            .await?;
        let context = context("tnt_identity", "usr_identity_system", "acc_identity_system");
        *stored = add(session, &context, &stream, loaded, Vec::from_iter(told)).await?;
        Ok(Back::Came {
            id: Some(id),
            result: milestone.name(),
        })
    }

    async fn keep(
        &self,
        session: &mut Session,
        id: Option<&str>,
        milestone: Milestone,
        result: &str,
    ) -> Result<(), DbError> {
        let of: [Param<'_>; 4] = [
            (&self.report.id, Type::TEXT),
            (&id, Type::TEXT),
            (&milestone.name(), Type::TEXT),
            (&result, Type::TEXT),
        ];
        session.execute(KEEP, &of).await.map(|_| ())
    }
}

/// `ShipmentLabelRefundTerminalConflictError`, as the report's row and its sender are told.
const CONFLICT: &str = "terminal-refund-status-conflict";

/// What the sender of a report is told that was settled now.
fn answer(report: &Report, ending: &Ending<'_>, found: Option<&Subject>) -> Value {
    let mut answer = json!({
        "status": "recorded",
        "providerEventId": report.id,
        "eventKind": report.kind,
        "shipmentId": null,
    });
    if ending.state == "quarantined" {
        let is_conflict = ending.result == CONFLICT;
        if is_conflict {
            answer["shipmentId"] = json!(found.map(|subject| &subject.id));
        }
        answer["processingResult"] = json!(if is_conflict { CONFLICT } else { "quarantined" });
        return answer;
    }
    let (kind, id) = ending.subject.unzip();
    if kind.is_some_and(|kind| [SHIPMENT, RETURN_SHIPMENT].contains(&kind)) {
        answer["shipmentId"] = json!(id);
    }
    answer["subjectKind"] = json!(kind);
    answer["subjectId"] = json!(id);
    answer["processingResult"] = json!(ending.result);
    answer
}

/// What a return's own receipt says of a report.
enum Back {
    Nowhere,
    Came {
        id: Option<String>,
        result: &'static str,
    },
}

fn subject(row: &Row) -> Result<Subject, DbError> {
    let void: Option<String> = column(row, 5)?;
    let void = void.map(|kind| {
        Ok::<_, DbError>(Matched {
            kind,
            refund: column(row, 6)?,
            id: column(row, 7)?,
            status: column(row, 8)?,
            generation: column(row, 9)?,
            updated_at: column(row, 10)?,
        })
    });
    Ok(Subject {
        kind: column(row, 0)?,
        id: column(row, 1)?,
        tenant: column(row, 2)?,
        seller: column(row, 3)?,
        label: column(row, 4)?,
        void: void.transpose()?,
    })
}

/// Nobody's request stands behind it, so it has no trace.
fn context(tenant: &str, user: &str, account: &str) -> Context {
    Context {
        tenant_id: tenant.into(),
        performed_by_user_id: user.into(),
        for_account_id: account.into(),
        trace: None,
    }
}

async fn add(
    session: &mut Session,
    context: &Context,
    stream: &str,
    loaded: i64,
    events: Vec<Event>,
) -> Result<Vec<Stored>, StoreError> {
    if events.is_empty() {
        return Ok(Vec::new());
    }
    let events: Vec<NewEvent> = events
        .into_iter()
        .map(|(kind, payload)| NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        })
        .collect();
    let to = Append {
        stream,
        expected: Expected::Version(loaded),
        context,
        events: &events,
    };
    append(session, to).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report() -> Report {
        let payload = json!({
            "id": "evt_1", "description": "refund.successful",
            "result": { "id": "rfnd_1", "status": "refunded" },
        });
        Report::read(payload, "2026-01-02T03:04:05.678Z".into()).unwrap()
    }

    fn text(value: Value) -> String {
        value.to_string()
    }

    #[test]
    fn a_sender_is_told_what_became_of_its_report() {
        let report = report();
        let found = Subject {
            kind: SHIPMENT.into(),
            id: "shp_1".into(),
            tenant: "tnt_1".into(),
            seller: "acc_1".into(),
            label: None,
            void: None,
        };
        let head = r#""providerEventId":"evt_1","eventKind":"refund-status""#;
        for (ending, rest) in [
            (
                Ending::completed("refunded", Some((SHIPMENT, "shp_1"))),
                r#""shipmentId":"shp_1","subjectKind":"shipment","subjectId":"shp_1","processingResult":"refunded""#,
            ),
            (
                Ending::completed("return:delivered", Some((RETURN_SHIPMENT, "rsh_1"))),
                r#""shipmentId":"rsh_1","subjectKind":"return-shipment","subjectId":"rsh_1","processingResult":"return:delivered""#,
            ),
            (
                Ending::completed("recorded", Some(("channel-fulfillment-record", "cfr_1"))),
                r#""shipmentId":null,"subjectKind":"channel-fulfillment-record","subjectId":"cfr_1","processingResult":"recorded""#,
            ),
            (
                Ending::unmatched(),
                r#""shipmentId":null,"subjectKind":null,"subjectId":null,"processingResult":"unmatched""#,
            ),
            (
                Ending::quarantined("authority-mismatch"),
                r#""shipmentId":null,"processingResult":"quarantined""#,
            ),
            (
                Ending::quarantined(CONFLICT),
                r#""shipmentId":"shp_1","processingResult":"terminal-refund-status-conflict""#,
            ),
        ] {
            let told = text(answer(&report, &ending, Some(&found)));
            assert_eq!(told, format!(r#"{{"status":"recorded",{head},{rest}}}"#));
        }
        let told = text(repeated(&report, "pending"));
        let rest = r#""shipmentId":null,"processingResult":"pending""#;
        assert_eq!(told, format!(r#"{{"status":"duplicate",{head},{rest}}}"#));
    }
}

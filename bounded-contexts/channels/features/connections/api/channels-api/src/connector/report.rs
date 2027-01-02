//! What an extension did with the work a claim gave it: `POST /connections/{id}/report` of `transport-routes.ts`. It
//! says so once for all of one reservation, and the same words may be sent again. By the same route it says what it is
//! about to upload, and asks before it puts that on sale. An order pull goes on to the TypeScript API.

use super::{
    ACCEPTED, Connector, Identity, Refusal, claims, finish, grants,
    ingest::{closed, is_opaque},
    policy::bearer,
    runs::{self, Begin, By, Move},
    skus::{is_digest, whole},
    unavailable,
};
use crate::{NAME as CHANNELS, configuration::Which};
use chase_sets_api_mounts::{Answer, Call, Failed, LARGEST_BODY};
use chase_sets_channels_observation_retry_runner::observation::rfc3339;
use chase_sets_channels_outbound_operations_runner::postgres::{
    reports::report, writers::LinkOutcomes,
};
use chase_sets_channels_outbound_operations_runner::{
    bound::Fence,
    live_export::KIND as EXPORT,
    report::{End, Export, Listing, Refused, Report, RunEnd, Taken, WriteBack},
};
use chase_sets_channels_sync_run_runner::{live_verdict, staged_verdict};
use chase_sets_event_store::{Client, DbError, StoreError, now, room::changes_only_databases};
use chase_sets_projection_runner::js;
use chase_sets_projection_runner::postgres::Handler;
use http::{HeaderName, HeaderValue, StatusCode};
use serde_json::{Map, Value, json};

/// The note of it.
const REPORT: &str = "report";
/// `orderPullOperationKind`, `trackingWriteBackOperationKind` and `shipWithoutTrackingOperationKind`
const PULL: &str = "tcgplayer-order-pull";
const TRACKED: &str = "tcgplayer-tracking-writeback";
const UNTRACKED: &str = "tcgplayer-ship-without-tracking";
/// What the end of a run has that only one of a file a person imported fills.
const BY_HAND: [&str; 5] = [
    "verificationSnapshotId",
    "verificationSnapshotGeneration",
    "uploadAttemptedAt",
    "uploadFileName",
    "importSummary",
];
/// `fromStates` and `toStates` of `assertConnectorRunSettlement`
const FROM: [&str; 4] = [
    "composed",
    "claimed",
    "awaiting-verification",
    "awaiting-live-verification",
];
const TO: [&str; 7] = [
    "applied",
    "validation-rejected",
    "application-unknown",
    "superseded",
    "stale-basis",
    "abandoned",
    "staged-applied",
];
const LONGEST: usize = 512;
/// A time with more digits than this is JavaScript's to judge.
const LONGEST_TIME: usize = 64;
/// `manualSyncIngestContract.configuredBounds.rows`
const MOST_ROWS: i64 = 1_000_000;

/// `channelPublicationRejectionCodes`
const REJECTED: [&str; 6] = [
    "validation",
    "authorization",
    "rate-limited",
    "provider-unavailable",
    "conflict",
    "not-found",
];
/// Why nothing was sent: of whoever claimed it, and of the Staged inventory (`stagedHoldReasons`).
const ABANDONED: [&str; 18] = [
    "released",
    "superseded-basis",
    "claimant-cancelled",
    "staged-satisfied",
    "staged-unavailable",
    "staged-signIn",
    "staged-overflow",
    "staged-incomplete",
    "staged-batch",
    "staged-unlinked",
    "staged-absent",
    "staged-pending",
    "staged-invalid",
    "staged-changed",
    "staged-duplicate",
    "staged-session",
    "staged-lease",
    "staged-liveSnapshot",
];
/// `liveExportUnknownReasons` and `liveExportAbandonReasons`
const EXPORT_UNKNOWN: [&str; 8] = [
    "authority-unavailable",
    "session-lost",
    "download-unproven",
    "raw-unreadable",
    "parse-refused",
    "cap-exceeded",
    "admission-ambiguous",
    "budget-exceeded",
];
const EXPORT_ABANDONED: [&str; 2] = ["released", "claimant-cancelled"];
/// How marking an order shipped can end, each with the name of its word.
const MARKED: [(&str, &str, &[&str]); 4] = [
    (
        "applied",
        "message",
        &[
            "disabled",
            "tracking-url-unavailable",
            "sent",
            "message-unconfirmed",
            "message-not-sent",
        ],
    ),
    (
        "rejected",
        "reason",
        &[
            "tracking-url-unavailable",
            "provider-rejected",
            "invalid-tracking",
        ],
    ),
    (
        "outcome-unknown",
        "reason",
        &["interrupted", "unprovable-response", "lease-expired"],
    ),
    (
        "not-attempted",
        "reason",
        &["session-unavailable", "detail-unavailable", "not-ready"],
    ),
];

/// Why a body is no report for this host.
#[derive(Debug, Eq, PartialEq)]
enum Unfit {
    /// The TypeScript API answers it.
    Left,
    Refused,
}

/// What is not as agreed is refused.
trait Fits<T> {
    fn fits(self) -> Result<T, Unfit>;
}

impl<T> Fits<T> for Option<T> {
    fn fits(self) -> Result<T, Unfit> {
        self.ok_or(Unfit::Refused)
    }
}

impl Fits<()> for bool {
    fn fits(self) -> Result<(), Unfit> {
        self.then_some(()).fits()
    }
}

/// What an extension sends.
#[derive(Debug, PartialEq)]
enum Sent {
    Begin(Begin),
    Move(Move),
    Report(Box<Report>),
}

fn sent(body: &[u8]) -> Result<Sent, Unfit> {
    // What only JavaScript can read, it reads.
    let value: Value = serde_json::from_slice(body).map_err(|_| Unfit::Left)?;
    if value.get("liveMove").is_some() {
        return moved(value).fits().map(Sent::Move);
    }
    if value.get("stagedRun").is_some() {
        return begun(value).fits().map(Sent::Begin);
    }
    report_of(&value).map(Box::new).map(Sent::Report)
}

/// `isConnectorStagedRunBinding`. What it says of the run is looked at with the connection.
fn begun(mut value: Value) -> Option<Begin> {
    let fields = exactly(&value, &["reservationId", "seller", "stagedRun"])?;
    let seller = fields["seller"].as_str().filter(|it| is_digest(it))?;
    let (reservation, seller) = (name(fields, "reservationId")?, seller.to_owned());
    Some(Begin {
        reservation,
        seller,
        run: value["stagedRun"].take(),
    })
}

/// `isConnectorLiveMoveAdmission`. So is what was found.
fn moved(mut value: Value) -> Option<Move> {
    let fields = exactly(&value, &["reservationId", "liveMove"])?;
    let of = closed(&fields["liveMove"], &["runId", "stagedReadback"])?;
    let (reservation, run) = (name(fields, "reservationId")?, name(of, "runId")?);
    let staged = value["liveMove"].get_mut("stagedReadback");
    Some(Move {
        reservation,
        run,
        staged: staged.map(Value::take).unwrap_or_default(),
    })
}

/// `assertConnectorRunSettlement`. A file that a person imported is none an extension uploaded, so the TypeScript API
/// says what that is.
fn ending(value: &Value) -> Result<RunEnd, Unfit> {
    let mut known = vec![
        "runId",
        "expectedRunRevision",
        "fromState",
        "toState",
        "stagedReadback",
    ];
    known.extend(BY_HAND);
    if value.get("liveReadback").is_some() {
        known.push("liveReadback");
    }
    let fields = exactly(value, &known).fits()?;
    let run = name(fields, "runId").fits()?;
    let revision = whole(&fields["expectedRunRevision"]).filter(|it| *it >= 0);
    let revision = revision.fits()?;
    let from = one_of(fields, "fromState", &FROM).fits()?;
    let to = one_of(fields, "toState", &TO).fits()?;
    let plain = |value: &Value| serde_json::from_str(&js::stringify(value)).ok();
    let staged = match &fields["stagedReadback"] {
        Value::Null => None,
        staged => Some(staged_verdict(staged).and_then(|_| plain(staged)).fits()?),
    };
    let live = match fields.get("liveReadback") {
        None => None,
        Some(live) => Some(live_verdict(live).and_then(|_| plain(live)).fits()?),
    };
    let is_by_hand = BY_HAND.iter().any(|name| !fields[*name].is_null());
    if is_by_hand || js::trim(&run).is_empty() {
        return Err(Unfit::Left);
    }
    Ok(RunEnd {
        run,
        revision,
        from,
        to,
        staged,
        live,
    })
}

/// `assertConnectorReport`
fn report_of(value: &Value) -> Result<Report, Unfit> {
    let fields = closed(value, &["reservationId", "outcomes", "runSettlement"]).fits()?;
    let reservation = name(fields, "reservationId").fits()?;
    let all = fields.get("outcomes").and_then(Value::as_array).fits()?;
    if reservation.starts_with(claims::CANARY) {
        return Err(Unfit::Left);
    }
    let mut report = Report {
        reservation,
        outcomes: Value::Null,
        listings: Vec::new(),
        exports: Vec::new(),
        write_backs: Vec::new(),
        run: None,
    };
    for outcome in all {
        match outcome.get("operationKind").and_then(Value::as_str) {
            Some(PULL) => return Err(Unfit::Left),
            Some(EXPORT) => report.exports.push(export(outcome)?),
            Some(TRACKED | UNTRACKED) => report.write_backs.push(write_back(outcome)?),
            _ => report.listings.push(listing(outcome).fits()?),
        }
        is_opaque(outcome, 0).fits()?;
    }
    if let Some(run) = fields.get("runSettlement") {
        report.run = Some(ending(run)?);
        // No run is made of anything else.
        if report.listings.len() != all.len() {
            return Err(Unfit::Left);
        }
    }
    // As it is when it is read again.
    let outcomes = js::stringify(&fields["outcomes"]);
    report.outcomes = serde_json::from_str(&outcomes).map_err(|_| Unfit::Left)?;
    Ok(report)
}

/// A name of 1 to 512 characters.
fn name(fields: &Map<String, Value>, name: &str) -> Option<String> {
    let text = fields.get(name)?.as_str()?;
    let fits = (1..=LONGEST).contains(&js::length(text)) && !text.contains('\0');
    fits.then(|| text.to_owned())
}

fn count(fields: &Map<String, Value>, name: &str) -> Option<i64> {
    fields.get(name).and_then(whole).filter(|count| *count >= 1)
}

/// The members of an object that has just these.
pub fn exactly<'v>(value: &'v Value, known: &[&str]) -> Option<&'v Map<String, Value>> {
    closed(value, known).filter(|fields| fields.len() == known.len())
}

fn one_of(fields: &Map<String, Value>, name: &str, known: &[&str]) -> Option<String> {
    let text = fields.get(name)?.as_str()?;
    known.contains(&text).then(|| text.to_owned())
}

/// `assertClaimedOperationOutcome`
fn listing(value: &Value) -> Option<Listing> {
    let known = [
        "operationId",
        "attemptId",
        "claimGeneration",
        "desiredStateSequence",
        "outcome",
    ];
    let fields = exactly(value, &known)?;
    let fence = Fence {
        operation: name(fields, "operationId")?,
        attempt: name(fields, "attemptId")?,
        generation: count(fields, "claimGeneration")?,
        sequence: count(fields, "desiredStateSequence")?,
    };
    let outcome = fields.get("outcome")?;
    let end = match outcome.get("kind")?.as_str()? {
        "applied" => {
            let result = exactly(outcome, &["kind", "result"])?.get("result")?;
            is_success(result).then(|| End::Applied(result.clone()))?
        }
        "rejected" => {
            let outcome = exactly(outcome, &["kind", "code"])?;
            End::Rejected(one_of(outcome, "code", &REJECTED)?)
        }
        "outcome-unknown" => exactly(outcome, &["kind"]).map(|_| End::Unknown)?,
        "abandoned" => {
            let outcome = exactly(outcome, &["kind", "reason"])?;
            End::Abandoned(one_of(outcome, "reason", &ABANDONED)?)
        }
        _ => return None,
    };
    Some(Listing { fence, end })
}

/// `assertChannelPublicationResult` of a change that was made.
fn is_success(value: &Value) -> bool {
    let ids = ["externalListingId", "externalOfferId", "providerRevision"];
    let known = [&["kind"][..], &ids].concat();
    let is_id = |value: &Value| {
        let text = value.as_str();
        text.is_some_and(|text| (1..=LONGEST).contains(&text.chars().count()))
    };
    closed(value, &known).is_some_and(|fields| {
        fields.get("kind").and_then(Value::as_str) == Some("succeeded")
            && fields.contains_key("externalListingId")
            && ids.iter().filter_map(|id| fields.get(*id)).all(is_id)
    })
}

/// `assertClaimedLiveExportOutcome`
fn export(value: &Value) -> Result<Export, Unfit> {
    let known = [
        "operationKind",
        "operationId",
        "attemptId",
        "claimGeneration",
        "exportId",
        "payloadDigest",
        "outcome",
    ];
    let fields = exactly(value, &known).fits()?;
    let outcome = fields.get("outcome").fits()?;
    let of = fields.get("exportId").and_then(Value::as_str);
    let of = of.filter(|id| is_export(id)).fits()?;
    let digest = fields.get("payloadDigest").and_then(Value::as_str);
    let digest = digest.filter(|digest| is_digest(digest)).fits()?;
    let complete = match outcome.get("kind").and_then(Value::as_str).fits()? {
        "abandoned" => {
            let outcome = exactly(outcome, &["kind", "reason"]).fits()?;
            one_of(outcome, "reason", &EXPORT_ABANDONED).fits()?;
            None
        }
        "live-export-unknown" => {
            let outcome = exactly(outcome, &["kind", "exportId", "reason"]).fits()?;
            one_of(outcome, "exportId", &[of]).fits()?;
            one_of(outcome, "reason", &EXPORT_UNKNOWN).fits()?;
            None
        }
        "live-export-complete" => Some(complete(outcome, of)?),
        _ => return Err(Unfit::Refused),
    };
    Ok(Export {
        operation: written(fields, "operationId").fits()?,
        attempt: written(fields, "attemptId").fits()?,
        generation: count(fields, "claimGeneration").fits()?,
        export: of.to_owned(),
        digest: digest.to_owned(),
        complete,
        outcome: outcome.clone(),
    })
}

/// How many listings a whole export had.
fn complete(outcome: &Value, of: &str) -> Result<i64, Unfit> {
    let known = [
        "kind",
        "exportId",
        "fileSha256",
        "capturedAt",
        "parsedRowCount",
        "externalReference",
    ];
    let outcome = exactly(outcome, &known).fits()?;
    one_of(outcome, "exportId", &[of]).fits()?;
    let file = outcome.get("fileSha256").and_then(Value::as_str);
    file.is_some_and(is_digest).fits()?;
    written(outcome, "externalReference").fits()?;
    let rows = outcome.get("parsedRowCount").and_then(whole);
    let rows = rows.filter(|rows| (0..=MOST_ROWS).contains(rows)).fits()?;
    let at = outcome.get("capturedAt").and_then(Value::as_str).fits()?;
    if at.len() > LONGEST_TIME {
        return Err(Unfit::Left);
    }
    let ([_, month, day, hour, minute, second], _, zone) = rfc3339(at).fits()?;
    // The days that every year has. What JavaScript makes of any other time, it says.
    let last = match month {
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => 0,
    };
    let is_zone = zone == "Z" || (zone[1..3] < *"24" && zone[4..] < *"60");
    let is_plain = (1..=last).contains(&day) && hour < 24 && minute < 60 && second < 60 && is_zone;
    is_plain.then_some(rows).ok_or(Unfit::Left)
}

/// The same as [`name`], and not blank.
fn written(fields: &Map<String, Value>, of: &str) -> Option<String> {
    name(fields, of).filter(|text| !js::trim(text).is_empty())
}

/// `/^cxpl_[a-f0-9]{40}$/`
fn is_export(id: &str) -> bool {
    let digits = id.strip_prefix("cxpl_");
    digits.is_some_and(|digits| {
        let is_hex = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
        digits.len() == 40 && digits.bytes().all(is_hex)
    })
}

/// `assertClaimedWriteBackOutcome`
fn write_back(value: &Value) -> Result<WriteBack, Unfit> {
    let known = [
        "operationKind",
        "operationId",
        "attemptId",
        "claimGeneration",
        "recordId",
        "payloadDigest",
        "outcome",
    ];
    let fields = exactly(value, &known).fits()?;
    let outcome = fields.get("outcome").fits()?;
    let kind = outcome.get("kind").and_then(Value::as_str);
    let (_, member, words) = MARKED.iter().find(|(is, ..)| Some(*is) == kind).fits()?;
    let told = exactly(outcome, &["kind", member]).fits()?;
    match &told[*member] {
        Value::String(word) => words.contains(&word.as_str()).fits()?,
        // JavaScript may read a word out of it.
        Value::Array(_) => return Err(Unfit::Left),
        _ => return Err(Unfit::Refused),
    }
    let text = |of: &str| name(fields, of).fits();
    Ok(WriteBack {
        operation: text("operationId")?,
        attempt: text("attemptId")?,
        generation: count(fields, "claimGeneration").fits()?,
        record: text("recordId")?,
        digest: text("payloadDigest")?,
        outcome: outcome.clone(),
    })
}

/// `safeTransportFailure` of what was said, with the word of its note.
fn refused(status: StatusCode, reason: &str) -> Answer {
    Answer::new(
        status,
        json!({ "code": "report-refused", "reason": reason }),
    )
}

/// What came of it.
pub enum Done {
    Settled,
    Left,
    Refused(Box<Answer>, Refusal),
}

impl Done {
    fn refused(why: Refused) -> Self {
        let (status, refusal) = match why {
            Refused::Unproven => (StatusCode::BAD_REQUEST, Refusal::InvalidRequest),
            _ => (StatusCode::CONFLICT, Refusal::Conflict),
        };
        Self::Refused(Box::new(refused(status, why.code())), refusal)
    }

    /// What was sent is not as agreed, or may not be done.
    pub fn invalid() -> Self {
        Self::refused(Refused::Unproven)
    }
}

/// Why it is rolled back.
pub enum Stop {
    Refusal(Refusal),
    Done(Done),
}

/// It is not about what the extension has, or no longer.
pub fn stale() -> Stop {
    Stop::Done(Done::refused(Refused::Stale))
}

pub fn invalid() -> Stop {
    Stop::Done(Done::invalid())
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refusal(refusal)
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Refusal(failed.into())
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Refusal(error.into())
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Refusal(error.into())
    }
}

impl Connector {
    /// `POST /channel-connector/oauth/connections/{id}/report`
    pub async fn report(&self, call: Call) -> Answer {
        // So what is not for this host may still be handed on.
        changes_only_databases();
        let asks_time = call.header("x-channel-server-time").as_deref() == Some("requested");
        let mut identity = Identity::default();
        let (mut answer, reason) = match self.reported(call, &mut identity).await {
            Ok(Done::Settled) => (Answer::new(StatusCode::OK, json!({})), ACCEPTED),
            Ok(Done::Left) => return Answer::relayed(),
            Ok(Done::Refused(answer, refusal)) => (*answer, refusal.code()),
            Err(refusal) => claims::refused(refusal, REPORT),
        };
        if self.note(REPORT, &identity, reason).await.is_err() {
            return claims::refused(Refusal::Unavailable, REPORT).0;
        }
        if asks_time
            && reason == ACCEPTED
            && let Ok(at) = HeaderValue::from_str(&now())
        {
            let name = HeaderName::from_static("x-channel-server-time");
            answer.headers.push((name, at));
        }
        answer
    }

    async fn reported(&self, call: Call, identity: &mut Identity) -> Result<Done, Refusal> {
        let authorization = call.header("authorization");
        let token = authorization.as_deref().and_then(bearer);
        let token = token.ok_or(Refusal::InvalidCredential)?;
        let grant = grants::by_access(&mut self.auth.session().await?, token).await?;
        let grant = grant.ok_or(Refusal::InvalidCredential)?;
        let of = grant.binding()?;
        if of.connection != call.params.get("id") {
            return Err(Refusal::InvalidCredential);
        }
        // Without one nothing is taken. None is so small that a body this host reads is too long for it.
        self.policy().await?;
        let body = match call.body.read_up_to(LARGEST_BODY).await {
            Ok(body) => body,
            // One that would need too much here is handed on by the host.
            Err(answer) if answer.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(Done::Left),
            Err(_) => return Err(unavailable("a report could not be read")),
        };
        let said = match sent(&body) {
            Ok(said) => said,
            Err(Unfit::Left) => return Ok(Done::Left),
            Err(Unfit::Refused) => return Ok(Done::invalid()),
        };
        let which = Which {
            account: of.account,
            id: of.connection,
        };
        let mut held = self.hold(which).await?;
        if let Err(refusal) = self
            .let_in(&mut held, which, (token, &grant), identity)
            .await
        {
            return finish(held.db, Err(refusal)).await;
        }
        let by = By {
            connection: of.connection,
            pairing: of.pairing,
        };
        let mut db = held.db;
        let done = match said {
            Sent::Begin(said) => runs::begin(&mut db, by, &said).await,
            Sent::Move(said) => runs::admit(&mut db, by, &said).await,
            Sent::Report(said) => {
                let pairing = of.pairing.to_owned();
                let wakes = self.db.wakes().is_some();
                let settle = async move |client: &Client, awaited: &dyn Fn() -> bool| {
                    let mut handler = Handler::for_request(client, awaited, CHANNELS, wakes);
                    report(&mut handler, &mut LinkOutcomes, &said, &pairing).await
                };
                let (back, taken) = db.lend(settle).await?;
                db = back;
                match taken {
                    Ok(Taken::Settled) => Ok(Done::Settled),
                    Ok(Taken::Elsewhere) => Err(Stop::Done(Done::Left)),
                    Ok(Taken::Refused(why)) => Err(Stop::Done(Done::refused(why))),
                    Err(why) => Err(Stop::Refusal(unavailable(format_args!("{why:?}")))),
                }
            }
        };
        match finish(db, done).await {
            Ok(done) | Err(Stop::Done(done)) => Ok(done),
            Err(Stop::Refusal(refusal)) => Err(refusal),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of_listing(outcome: Value) -> Value {
        json!({
            "operationId": "op_1",
            "attemptId": "at_1",
            "claimGeneration": 1,
            "desiredStateSequence": 3,
            "outcome": outcome,
        })
    }

    fn of_export(outcome: Value) -> Value {
        json!({
            "operationKind": EXPORT,
            "operationId": "op_2",
            "attemptId": "at_2",
            "claimGeneration": 1,
            "exportId": export_id(),
            "payloadDigest": "a".repeat(64),
            "outcome": outcome,
        })
    }

    fn export_id() -> String {
        format!("cxpl_{}", "0f".repeat(20))
    }

    fn whole_export(at: &str, rows: Value) -> Value {
        json!({
            "kind": "live-export-complete",
            "exportId": export_id(),
            "fileSha256": "b".repeat(64),
            "capturedAt": at,
            "parsedRowCount": rows,
            "externalReference": "file 1",
        })
    }

    fn of_order(kind: &str, outcome: Value) -> Value {
        json!({
            "operationKind": kind,
            "operationId": "op_3",
            "attemptId": "at_3",
            "claimGeneration": 2,
            "recordId": "rec_1",
            "payloadDigest": "any word",
            "outcome": outcome,
        })
    }

    fn with(mut value: Value, name: &str, is: Value) -> Value {
        value[name] = is;
        value
    }

    fn without(mut value: Value, name: &str) -> Value {
        value.as_object_mut().unwrap().remove(name).unwrap();
        value
    }

    fn read(value: &Value) -> Result<Report, Unfit> {
        report_of(&serde_json::from_str(&value.to_string()).unwrap())
    }

    fn reported(outcomes: &[Value]) -> Result<Report, Unfit> {
        read(&json!({ "reservationId": "cor_1", "outcomes": outcomes }))
    }

    /// Why an outcome is not read.
    fn unfit(outcome: Value) -> Unfit {
        let said = outcome.to_string();
        reported(&[outcome]).expect_err(&said)
    }

    #[test]
    fn a_report_is_read_by_kind() {
        let listing = of_listing(json!({ "kind": "rejected", "code": "conflict" }));
        let export = of_export(whole_export("2027-01-01T10:00:00Z", json!(12)));
        let shipped = of_order(TRACKED, json!({ "kind": "applied", "message": "sent" }));
        let untracked = of_order(
            UNTRACKED,
            json!({ "kind": "not-attempted", "reason": "not-ready" }),
        );
        let all = [listing, export, shipped, untracked];
        let report = reported(&all).unwrap();
        assert_eq!(report.reservation, "cor_1");
        assert_eq!(report.outcomes, json!(all));
        let [listing] = &report.listings[..] else {
            panic!("one listing")
        };
        assert_eq!(listing.end, End::Rejected("conflict".into()));
        assert_eq!(
            (&*listing.fence.attempt, listing.fence.sequence),
            ("at_1", 3)
        );
        let [export] = &report.exports[..] else {
            panic!("one export")
        };
        assert_eq!(export.complete, Some(12));
        let [shipped, untracked] = &report.write_backs[..] else {
            panic!("two orders")
        };
        assert_eq!((&*shipped.record, shipped.generation), ("rec_1", 2));
        assert_eq!(untracked.outcome["reason"], "not-ready");
        assert!(reported(&[]).is_ok());
    }

    #[test]
    fn a_number_is_kept_as_it_is_read_again() {
        let body = r#"{"reservationId":"cor_1","outcomes":[{"operationId":"op_1","attemptId":"at_1",
            "claimGeneration":1.0,"desiredStateSequence":3e0,"outcome":{"kind":"outcome-unknown"}}]}"#;
        let Sent::Report(report) = sent(body.as_bytes()).unwrap() else {
            panic!("a report")
        };
        let outcome = of_listing(json!({ "kind": "outcome-unknown" }));
        assert_eq!(report.outcomes, json!([outcome]));
    }

    fn run_end() -> Value {
        json!({
            "runId": "tcgplayer-staged-1",
            "expectedRunRevision": 1,
            "fromState": "awaiting-live-verification",
            "toState": "applied",
            "verificationSnapshotId": null,
            "verificationSnapshotGeneration": null,
            "uploadAttemptedAt": null,
            "uploadFileName": null,
            "importSummary": null,
            "stagedReadback": null,
            "liveReadback": {
                "kind": "applied",
                "counts": { "postRows": 9, "members": 1, "soldUnits": 0 },
            },
        })
    }

    fn of_run(end: Value) -> Result<Report, Unfit> {
        let result = json!({ "kind": "succeeded", "externalListingId": "1" });
        let listing = of_listing(json!({ "kind": "applied", "result": result }));
        read(&json!({ "reservationId": "cor_1", "outcomes": [listing], "runSettlement": end }))
    }

    #[test]
    fn the_end_of_a_run_is_told_just_so() {
        let run = of_run(run_end()).unwrap().run.unwrap();
        assert_eq!((run.revision, &*run.to), (1, "applied"));
        assert_eq!(
            (run.staged, run.live.unwrap()),
            (None, run_end()["liveReadback"].clone())
        );
        let staged = json!({
            "kind": "outcome-unknown",
            "reason": "non-member-drift",
            "counts": { "preRows": 1, "postRows": 2, "members": 1 },
        });
        let end = without(
            with(run_end(), "stagedReadback", staged.clone()),
            "liveReadback",
        );
        let run = of_run(end).unwrap().run.unwrap();
        assert_eq!((run.staged, run.live), (Some(staged), None));
        for (name, is) in [
            ("runId", json!("")),
            ("expectedRunRevision", json!(-1)),
            ("fromState", json!("applied")),
            ("toState", json!("claimed")),
            ("stagedReadback", json!({ "kind": "applied" })),
            ("liveReadback", Value::Null),
            ("liveReadback", json!({ "kind": "basis-diverged" })),
            ("more", Value::Null),
        ] {
            let end = with(run_end(), name, is);
            assert_eq!(of_run(end), Err(Unfit::Refused), "{name}");
        }
        for name in ["importSummary", "stagedReadback", "runId"] {
            assert_eq!(
                of_run(without(run_end(), name)),
                Err(Unfit::Refused),
                "{name}"
            );
        }
        assert_eq!(of_run(Value::Null), Err(Unfit::Refused));
    }

    #[test]
    fn the_end_of_what_a_person_imported_is_left() {
        for name in BY_HAND {
            let end = with(run_end(), name, json!("x"));
            assert_eq!(of_run(end), Err(Unfit::Left), "{name}");
        }
        assert_eq!(
            of_run(with(run_end(), "runId", json!(" "))),
            Err(Unfit::Left)
        );
        let order = of_order(TRACKED, json!({ "kind": "applied", "message": "sent" }));
        let report = json!({
            "reservationId": "cor_1",
            "outcomes": [order],
            "runSettlement": run_end(),
        });
        assert_eq!(read(&report), Err(Unfit::Left));
    }

    #[test]
    fn an_upload_is_told_before_it_is_written() {
        let read = |value: &Value| sent(value.to_string().as_bytes());
        let begun = json!({ "reservationId": "cor_1", "seller": "a".repeat(64), "stagedRun": 1 });
        let Sent::Begin(begin) = read(&begun).unwrap() else {
            panic!("it begins")
        };
        assert_eq!((&*begin.reservation, begin.run), ("cor_1", json!(1)));
        for (name, is) in [
            ("reservationId", json!("")),
            ("seller", json!("A".repeat(64))),
            ("outcomes", json!([])),
        ] {
            assert_eq!(read(&with(begun.clone(), name, is)), Err(Unfit::Refused));
        }
        let of = json!({ "runId": "run_1", "stagedReadback": null });
        let moved = json!({ "reservationId": "cor_1", "liveMove": of });
        let Sent::Move(said) = read(&moved).unwrap() else {
            panic!("it moves")
        };
        assert_eq!((&*said.run, said.staged), ("run_1", Value::Null));
        for (name, is) in [
            ("liveMove", json!({ "runId": "run_1", "more": 1 })),
            ("liveMove", json!([])),
            ("stagedRun", json!(1)),
        ] {
            assert_eq!(read(&with(moved.clone(), name, is)), Err(Unfit::Refused));
        }
    }

    #[test]
    fn what_is_about_an_order_pull_is_left() {
        let report = json!({ "reservationId": "cor_1", "outcomes": [] });
        let canary = with(report, "reservationId", json!("cor_canary_1"));
        assert_eq!(read(&canary), Err(Unfit::Left));
        assert_eq!(unfit(json!({ "operationKind": PULL })), Unfit::Left);
        for body in ["", "{", "\u{feff}{}"] {
            assert_eq!(sent(body.as_bytes()), Err(Unfit::Left), "{body}");
        }
    }

    #[test]
    fn a_report_has_just_its_members() {
        let report = json!({ "reservationId": "cor_1", "outcomes": [] });
        for report in [
            json!([]),
            json!(null),
            with(report.clone(), "more", json!(1)),
            without(report.clone(), "reservationId"),
            without(report.clone(), "outcomes"),
            with(report.clone(), "outcomes", json!({})),
            with(report.clone(), "reservationId", json!("")),
            with(report.clone(), "reservationId", json!("r".repeat(513))),
            with(report, "reservationId", json!("cor\0")),
        ] {
            assert_eq!(read(&report), Err(Unfit::Refused), "{report}");
        }
    }

    #[test]
    fn a_listing_says_how_its_change_ended() {
        let applied = |result: Value| json!({ "kind": "applied", "result": result });
        let success = json!({ "kind": "succeeded", "externalListingId": "1" });
        for outcome in [
            applied(success.clone()),
            applied(with(success.clone(), "externalOfferId", json!("2"))),
            json!({ "kind": "outcome-unknown" }),
            json!({ "kind": "abandoned", "reason": "staged-liveSnapshot" }),
            json!({ "kind": "abandoned", "reason": "superseded-basis" }),
        ] {
            assert!(reported(&[of_listing(outcome)]).is_ok());
        }
        for outcome in [
            json!(null),
            json!({ "kind": "sold" }),
            applied(json!({ "kind": "rejected", "code": "conflict" })),
            applied(json!({ "kind": "succeeded" })),
            applied(with(success.clone(), "externalListingId", json!(""))),
            applied(with(success.clone(), "providerRevision", json!(1))),
            applied(with(success, "code", json!("conflict"))),
            json!({ "kind": "rejected", "code": "sold" }),
            json!({ "kind": "rejected", "code": ["conflict"] }),
            json!({ "kind": "rejected", "code": "conflict", "reason": "released" }),
            json!({ "kind": "outcome-unknown", "reason": "released" }),
            json!({ "kind": "abandoned", "reason": "staged-other" }),
            json!({ "kind": "abandoned" }),
        ] {
            assert_eq!(unfit(of_listing(outcome)), Unfit::Refused);
        }
        let listing = of_listing(json!({ "kind": "outcome-unknown" }));
        for listing in [
            without(listing.clone(), "attemptId"),
            with(listing.clone(), "operationKind", json!("publish")),
            with(listing.clone(), "claimGeneration", json!(0)),
            with(listing.clone(), "claimGeneration", json!("1")),
            with(
                listing.clone(),
                "desiredStateSequence",
                json!(9_007_199_254_740_992_i64),
            ),
            with(listing, "operationId", json!("op\0")),
        ] {
            assert_eq!(unfit(listing), Unfit::Refused);
        }
    }

    #[test]
    fn an_export_says_how_it_ended() {
        let unknown = json!({ "kind": "live-export-unknown", "exportId": export_id(), "reason": "session-lost" });
        for outcome in [
            unknown.clone(),
            json!({ "kind": "abandoned", "reason": "released" }),
        ] {
            let report = reported(&[of_export(outcome)]).unwrap();
            assert_eq!(report.exports[0].complete, None);
        }
        let other = json!(format!("cxpl_{}", "1".repeat(40)));
        let at = "2027-01-01T10:00:00Z";
        for outcome in [
            with(unknown.clone(), "exportId", other.clone()),
            with(unknown, "reason", json!("released")),
            json!({ "kind": "abandoned", "reason": "superseded-basis" }),
            with(whole_export(at, json!(1)), "exportId", other.clone()),
            with(
                whole_export(at, json!(1)),
                "fileSha256",
                json!("B".repeat(64)),
            ),
            with(whole_export(at, json!(1)), "externalReference", json!(" ")),
            whole_export(at, json!(-1)),
            whole_export(at, json!(1_000_001)),
            whole_export(at, json!(1.5)),
            whole_export("yesterday", json!(1)),
            whole_export("2027-01-01T10:00:00", json!(1)),
        ] {
            assert_eq!(unfit(of_export(outcome)), Unfit::Refused);
        }
        let export = of_export(json!({ "kind": "abandoned", "reason": "released" }));
        for export in [
            with(export.clone(), "exportId", json!("cxpl_1")),
            with(export.clone(), "payloadDigest", json!("a")),
            with(export, "operationId", json!(" ")),
        ] {
            assert_eq!(unfit(export), Unfit::Refused);
        }
    }

    #[test]
    fn a_time_that_not_every_year_has_is_left() {
        for at in [
            "2027-02-28T23:59:59.123456+23:59",
            "2028-12-31T00:00:00-05:00",
        ] {
            let outcome = whole_export(at, json!(0));
            assert!(reported(&[of_export(outcome)]).is_ok(), "{at}");
        }
        for at in [
            "2028-02-29T10:00:00Z",
            "2027-04-31T10:00:00Z",
            "2027-13-01T10:00:00Z",
            "2027-01-00T10:00:00Z",
            "2027-01-01T24:00:00Z",
            "2027-01-01T10:00:60Z",
            "2027-01-01T10:00:00+24:00",
        ] {
            let outcome = whole_export(at, json!(0));
            assert_eq!(unfit(of_export(outcome)), Unfit::Left, "{at}");
        }
    }

    #[test]
    fn an_order_says_how_marking_it_shipped_ended() {
        for (kind, member, words) in MARKED {
            for word in words {
                for of in [TRACKED, UNTRACKED] {
                    let outcome = json!({ "kind": kind, member: word });
                    assert!(reported(&[of_order(of, outcome)]).is_ok(), "{kind} {word}");
                }
            }
            let word = words[0];
            let odd = json!({ "kind": kind, member: [word] });
            assert_eq!(unfit(of_order(TRACKED, odd)), Unfit::Left);
            for outcome in [
                json!({ "kind": kind }),
                json!({ "kind": kind, member: "other" }),
                json!({ "kind": kind, member: 1 }),
                json!({ "kind": kind, member: word, "more": 1 }),
            ] {
                assert_eq!(unfit(of_order(TRACKED, outcome)), Unfit::Refused);
            }
        }
        let order = of_order(TRACKED, json!({ "kind": "applied", "message": "sent" }));
        for order in [
            without(order.clone(), "recordId"),
            with(order.clone(), "payloadDigest", json!("")),
            with(order, "outcome", json!("applied")),
        ] {
            assert_eq!(unfit(order), Unfit::Refused);
        }
    }
}

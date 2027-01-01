//! A facility takes a parcel in: one it waited for, or one nobody could name. `route.ts`, `runtime.ts`,
//! `domain.ts`, `facility-intake.ts` and `unidentified-package.ts` of `return-shipments`.

use crate::{
    Row, evidence,
    intake::{
        ANOTHER_REMEDY, NOT_ASKED_FOR, NOT_EXPECTED, RECORDED, Stop, Unnamed, add, append, asked,
        command_key, metadata, said_of, stream_of, thrown, told, version,
    },
    recovery::stored,
    returns::{self, Return, Stage},
    setup::acting_for,
    text,
};
use chase_sets_api_mounts::{Answer, Call, Commits, Failed, coerce, instant};
use chase_sets_event_store::{
    Context, NewEvent, Param, Pool, Session, Stored, Type, column, create_id, is_id, now,
};
use chase_sets_object_storage::Bucket;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Map, Number, Value, json};

const COMPLETED: &str = "fulfillment.return-shipment.facility-intake-completed.v1";
const SEEN_AGAIN: &str = "fulfillment.return-shipment.duplicate-intake-scan-observed.v1";
const EXCEPTION: &str = "fulfillment.return-shipment.exception-raised.v1";

/// `returnIntakeDiscrepancyTypes`
pub const TYPES: [&str; 7] = [
    AS_EXPECTED,
    "missing",
    "extra",
    "substituted",
    "damaged",
    "empty-package",
    "unreadable",
];
const AS_EXPECTED: &str = "expected";
/// `returnIntakePackageConditions`
pub const PACKAGES: [&str; 5] = ["intact", "damaged", "opened", "empty", "unreadable"];
/// `returnIntakeSealConditions`
pub const SEALS: [&str; 5] = [
    "intact",
    "broken",
    "missing",
    "not-applicable",
    "unreadable",
];
/// `returnIntakeDispositions`
pub const DISPOSITIONS: [&str; 3] = [DONE, "quarantine", "manual-review"];
const DONE: &str = "completed";
/// `RETURN_INTAKE_EVIDENCE_RETENTION_DAYS`
pub const RETENTION_DAYS: i64 = 365;

pub const KEY_WORDS: [&str; 3] = [
    "The idempotency key is required.",
    "The idempotency key must be 200 characters or fewer.",
    "The idempotency key contains characters that cannot be used.",
];
pub const NO_PACKAGE_ID: &str = "The unidentified package id is not valid.";

pub const NOT_UPLOADED: &str = "Evidence upload must record a timestamp.";
pub const NOT_RETAINED: &str = "Evidence must record its retention deadline.";
pub const SHORT_RETENTION: &str = "Evidence retention must extend beyond upload.";
pub const OTHER_RETENTION: &str =
    "Evidence retention must use the facility intake retention policy.";
pub const LATE_EVIDENCE: &str = "Evidence cannot be uploaded after intake completion.";
pub const NOT_CLEAN: &str = "Only evidence that passed the security scan can complete intake.";

pub const NO_TYPE: &str = "Intake state must be expected, missing, extra, substituted, damaged, empty-package, or unreadable.";
pub const OTHER_EVIDENCE: &str = "Every discrepancy evidence reference must belong to this intake.";
pub const UNSHOWN: &str = "A discrepancy requires at least one evidence attachment.";
pub const NO_OWNER: &str = "Every intake state requires an owner.";
pub const NO_NEXT: &str = "Every intake state requires a next action.";

pub const NOT_RECEIVED: &str = "Facility intake must record a receipt timestamp.";
pub const NO_EVIDENCE: &str = "Facility intake requires at least one custody evidence attachment.";
pub const EVIDENCE_TWICE: &str = "Evidence attachment ids must be unique within an intake.";
pub const NO_STATE: &str = "Intake must record at least one expected or discrepancy state.";
pub const NO_DISPOSITION: &str =
    "Intake disposition must be completed, quarantine, or manual-review.";
pub const NOT_DONE: &str = "A discrepancy must route to quarantine or manual review.";
pub const NO_WEIGHT: &str = "Measured weight must be a positive number when recorded.";
pub const NO_FACILITY: &str = "Intake facility is required.";
pub const NO_STATION: &str = "Intake station is required.";
pub const NO_OPERATOR: &str = "Intake operator is required.";
pub const NO_PACKAGE: &str =
    "Package condition must be intact, damaged, opened, empty, or unreadable.";
pub const NO_SEAL: &str =
    "Seal condition must be intact, broken, missing, not-applicable, or unreadable.";
pub const NO_CUSTODY: &str = "A custody identifier is required.";
pub const NO_REMEDY: &str = "Return shipment must reference a remedy.";
pub const NOT_OURS: &str = "Only a platform return can be intaken.";
pub const OTHER_FACILITY: &str = "This return shipment is assigned to a different facility.";
pub const NOT_ROUTED: &str =
    "A package received after cancellation or expiry must route to quarantine or manual review.";

/// What is told of a parcel without a name instead.
pub const UNNAMED_REUSED: &str =
    "Unidentified package stream cannot be reused for a different package.";
pub const UNNAMED_OTHER: &str =
    "This form already recorded a different package. Open the station again to record another one.";
pub const UNNAMED_NOT_RECEIVED: &str = "Unidentified package receipt must record a timestamp.";
pub const UNNAMED_NO_EVIDENCE: &str =
    "An unidentified package requires at least one evidence attachment.";
pub const UNNAMED_EVIDENCE_TWICE: &str = "Evidence ids must be unique.";
pub const UNNAMED_NO_WEIGHT: &str = "Measured weight must be positive when recorded.";
pub const UNNAMED_NO_FACILITY: &str = "Facility is required.";
pub const UNNAMED_NO_STATION: &str = "Station is required.";
pub const UNNAMED_NO_OPERATOR: &str = "Operator is required.";
pub const UNNAMED_NO_PACKAGE: &str = "Package condition is invalid.";
pub const UNNAMED_NO_SEAL: &str = "Seal condition is invalid.";
pub const UNNAMED_NO_CUSTODY: &str = "Custody identifier is required.";
pub const UNNAMED_NO_OWNER: &str = "An unidentified package requires an owner.";
pub const UNNAMED_NO_NEXT: &str = "An unidentified package requires a next action.";

/// `normalizeRequiredText`
fn needed<'a>(said: &'a str, words: &'static str) -> Result<&'a str, Stop> {
    let said = js::trim(said);
    asked(!said.is_empty(), words)?;
    Ok(said)
}

/// The same of what need not be a text. JavaScript throws for that.
fn needed_of<'a>(of: &'a Value, name: &str, words: &'static str) -> Result<&'a str, Stop> {
    let said = of.get(name).and_then(Value::as_str);
    needed(said.ok_or_else(thrown)?, words)
}

/// `normalizeOptionalText` of what need not be a text.
fn optional_of(of: &Value, name: &str) -> Result<Value, Failed> {
    match of.get(name) {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(Value::String(said)) => Ok(optional(said)),
        Some(_) => Err(thrown()),
    }
}

fn optional(said: &str) -> Value {
    match js::trim(said) {
        "" => Value::Null,
        said => said.into(),
    }
}

/// `oneOf`
fn one_of(
    said: &str,
    known: &'static [&'static str],
    words: &'static str,
) -> Result<&'static str, Stop> {
    let said = js::trim(said).to_lowercase();
    let found = known.iter().find(|known| **known == said);
    found.copied().ok_or(Stop::Told(words))
}

/// `ensureIsoTimestamp`
fn instant<'a>(said: &'a str, words: &'static str) -> Result<&'a str, Stop> {
    let said = needed(said, words)?;
    asked(instant::is_iso(said), words)?;
    Ok(said)
}

/// `Date.parse` of an instant. One without a zone is the TypeScript API's to read.
fn ms(instant: &str) -> Result<i64, Stop> {
    match time::parse(instant) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::Unknown | Parsed::NaN => Err(Stop::Relayed),
    }
}

/// `normalizeReturnIntakeEvidence` of a picture that was found as it is described: its id, its key, its
/// type, its length and its digest are right.
fn attachment(said: &Value, completed: i64) -> Result<Value, Stop> {
    let instant_of = |name: &str, words| instant(needed_of(said, name, words)?, words);
    let uploaded = instant_of("uploadedAt", NOT_UPLOADED)?;
    let until = instant_of("retentionUntil", NOT_RETAINED)?;
    let (uploaded_ms, until_ms) = (ms(uploaded)?, ms(until)?);
    asked(until_ms > uploaded_ms, SHORT_RETENTION)?;
    let policy = time::add_days(uploaded_ms, RETENTION_DAYS);
    asked(until_ms == policy, OTHER_RETENTION)?;
    asked(uploaded_ms <= completed, LATE_EVIDENCE)?;
    let scan = said.get("securityScanStatus").and_then(Value::as_str);
    asked(scan == Some("clean"), NOT_CLEAN)?;
    Ok(json!({
        "attachmentId": said["attachmentId"],
        "storageKey": said["storageKey"],
        "contentType": said["contentType"],
        "byteSize": said["byteSize"],
        "sha256": said["sha256"],
        "uploadedAt": uploaded,
        "retentionUntil": until,
        "securityScanStatus": "clean",
    }))
}

fn ids(evidence: &[Value]) -> Vec<&str> {
    let ids = evidence.iter().map(|one| one["attachmentId"].as_str());
    ids.map(Option::unwrap_or_default).collect()
}

fn are_distinct(ids: &[&str]) -> bool {
    ids.iter()
        .enumerate()
        .all(|(at, id)| !ids[..at].contains(id))
}

/// `Math.max(1, Math.floor(quantity))`, as JSON has it: null for what is no number.
fn quantity(said: Option<&Value>) -> Result<Value, Failed> {
    let said = said.map_or(Some(f64::NAN), coerce::number);
    let said = said.ok_or_else(thrown)?.floor();
    let most = if said < 1.0 { 1.0 } else { said };
    Ok(Number::from_f64(most).map_or(Value::Null, Value::Number))
}

/// `normalizeDiscrepancy`
fn discrepancy(said: &Value, known: &[&str]) -> Result<Value, Stop> {
    let kind = said.get("type").and_then(Value::as_str);
    let kind = one_of(kind.ok_or_else(thrown)?, &TYPES, NO_TYPE)?;
    let given = said.get("evidenceAttachmentIds").and_then(Value::as_array);
    let mut shown: Vec<&str> = Vec::new();
    for id in given.ok_or_else(thrown)? {
        let id = js::trim(id.as_str().ok_or_else(thrown)?);
        if !id.is_empty() && !shown.contains(&id) {
            shown.push(id);
        }
    }
    asked(shown.iter().all(|id| known.contains(id)), OTHER_EVIDENCE)?;
    asked(kind == AS_EXPECTED || !shown.is_empty(), UNSHOWN)?;
    Ok(json!({
        "type": kind,
        "expectedItemReference": optional_of(said, "expectedItemReference")?,
        "observedItemReference": optional_of(said, "observedItemReference")?,
        "quantity": quantity(said.get("quantity"))?,
        "notes": optional_of(said, "notes")?,
        "evidenceAttachmentIds": shown,
        "owner": needed_of(said, "owner", NO_OWNER)?,
        "nextAction": needed_of(said, "nextAction", NO_NEXT)?,
    }))
}

/// What a body says of a parcel, whether somebody waited for it or not.
#[derive(Clone, Debug)]
struct Parcel {
    facility: String,
    station: String,
    operator: String,
    received: String,
    package: String,
    seal: String,
    /// NaN for what is no number.
    weight: Option<f64>,
    evidence: Vec<Value>,
    custody: String,
}

/// `Array.isArray(body[name]) ? body[name] : []`
pub(crate) fn list(body: &Value, name: &str) -> Vec<Value> {
    let list = body.get(name).and_then(Value::as_array);
    list.cloned().unwrap_or_default()
}

impl Parcel {
    fn read(
        body: &Value,
        facility: String,
        operator: &str,
        evidence: Vec<Value>,
        now: &str,
    ) -> Result<Self, Failed> {
        let received = match body.get("receivedAt") {
            None | Some(Value::Null) => now.to_owned(),
            _ => said_of(body, "receivedAt")?,
        };
        let weight = body.get("measuredWeightOunces");
        let weight = weight.filter(|weight| !weight.is_null());
        let weight = weight.map(|weight| coerce::number(weight).ok_or_else(thrown));
        Ok(Self {
            facility,
            station: said_of(body, "stationId")?,
            operator: operator.to_owned(),
            received,
            package: said_of(body, "packageCondition")?,
            seal: said_of(body, "sealCondition")?,
            weight: weight.transpose()?,
            evidence,
            custody: said_of(body, "custodyIdentifier")?,
        })
    }

    fn weight(&self, words: &'static str) -> Result<Value, Stop> {
        let Some(weight) = self.weight else {
            return Ok(Value::Null);
        };
        let number = Number::from_f64(weight).filter(|_| weight > 0.0);
        number.map(Value::Number).ok_or(Stop::Told(words))
    }

    fn evidence(&self, completed: &str) -> Result<Vec<Value>, Stop> {
        let completed = ms(completed)?;
        let evidence = self.evidence.iter().map(|one| attachment(one, completed));
        evidence.collect()
    }
}

/// A parcel somebody waited for, as its facility found it.
#[derive(Debug)]
pub(crate) struct Arrival {
    parcel: Parcel,
    discrepancies: Vec<Value>,
    disposition: String,
    key: String,
    /// When the operator was done.
    completed: String,
}

impl Arrival {
    /// What a body or a call says of it. Its pictures were looked at.
    pub fn read(
        facility: &str,
        user: &str,
        evidence: Vec<Value>,
        key: String,
        body: &Value,
    ) -> Result<Self, Failed> {
        let completed = now();
        Ok(Self {
            parcel: Parcel::read(body, facility.to_owned(), user, evidence, &completed)?,
            discrepancies: list(body, "discrepancies"),
            disposition: said_of(body, "disposition")?,
            key,
            completed,
        })
    }

    /// `normalizeReturnShipmentFacilityIntake`
    fn intake(&self) -> Result<Value, Stop> {
        let parcel = &self.parcel;
        let received = instant(&parcel.received, NOT_RECEIVED)?;
        let evidence = parcel.evidence(&self.completed)?;
        asked(!evidence.is_empty(), NO_EVIDENCE)?;
        let known = ids(&evidence);
        asked(are_distinct(&known), EVIDENCE_TWICE)?;
        asked(!self.discrepancies.is_empty(), NO_STATE)?;
        let said = self.discrepancies.iter();
        let discrepancies = said.map(|said| discrepancy(said, &known));
        let discrepancies = discrepancies.collect::<Result<Vec<_>, _>>()?;
        let disposition = one_of(&self.disposition, &DISPOSITIONS, NO_DISPOSITION)?;
        let is_right = discrepancies.iter().all(|one| one["type"] == AS_EXPECTED);
        asked(is_right || disposition != DONE, NOT_DONE)?;
        let weight = parcel.weight(NO_WEIGHT)?;
        Ok(json!({
            "facilityId": needed(&parcel.facility, NO_FACILITY)?,
            "stationId": needed(&parcel.station, NO_STATION)?,
            "operatorUserId": needed(&parcel.operator, NO_OPERATOR)?,
            "receivedAt": received,
            "packageCondition": one_of(&parcel.package, &PACKAGES, NO_PACKAGE)?,
            "sealCondition": one_of(&parcel.seal, &SEALS, NO_SEAL)?,
            "measuredWeightOunces": weight,
            "evidence": evidence,
            "discrepancies": discrepancies,
            "disposition": disposition,
            "custodyIdentifier": needed(&parcel.custody, NO_CUSTODY)?,
            "idempotencyKey": self.key,
        }))
    }

    /// `CompleteReturnShipmentFacilityIntake`: what is stored, and what the return then was taken in as.
    fn decide(&self, of: &Return, remedy: &str) -> Result<(Vec<NewEvent>, Value), Stop> {
        asked(of.is_requested(), NOT_ASKED_FOR)?;
        asked(of.remedy != Some(Value::Null), NO_REMEDY)?;
        let intake = self.intake()?;
        asked(of.is_of(remedy), ANOTHER_REMEDY)?;
        let kind = &of.destination["destinationType"];
        asked(kind == "platform-facility", NOT_OURS)?;
        let is_here = of.destination["facilityId"] == intake["facilityId"];
        asked(is_here, OTHER_FACILITY)?;
        let metadata = metadata(remedy, &self.key);
        let event = |kind, named: &[(&str, &Option<Value>)], rest: Value| {
            let mut payload = Map::new();
            for (name, value) in named {
                payload.extend((*value).clone().map(|value| ((*name).into(), value)));
            }
            payload.extend(rest.as_object().cloned().unwrap_or_default());
            payload.insert("metadata".into(), metadata.clone());
            NewEvent {
                kind,
                payload: payload.into(),
                metadata: Value::Null,
            }
        };
        let id = ("returnShipmentId", &of.id);
        let ended = match of.stage {
            Stage::Received => {
                let again = json!({
                    "facilityId": intake["facilityId"],
                    "operatorUserId": intake["operatorUserId"],
                    "observedAt": intake["receivedAt"],
                });
                let known = of.intake.clone().map(Value::Object);
                let known = known.unwrap_or_default();
                return Ok((vec![event(SEEN_AGAIN, &[id], again)], known));
            }
            Stage::Before => None,
            Stage::Cancelled => Some("cancelled"),
            Stage::Expired => Some("expired"),
        };
        let named = [
            id,
            ("remedyId", &of.remedy),
            ("supportRequestId", &of.support_request),
        ];
        let mut events = vec![event(COMPLETED, &named, json!({ "intake": intake }))];
        if let Some(ended) = ended {
            asked(intake["disposition"] != DONE, NOT_ROUTED)?;
            let notes =
                format!("Package physically received after the Return Shipment was {ended}.");
            let raised = json!({
                "exceptionType": "other",
                "notes": notes,
                "raisedAt": intake["receivedAt"],
            });
            events.push(event(EXCEPTION, &[id], raised));
        }
        Ok((events, intake))
    }
}

fn read(body: Option<Value>) -> Result<Value, Failed> {
    body.filter(|body| !body.is_null()).ok_or_else(thrown)
}

/// Writes down how a parcel arrived that a facility waited for. One that was taken in before is seen
/// again, which changes nothing of how it was.
pub async fn complete(db: &Pool, bucket: Option<&Bucket>, call: Call) -> Result<Answer, Failed> {
    let context = acting_for(call.signed_in()?, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => read(coerce::parse(&body))?,
        Err(refused) => return Ok(refused),
    };
    let Some(bucket) = bucket else {
        return Ok(Answer::relayed());
    };
    let facility = said_of(&body, "facilityId")?;
    let facility = js::trim(&facility);
    let mut found = returns::named(db, call.params.get("returnShipmentId"), facility).await?;
    if found.len() != 1 {
        let status = StatusCode::NOT_FOUND;
        return Ok(Answer::error(status, "not_found", NOT_EXPECTED));
    }
    let page = found.remove(0);
    let key = match command_key(body.get("idempotencyKey"), KEY_WORDS) {
        Ok(key) => key,
        Err(words) => return Ok(returns::invalid(words)),
    };
    let made = async {
        let evidence = list(&body, "evidence");
        evidence::verify(bucket, facility, &evidence).await?;
        let user = &context.performed_by_user_id;
        let arrival = Arrival::read(facility, user, evidence, key, &body)?;
        taken_in(db, &call.commits, &context, &page, &arrival, version(&body)).await
    };
    match made.await {
        Ok(made) => Ok(Answer::ok(made)),
        Err(stop) => stop.answer("intake_failed", StatusCode::BAD_REQUEST),
    }
}

/// Takes in the return of this page, which its sender saw as `seen` if they say so.
pub(crate) async fn taken_in(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    page: &Row,
    arrival: &Arrival,
    mut seen: Option<i64>,
) -> Result<Value, Stop> {
    let (id, remedy) = (text(page, "return_shipment_id")?, text(page, "remedy_id")?);
    let stream = returns::stream(id);
    let mut is_again = false;
    loop {
        let of = Return::of(&stored(db, &stream).await?)?;
        // Somebody else changed it first. It is seen again only where that took it in.
        if is_again && of.intake.is_none() {
            return Err(Stop::Overtaken);
        }
        let (events, intake) = arrival.decide(&of, remedy)?;
        let expected = seen.take().unwrap_or(of.version);
        match append(db, commits, context, &stream, expected, &events).await {
            Err(Stop::Overtaken) if !is_again => is_again = true,
            Err(stop) => return Err(stop),
            Ok(version) => {
                return Ok(json!({
                    "returnShipmentId": id,
                    "version": version,
                    "intake": intake,
                    "duplicate": events[0].kind == SEEN_AGAIN,
                }));
            }
        }
    }
}

/// A parcel nobody could name, as its facility found it.
#[derive(Debug)]
pub(crate) struct Stray {
    id: String,
    parcel: Parcel,
    notes: String,
    owner: String,
    next: String,
    recorded: String,
}

impl Stray {
    /// What a body or a call says of it. Its pictures were looked at.
    pub fn read(
        id: String,
        facility: String,
        user: &str,
        evidence: Vec<Value>,
        body: &Value,
    ) -> Result<Self, Failed> {
        let recorded = now();
        Ok(Self {
            id,
            parcel: Parcel::read(body, facility, user, evidence, &recorded)?,
            notes: said_of(body, "notes")?,
            owner: said_of(body, "owner")?,
            next: said_of(body, "nextAction")?,
            recorded,
        })
    }

    /// `RecordUnidentifiedReturnPackage`. None where it was recorded before.
    fn decide(&self, of: &Unnamed) -> Result<Option<NewEvent>, Stop> {
        let parcel = &self.parcel;
        if !of.id.is_null() {
            asked(of.id == self.id.as_str(), UNNAMED_REUSED)?;
            let is_same = of.facility == js::trim(&parcel.facility)
                && of.custody == js::trim(&parcel.custody);
            asked(is_same, UNNAMED_OTHER)?;
            return Ok(None);
        }
        let received = instant(&parcel.received, UNNAMED_NOT_RECEIVED)?;
        asked(!parcel.evidence.is_empty(), UNNAMED_NO_EVIDENCE)?;
        let evidence = parcel.evidence(&self.recorded)?;
        asked(are_distinct(&ids(&evidence)), UNNAMED_EVIDENCE_TWICE)?;
        let weight = parcel.weight(UNNAMED_NO_WEIGHT)?;
        let payload = json!({
            "unidentifiedPackageId": self.id,
            "facilityId": needed(&parcel.facility, UNNAMED_NO_FACILITY)?,
            "stationId": needed(&parcel.station, UNNAMED_NO_STATION)?,
            "operatorUserId": needed(&parcel.operator, UNNAMED_NO_OPERATOR)?,
            "receivedAt": received,
            "packageCondition": one_of(&parcel.package, &PACKAGES, UNNAMED_NO_PACKAGE)?,
            "sealCondition": one_of(&parcel.seal, &SEALS, UNNAMED_NO_SEAL)?,
            "measuredWeightOunces": weight,
            "evidence": evidence,
            "custodyIdentifier": needed(&parcel.custody, UNNAMED_NO_CUSTODY)?,
            "notes": optional(&self.notes),
            "owner": needed(&self.owner, UNNAMED_NO_OWNER)?,
            "nextAction": needed(&self.next, UNNAMED_NO_NEXT)?,
        });
        Ok(Some(NewEvent {
            kind: RECORDED,
            payload,
            metadata: Value::Null,
        }))
    }
}

/// Held until a parcel is stored, by either host: of two that are recorded at once the second finds the
/// first.
pub const CUSTODY: &str = "\
SELECT pg_advisory_xact_lock(hashtextextended('return_custody_identifier:' || $1::text, 0))";
/// The first other parcel with this custody identifier. The pages can be behind, so the stored events say.
pub const HOLDER: &str = "\
SELECT payload->>'unidentifiedPackageId' AS package_id
FROM event_store_events
WHERE event_type = $1
AND payload->>'custodyIdentifier' = $2
AND payload->>'unidentifiedPackageId' <> $3
ORDER BY global_position
LIMIT 1";

/// `requireUnusedCustodyIdentifier`, of a parcel that is about to be stored.
async fn ask_custody(session: &mut Session, parcel: &Value) -> Result<(), Stop> {
    let (id, custody) = (
        &parcel["unidentifiedPackageId"],
        &parcel["custodyIdentifier"],
    );
    let (id, custody) = (
        id.as_str().ok_or_else(thrown)?,
        custody.as_str().ok_or_else(thrown)?,
    );
    session.query(CUSTODY, &[(&custody, Type::TEXT)]).await?;
    let of: [Param<'_>; 3] = [
        (&RECORDED, Type::TEXT),
        (&custody, Type::TEXT),
        (&id, Type::TEXT),
    ];
    match session.query(HOLDER, &of).await?.first() {
        None => Ok(()),
        Some(holder) => Err(Stop::Named(taken(column(holder, 0)?, custody))),
    }
}

fn taken(holder: &str, custody: &str) -> String {
    format!(
        "Package {holder} already has the custody identifier {custody}. Give this package another one."
    )
}

/// Stores a parcel nobody could name, unless another one has its custody identifier.
async fn keep(
    db: &Pool,
    context: &Context,
    stream: &str,
    expected: i64,
    event: NewEvent,
) -> Result<Vec<Stored>, Stop> {
    let mut session = db.session().await?;
    session.begin().await?;
    let stored = async {
        ask_custody(&mut session, &event.payload).await?;
        add(&mut session, context, stream, expected, &[event]).await
    };
    match stored.await {
        Ok(stored) => {
            session.commit().await?;
            Ok(stored)
        }
        Err(stop) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(stop)
        }
    }
}

/// `readUnidentifiedPackageId`
fn package_id(body: &Value) -> Option<String> {
    match body.get("unidentifiedPackageId") {
        None | Some(Value::Null) => Some(create_id("urp")),
        Some(given) => {
            let given = given.as_str().filter(|given| is_id("urp", given));
            given.map(str::to_owned)
        }
    }
}

/// Writes down a parcel nobody could name. A form that is sent again names the same one.
pub async fn record(db: &Pool, bucket: Option<&Bucket>, call: Call) -> Result<Answer, Failed> {
    let context = acting_for(call.signed_in()?, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => read(coerce::parse(&body))?,
        Err(refused) => return Ok(refused),
    };
    let Some(bucket) = bucket else {
        return Ok(Answer::relayed());
    };
    let Some(id) = package_id(&body) else {
        return Ok(returns::invalid(NO_PACKAGE_ID));
    };
    let made = async {
        let facility = said_of(&body, "facilityId")?;
        let evidence = list(&body, "evidence");
        evidence::verify(bucket, &facility, &evidence).await?;
        let stray = Stray::read(id, facility, &context.performed_by_user_id, evidence, &body)?;
        // Two sends of one form can arrive together: the later one then finds the first's record.
        match recorded(db, &call.commits, &context, &stray).await {
            Err(Stop::Overtaken) => recorded(db, &call.commits, &context, &stray).await,
            made => made,
        }
    };
    match made.await {
        Ok(made) => Ok(Answer::new(StatusCode::CREATED, made)),
        Err(stop) => stop.answer("unidentified_package_failed", StatusCode::BAD_REQUEST),
    }
}

/// Writes it down. One that is written down already is left as it is.
pub(crate) async fn recorded(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    stray: &Stray,
) -> Result<Value, Stop> {
    let stream = stream_of(&stray.id);
    let of = Unnamed::of(&stored(db, &stream).await?)?;
    let version = match stray.decide(&of)? {
        Some(event) => {
            let stored = keep(db, context, &stream, of.version, event).await?;
            told(commits, &stored)?
        }
        None => of.version,
    };
    Ok(json!({ "unidentifiedPackageId": stray.id, "version": version }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-31T10:00:00.000Z";

    fn history(of: &[(&str, Value)]) -> Vec<Row> {
        let events = of.iter().zip(1..).map(|((kind, payload), at)| {
            let event = json!({
                "stream_version": at.to_string(), "event_type": kind, "payload": payload,
            });
            event.as_object().unwrap().clone()
        });
        events.collect()
    }

    fn requested(change: Value) -> (&'static str, Value) {
        let mut request = json!({
            "returnShipmentId": "rsh_1",
            "remedyId": "rem_1",
            "supportRequestId": "spr_1",
            "destinationSnapshot": { "destinationType": "platform-facility", "facilityId": "fac_1" },
            "metadata": {},
        });
        let change = change.as_object().unwrap().clone();
        request.as_object_mut().unwrap().extend(change);
        ("fulfillment.return-shipment.requested.v2", request)
    }

    fn of(events: &[(&str, Value)]) -> Return {
        Return::of(&history(events)).unwrap()
    }

    fn with(mut value: Value, change: Value) -> Value {
        let change = change.as_object().unwrap().clone();
        value.as_object_mut().unwrap().extend(change);
        value
    }

    fn shown(change: Value) -> Value {
        let picture = json!({
            "attachmentId": "rie_1",
            "storageKey": "return-intake/fac_1/rie_1/ab.png",
            "contentType": "image/png",
            "byteSize": 3,
            "sha256": "ab",
            "uploadedAt": " 2026-12-31T09:00:00.000Z",
            "retentionUntil": "2027-12-31T09:00:00.000Z",
            "securityScanStatus": "clean",
            "more": true,
        });
        with(picture, change)
    }

    fn state(change: Value) -> Value {
        let state = json!({
            "type": " Expected ", "evidenceAttachmentIds": [], "owner": "facility", "nextAction": " none ",
        });
        with(state, change)
    }

    fn body(change: Value) -> Value {
        let body = json!({
            "stationId": " station-1 ",
            "packageCondition": "INTACT",
            "sealCondition": "not-applicable",
            "measuredWeightOunces": "4.50",
            "evidence": [shown(json!({}))],
            "custodyIdentifier": 7,
            "discrepancies": [state(json!({}))],
            "disposition": "completed",
        });
        with(body, change)
    }

    fn arrival(change: Value) -> Arrival {
        let body = body(change);
        let evidence = list(&body, "evidence");
        Arrival {
            parcel: Parcel::read(&body, "fac_1".into(), "usr_1", evidence, NOW).unwrap(),
            discrepancies: list(&body, "discrepancies"),
            disposition: said_of(&body, "disposition").unwrap(),
            key: "key-1".into(),
            completed: NOW.into(),
        }
    }

    fn told(change: Value) -> Stop {
        let of = of(&[requested(json!({}))]);
        arrival(change).decide(&of, "rem_1").unwrap_err()
    }

    #[test]
    fn a_parcel_is_taken_in_as_it_was_found() {
        let of = of(&[requested(json!({}))]);
        let (events, intake) = arrival(json!({})).decide(&of, "rem_1").unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, COMPLETED);
        assert_eq!(events[0].payload["intake"], intake);
        assert_eq!(
            js::stringify(&intake),
            concat!(
                r#"{"facilityId":"fac_1","stationId":"station-1","operatorUserId":"usr_1","#,
                r#""receivedAt":"2026-12-31T10:00:00.000Z","packageCondition":"intact","#,
                r#""sealCondition":"not-applicable","measuredWeightOunces":4.5,"evidence":[{"#,
                r#""attachmentId":"rie_1","storageKey":"return-intake/fac_1/rie_1/ab.png","#,
                r#""contentType":"image/png","byteSize":3,"sha256":"ab","#,
                r#""uploadedAt":"2026-12-31T09:00:00.000Z","retentionUntil":"2027-12-31T09:00:00.000Z","#,
                r#""securityScanStatus":"clean"}],"discrepancies":[{"type":"expected","#,
                r#""expectedItemReference":null,"observedItemReference":null,"quantity":null,"#,
                r#""notes":null,"evidenceAttachmentIds":[],"owner":"facility","nextAction":"none"}],"#,
                r#""disposition":"completed","custodyIdentifier":"7","idempotencyKey":"key-1"}"#
            )
        );
        let mut payload = events[0].payload.as_object().unwrap().clone();
        payload.shift_remove("intake");
        assert_eq!(
            js::stringify(&payload.into()),
            concat!(
                r#"{"returnShipmentId":"rsh_1","remedyId":"rem_1","supportRequestId":"spr_1","#,
                r#""metadata":{"correlationRemedyId":"rem_1","causationId":null,"#,
                r#""idempotencyKey":"key-1","policyVersion":"return-intake-v1"}}"#
            )
        );
    }

    #[test]
    fn a_parcel_that_was_taken_in_is_seen_again() {
        let before = json!({ "custodyIdentifier": "c1", "discrepancies": [] });
        let of = of(&[
            requested(json!({})),
            (COMPLETED, json!({ "intake": before })),
        ]);
        let (events, intake) = arrival(json!({})).decide(&of, "rem_1").unwrap();
        assert_eq!((events.len(), events[0].kind), (1, SEEN_AGAIN));
        assert_eq!(intake, before);
        assert_eq!(events[0].payload["operatorUserId"], "usr_1");
        assert_eq!(events[0].payload["observedAt"], NOW);
    }

    #[test]
    fn a_parcel_that_comes_after_all_needs_somebody_to_look_at_it() {
        for (step, word) in [("cancelled", "cancelled"), ("expired", "expired")] {
            let step = format!("fulfillment.return-shipment.{step}.v1");
            let of = of(&[requested(json!({})), (&step, json!({}))]);
            let refused = arrival(json!({})).decide(&of, "rem_1");
            assert_eq!(refused.unwrap_err(), Stop::Told(NOT_ROUTED));
            let looked_at = arrival(json!({ "disposition": "quarantine" }));
            let (events, _) = looked_at.decide(&of, "rem_1").unwrap();
            let kinds: Vec<_> = events.iter().map(|event| event.kind).collect();
            assert_eq!(kinds, [COMPLETED, EXCEPTION]);
            let notes = events[1].payload["notes"].as_str().unwrap();
            assert!(notes.ends_with(&format!("was {word}.")));
            assert_eq!(events[1].payload["raisedAt"], NOW);
        }
    }

    #[test]
    fn a_return_is_taken_in_where_it_is_expected() {
        let seller = json!({ "destinationSnapshot": { "destinationType": "seller" } });
        let elsewhere = json!({
            "destinationSnapshot": { "destinationType": "platform-facility", "facilityId": "fac_2" },
        });
        for (events, remedy, words) in [
            (&[][..], "rem_1", NOT_ASKED_FOR),
            (
                &[requested(json!({ "remedyId": null }))],
                "rem_1",
                NO_REMEDY,
            ),
            (&[requested(json!({}))], "rem_2", ANOTHER_REMEDY),
            (&[requested(seller)], "rem_1", NOT_OURS),
            (&[requested(elsewhere)], "rem_1", OTHER_FACILITY),
        ] {
            let refused = arrival(json!({})).decide(&of(events), remedy);
            assert_eq!(refused.unwrap_err(), Stop::Told(words));
        }
    }

    #[test]
    fn an_arrival_is_refused_for_the_first_reason() {
        let nothing = json!({ "evidence": [], "discrepancies": [], "disposition": "" });
        let damaged =
            |shown: Value| state(json!({ "type": "damaged", "evidenceAttachmentIds": shown }));
        for (change, words) in [
            (
                with(nothing.clone(), json!({ "receivedAt": "2026" })),
                NOT_RECEIVED,
            ),
            (json!({ "receivedAt": "2026-02-30" }), NOT_RECEIVED),
            (nothing, NO_EVIDENCE),
            (
                json!({ "evidence": [shown(json!({})), shown(json!({}))], "discrepancies": [] }),
                EVIDENCE_TWICE,
            ),
            (json!({ "discrepancies": {}, "disposition": "" }), NO_STATE),
            (
                json!({ "discrepancies": [state(json!({ "type": "lost" }))] }),
                NO_TYPE,
            ),
            (
                json!({ "discrepancies": [damaged(json!(["rie_2"]))] }),
                OTHER_EVIDENCE,
            ),
            (json!({ "discrepancies": [damaged(json!([" "]))] }), UNSHOWN),
            (
                json!({ "discrepancies": [state(json!({ "owner": " " }))] }),
                NO_OWNER,
            ),
            (
                json!({ "discrepancies": [state(json!({ "nextAction": "" }))] }),
                NO_NEXT,
            ),
            (
                json!({ "disposition": "lost", "measuredWeightOunces": 0 }),
                NO_DISPOSITION,
            ),
            (
                json!({ "discrepancies": [damaged(json!(["rie_1"]))], "measuredWeightOunces": 0 }),
                NOT_DONE,
            ),
            (
                json!({ "measuredWeightOunces": "x", "stationId": "" }),
                NO_WEIGHT,
            ),
            (json!({ "measuredWeightOunces": "Infinity" }), NO_WEIGHT),
            (json!({ "measuredWeightOunces": false }), NO_WEIGHT),
            (
                json!({ "stationId": null, "packageCondition": "" }),
                NO_STATION,
            ),
            (
                json!({ "packageCondition": "wet", "sealCondition": "" }),
                NO_PACKAGE,
            ),
            (
                json!({ "sealCondition": "wax", "custodyIdentifier": "" }),
                NO_SEAL,
            ),
            (json!({ "custodyIdentifier": "\u{feff}" }), NO_CUSTODY),
        ] {
            assert_eq!(told(change.clone()), Stop::Told(words), "{change}");
        }
        for change in [
            json!({ "discrepancies": [null] }),
            json!({ "discrepancies": [state(json!({ "type": 1 }))] }),
            json!({ "discrepancies": [state(json!({ "evidenceAttachmentIds": "rie_1" }))] }),
            json!({ "discrepancies": [state(json!({ "notes": 1 }))] }),
            json!({ "discrepancies": [state(json!({ "owner": null }))] }),
        ] {
            assert_eq!(told(change.clone()), Stop::Failed(thrown()), "{change}");
        }
    }

    #[test]
    fn a_picture_is_kept_for_a_year_from_before_the_intake() {
        let told = |change| told(json!({ "evidence": [shown(change)] }));
        for (change, words) in [
            (json!({ "uploadedAt": "today" }), NOT_UPLOADED),
            (json!({ "retentionUntil": " " }), NOT_RETAINED),
            (
                json!({ "retentionUntil": "2026-12-31T09:00:00Z" }),
                SHORT_RETENTION,
            ),
            (
                json!({ "retentionUntil": "2027-12-31T09:00:00.001Z" }),
                OTHER_RETENTION,
            ),
            (
                json!({ "uploadedAt": "2026-12-31T10:00:00.001Z", "retentionUntil": "2027-12-31T10:00:00.001Z" }),
                LATE_EVIDENCE,
            ),
            (json!({ "securityScanStatus": "rejected" }), NOT_CLEAN),
        ] {
            assert_eq!(told(change.clone()), Stop::Told(words), "{change}");
        }
        assert_eq!(told(json!({ "uploadedAt": 1 })), Stop::Failed(thrown()));
        // Without a zone it is a time of whoever reads it.
        let local = json!({ "uploadedAt": "2026-12-31T09:00:00" });
        assert_eq!(told(local), Stop::Relayed);
    }

    #[test]
    fn a_state_says_how_much_of_what() {
        for (said, is) in [
            (json!(null), "1"),
            (json!(-3), "1"),
            (json!(2.9), "2"),
            (json!("3"), "3"),
            (json!([4]), "4"),
            (json!(1e21), "1e+21"),
            (json!("x"), "null"),
            (json!("Infinity"), "null"),
            (json!({}), "null"),
        ] {
            let quantity = quantity(Some(&said)).unwrap();
            assert_eq!(js::stringify(&quantity), is, "{said}");
        }
        assert_eq!(quantity(None), Ok(Value::Null));
        let said = state(json!({
            "type": "extra",
            "evidenceAttachmentIds": [" rie_1", "", "rie_1"],
            "expectedItemReference": " ",
            "observedItemReference": " oln_1 ",
        }));
        let told = discrepancy(&said, &["rie_1"]).unwrap();
        assert_eq!(told["evidenceAttachmentIds"], json!(["rie_1"]));
        assert_eq!(told["expectedItemReference"], Value::Null);
        assert_eq!(told["observedItemReference"], "oln_1");
    }

    fn stray(change: Value) -> Stray {
        let body = body(with(
            json!({ "owner": "facility", "nextAction": "ask" }),
            change,
        ));
        let evidence = list(&body, "evidence");
        Stray {
            id: "urp_1".into(),
            parcel: Parcel::read(&body, " fac_1 ".into(), "usr_1", evidence, NOW).unwrap(),
            notes: said_of(&body, "notes").unwrap(),
            owner: said_of(&body, "owner").unwrap(),
            next: said_of(&body, "nextAction").unwrap(),
            recorded: NOW.into(),
        }
    }

    #[test]
    fn a_parcel_without_a_name_is_recorded_once() {
        let nothing = Unnamed::default();
        let event = stray(json!({ "notes": " torn " })).decide(&nothing);
        let event = event.unwrap().unwrap();
        assert_eq!(event.kind, RECORDED);
        for (name, value) in [
            ("unidentifiedPackageId", json!("urp_1")),
            ("facilityId", json!("fac_1")),
            ("notes", json!("torn")),
            ("custodyIdentifier", json!("7")),
            ("measuredWeightOunces", json!(4.5)),
        ] {
            assert_eq!(event.payload[name], value, "{name}");
        }
        let known = Unnamed::of(&history(&[(RECORDED, event.payload)])).unwrap();
        // Whatever else is said with it.
        let same = stray(json!({ "evidence": [], "stationId": "" }));
        assert_eq!(same.decide(&known), Ok(None));
        let other = stray(json!({ "custodyIdentifier": "8" })).decide(&known);
        assert_eq!(other, Err(Stop::Told(UNNAMED_OTHER)));
        let mut another = stray(json!({}));
        another.id = "urp_2".into();
        assert_eq!(another.decide(&known), Err(Stop::Told(UNNAMED_REUSED)));
        for (change, words) in [
            (
                json!({ "receivedAt": "", "evidence": [] }),
                UNNAMED_NOT_RECEIVED,
            ),
            (
                json!({ "evidence": [], "stationId": "" }),
                UNNAMED_NO_EVIDENCE,
            ),
            (
                json!({ "evidence": [shown(json!({})), shown(json!({}))] }),
                UNNAMED_EVIDENCE_TWICE,
            ),
            (
                json!({ "measuredWeightOunces": -1, "stationId": "" }),
                UNNAMED_NO_WEIGHT,
            ),
            (
                json!({ "stationId": "", "packageCondition": "" }),
                UNNAMED_NO_STATION,
            ),
            (
                json!({ "packageCondition": "", "sealCondition": "" }),
                UNNAMED_NO_PACKAGE,
            ),
            (
                json!({ "sealCondition": "", "custodyIdentifier": "" }),
                UNNAMED_NO_SEAL,
            ),
            (
                json!({ "custodyIdentifier": "", "owner": "" }),
                UNNAMED_NO_CUSTODY,
            ),
            (json!({ "owner": "", "nextAction": "" }), UNNAMED_NO_OWNER),
            (json!({ "nextAction": null }), UNNAMED_NO_NEXT),
        ] {
            let told = stray(change.clone()).decide(&nothing);
            assert_eq!(told, Err(Stop::Told(words)), "{change}");
        }
    }

    #[test]
    fn a_form_names_its_parcel_or_gets_a_name() {
        let named = |id: Value| package_id(&json!({ "unidentifiedPackageId": id }));
        let good = create_id("urp");
        assert_eq!(named(json!(good)), Some(good.clone()));
        for new in [named(Value::Null), package_id(&json!([]))] {
            assert!(is_id("urp", &new.unwrap()));
        }
        for odd in [
            json!(""),
            json!(1),
            json!("urp_1"),
            json!(create_id("rsh")),
            json!(format!(" {good}")),
        ] {
            assert_eq!(named(odd), None);
        }
    }
}

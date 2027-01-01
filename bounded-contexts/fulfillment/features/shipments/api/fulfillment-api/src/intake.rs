//! What the people of a facility change about a parcel it took in: what was written down wrong, and which
//! return a parcel without a name belongs to. `route.ts`, `runtime.ts`, `domain.ts`,
//! `facility-intake.ts` and `unidentified-package.ts` of `return-shipments`.

use crate::{
    NAME, Row,
    recovery::{has_gap, payload, said, stored},
    returns::{self, Return},
    setup::acting_for,
    text,
};
use chase_sets_api_mounts::{
    Answer, Call, Commits, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append_all,
    create_id, now,
};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Map, Value, json};

fn has_digit(text: &str) -> bool {
    text.bytes().any(|byte| byte.is_ascii_digit())
}

/// `getUnidentifiedReturnPackage`, of what is needed here.
const PACKAGE: &str = "\
SELECT facility_id
FROM fulfillment_unidentified_return_package_pages
WHERE unidentified_package_id = $1";

const CORRECTED: &str = "fulfillment.return-shipment.facility-intake-corrected.v1";
pub(crate) const RECORDED: &str = "fulfillment.unidentified-return-package.recorded.v1";
const RECONCILED: &str = "fulfillment.unidentified-return-package.reconciled.v1";

pub const NO_RETURN: &str = "Return shipment was not found.";
pub const NO_PACKAGE: &str = "Unidentified package was not found.";
pub const NOT_EXPECTED: &str = "Return shipment is not expected at this facility.";
pub const OVERTAKEN: &str = "Expected stream version does not match current version.";

/// What is told of a key that cannot be used: of none, of a long one and of one with odd characters.
pub const KEY_WORDS: [&str; 3] = [NO_KEY, LONG_KEY, ODD_KEY];
pub const NO_KEY: &str = "The correction id is required.";
pub const LONG_KEY: &str = "The correction id must be 200 characters or fewer.";
pub const ODD_KEY: &str = "The correction id contains characters that cannot be used.";
/// `COMMAND_KEY_MAX_LENGTH`
const LONGEST: usize = 200;

pub const NOT_ASKED_FOR: &str = "Return shipment must be requested first.";
pub const NOT_TAKEN_IN: &str = "Facility intake must be completed before it can be corrected.";
pub const NOTHING_NEW: &str = "A correction must change at least one field.";
pub const NO_REASON: &str = "A correction reason is required.";
pub const NO_CORRECTOR: &str = "Correction operator is required.";
pub const TOO_EARLY: &str = "An intake correction cannot be earlier than the package's receipt.";
pub const ANOTHER_REMEDY: &str = "Fact metadata must correlate to the return shipment's remedy.";
pub const NOT_RECORDED: &str = "Unidentified package must be recorded first.";
pub const ANOTHER_RETURN: &str = "Package is already reconciled to another return shipment.";
pub const NO_RECONCILER: &str = "Reconciliation operator is required.";
pub const NO_RECONCILING: &str = "Reconciliation reason is required.";
pub const POLICY: &str = "return-intake-v1";

/// Why a change was not made.
#[derive(Debug, PartialEq)]
pub(crate) enum Stop {
    Told(&'static str),
    /// The same, in words that name something.
    Named(String),
    Overtaken,
    /// Only the TypeScript API can tell. Nothing was stored.
    Relayed,
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

impl From<DbError> for Stop {
    fn from(why: DbError) -> Self {
        Self::Failed(why.into())
    }
}

impl From<StoreError> for Stop {
    fn from(why: StoreError) -> Self {
        Self::Failed(why.into())
    }
}

impl Stop {
    /// `refusalResponse`
    pub fn answer(self, code: &str, status: StatusCode) -> Result<Answer, Failed> {
        match self {
            Self::Told(words) => Ok(Answer::error(status, code, words)),
            Self::Named(words) => Ok(Answer::error(status, code, &words)),
            Self::Overtaken => Ok(Answer::error(
                StatusCode::CONFLICT,
                "stale_intake",
                OVERTAKEN,
            )),
            Self::Relayed => Ok(Answer::relayed()),
            Self::Failed(why) => Err(why),
        }
    }
}

pub(crate) fn asked(given: bool, words: &'static str) -> Result<(), Stop> {
    given.then_some(()).ok_or(Stop::Told(words))
}

/// What JavaScript throws for, outside of any refusal.
pub(crate) fn thrown() -> Failed {
    Failed("a body that could not be read".into())
}

/// `String(body[name] ?? "")`. Null has no fields, and any other value has none by these names.
pub(crate) fn said_of(body: &Value, name: &str) -> Result<String, Failed> {
    coerce::text(body.get(name)).ok_or_else(thrown)
}

/// `body[name] == null ? null : String(body[name])`, as `normalizeOptionalText` leaves it.
fn change_of(body: &Value, name: &str) -> Result<Option<String>, Failed> {
    let text = said_of(body, name)?;
    let text = js::trim(&text);
    Ok((!text.is_empty()).then(|| text.to_owned()))
}

/// `readCommandKey(body.correctionId ?? createId("ric"))`
fn key(body: &Value) -> Result<String, &'static str> {
    match body.get("correctionId") {
        None | Some(Value::Null) => Ok(create_id("ric")),
        given => command_key(given, KEY_WORDS),
    }
}

/// `readCommandKey`, with what is told of none, of a long one and of one with odd characters.
pub(crate) fn command_key(
    given: Option<&Value>,
    [none, long, odd]: [&'static str; 3],
) -> Result<String, &'static str> {
    let key = js::trim(given.and_then(Value::as_str).unwrap_or_default());
    if key.is_empty() {
        Err(none)
    } else if js::length(key) > LONGEST {
        Err(long)
    } else if key.contains(char::is_control) {
        Err(odd)
    } else {
        Ok(key.to_owned())
    }
}

/// The version a body says its sender saw. One that no stream can have is one that none has.
pub(crate) fn version(body: &Value) -> Option<i64> {
    let version = body.get("expectedVersion")?.as_f64()?;
    (version.fract() == 0.0).then_some(version as i64)
}

/// A correction as it is stored, in the order its fields are checked.
#[derive(Debug, PartialEq)]
struct Correction {
    id: String,
    reason: String,
    owner: Option<String>,
    next: Option<String>,
    custody: Option<String>,
}

impl Correction {
    fn read(id: String, body: &Value) -> Result<Self, Failed> {
        Ok(Self {
            id,
            reason: said_of(body, "reason")?,
            owner: change_of(body, "owner")?,
            next: change_of(body, "nextAction")?,
            custody: change_of(body, "custodyIdentifier")?,
        })
    }

    /// `CorrectReturnShipmentFacilityIntake`
    fn decide(&self, of: &Return, remedy: &str, user: &str, at: &str) -> Result<NewEvent, Stop> {
        asked(of.is_requested(), NOT_ASKED_FOR)?;
        let received = of.received().ok_or(Stop::Told(NOT_TAKEN_IN))?;
        let is_change = [&self.owner, &self.next, &self.custody]
            .into_iter()
            .any(Option::is_some);
        asked(is_change, NOTHING_NEW)?;
        let (reason, user) = (js::trim(&self.reason), js::trim(user));
        asked(!reason.is_empty(), NO_REASON)?;
        asked(!user.is_empty(), NO_CORRECTOR)?;
        let received = match received.as_str().map(time::parse) {
            Some(Parsed::Ms(received)) => Some(received),
            // Words alone are no time in any JavaScript engine.
            Some(Parsed::Unknown) if received.as_str().is_some_and(has_digit) => {
                return Err(unread().into());
            }
            Some(Parsed::Unknown | Parsed::NaN) | None => None,
        };
        let is_later = match (time::parse(at), received) {
            (Parsed::Ms(at), Some(received)) => at >= received,
            _ => false,
        };
        asked(is_later, TOO_EARLY)?;
        asked(of.is_of(remedy), ANOTHER_REMEDY)?;
        let mut payload = Map::new();
        payload.extend(of.id.clone().map(|id| ("returnShipmentId".into(), id)));
        payload.insert(
            "correction".into(),
            json!({
                "correctionId": self.id,
                "reason": reason,
                "correctedByUserId": user,
                "correctedAt": at,
                "owner": self.owner,
                "nextAction": self.next,
                "custodyIdentifier": self.custody,
            }),
        );
        payload.insert("metadata".into(), metadata(remedy, &self.id));
        Ok(NewEvent {
            kind: CORRECTED,
            payload: payload.into(),
            metadata: Value::Null,
        })
    }
}

/// `normalizeMetadata`
pub(crate) fn metadata(remedy: &str, key: &str) -> Value {
    json!({
        "correlationRemedyId": remedy,
        "causationId": null,
        "idempotencyKey": key,
        "policyVersion": POLICY,
    })
}

/// Writes down what was wrong about a parcel that was taken in.
pub async fn correct(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let context = acting_for(call.signed_in()?, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).filter(|body| !body.is_null()),
        Err(refused) => return Ok(refused),
    };
    let body = body.ok_or_else(thrown)?;
    let facility = said_of(&body, "facilityId")?;
    let mut found = returns::named(db, call.params.get("returnShipmentId"), &facility).await?;
    if found.len() != 1 {
        let status = StatusCode::NOT_FOUND;
        return Ok(Answer::error(status, "not_found", NO_RETURN));
    }
    let key = match key(&body) {
        Ok(key) => key,
        Err(words) => return Ok(returns::invalid(words)),
    };
    match corrected(db, &call.commits, &context, &found.remove(0), key, &body).await {
        Ok(made) => Ok(Answer::ok(made)),
        Err(stop) => stop.answer("correction_failed", StatusCode::BAD_REQUEST),
    }
}

/// The correction that a body or a call describes, of the return of this page.
pub(crate) async fn corrected(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    page: &Row,
    key: String,
    body: &Value,
) -> Result<Value, Stop> {
    let (id, remedy) = (text(page, "return_shipment_id")?, text(page, "remedy_id")?);
    let correction = Correction::read(key, body)?;
    let stream = returns::stream(id);
    let of = Return::of(&stored(db, &stream).await?)?;
    let event = correction.decide(&of, remedy, &context.performed_by_user_id, &now())?;
    let expected = version(body).unwrap_or(of.version);
    let version = append(db, commits, context, &stream, expected, &[event]).await?;
    Ok(json!({ "returnShipmentId": id, "version": version }))
}

/// A parcel that nobody could name when it arrived.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Unnamed {
    pub version: i64,
    pub id: Value,
    pub facility: Value,
    pub custody: Value,
    returned: Value,
}

impl Unnamed {
    /// `evolveUnidentifiedReturnPackage`
    pub fn of(events: &[Row]) -> Result<Self, Failed> {
        if has_gap(events) {
            return Err(unread());
        }
        let mut unnamed = Self {
            version: events.len() as i64,
            ..Self::default()
        };
        for event in events {
            let data = payload(event).as_object().ok_or_else(unread)?;
            let of = |name: &str| data.get(name).cloned().unwrap_or_default();
            match said(event, "event_type") {
                Ok(RECORDED) => {
                    unnamed.id = of("unidentifiedPackageId");
                    unnamed.facility = of("facilityId");
                    unnamed.custody = of("custodyIdentifier");
                }
                Ok(RECONCILED) => {}
                _ => return Err(unread()),
            }
            unnamed.returned = of("returnShipmentId");
        }
        Ok(unnamed)
    }

    /// `ReconcileUnidentifiedReturnPackage`. None where it was done before.
    fn decide(
        &self,
        id: &str,
        reason: &str,
        user: &str,
        at: &str,
    ) -> Result<Option<NewEvent>, Stop> {
        asked(!self.id.is_null(), NOT_RECORDED)?;
        if !self.returned.is_null() {
            asked(self.returned == id, ANOTHER_RETURN)?;
            return Ok(None);
        }
        let (user, reason) = (js::trim(user), js::trim(reason));
        asked(!user.is_empty(), NO_RECONCILER)?;
        asked(!reason.is_empty(), NO_RECONCILING)?;
        Ok(Some(NewEvent {
            kind: RECONCILED,
            payload: json!({
                "unidentifiedPackageId": self.id,
                "returnShipmentId": id,
                "reconciledByUserId": user,
                "reconciledAt": at,
                "reason": reason,
            }),
            metadata: Value::Null,
        }))
    }
}

/// `unidentifiedReturnPackageStreamId`
pub(crate) fn stream_of(package: &str) -> String {
    format!("fulfillment.unidentified-return-package-{package}")
}

/// Writes down which return a parcel without a name belongs to.
pub async fn reconcile(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let context = acting_for(call.signed_in()?, call.trace.clone());
    let body = match call.body.read().await {
        Ok(body) => coerce::parse(&body).ok_or_else(thrown)?,
        Err(refused) => return Ok(refused),
    };
    let package = call.params.get("unidentifiedPackageId");
    let Some(facility) = facility_of(db, package).await? else {
        let status = StatusCode::NOT_FOUND;
        return Ok(Answer::error(status, "not_found", NO_PACKAGE));
    };
    // It is looked at only now, so that a parcel nobody knows is refused first.
    let body = Some(body)
        .filter(|body| !body.is_null())
        .ok_or_else(thrown)?;
    let named = said_of(&body, "returnShipmentId")?;
    let made = async {
        let id = expected_at(db, &named, &facility).await?;
        let reason = said_of(&body, "reason")?;
        reconciled(db, &call.commits, &context, package, &id, &reason).await
    };
    match made.await {
        Ok(made) => Ok(Answer::ok(made)),
        Err(stop) => stop.answer("reconciliation_conflict", StatusCode::CONFLICT),
    }
}

/// The facility that a parcel without a name arrived at, if it is known.
pub(crate) async fn facility_of(db: &Pool, package: &str) -> Result<Option<String>, Failed> {
    let pages = all(db, PACKAGE, &[Bind::Text(package)]).await?;
    let page = pages.first();
    page.map(|page| text(page, "facility_id").map(str::to_owned))
        .transpose()
}

/// The id of the one return of a facility that this names.
pub(crate) async fn expected_at(db: &Pool, named: &str, facility: &str) -> Result<String, Stop> {
    let found = returns::named(db, named, facility).await?;
    let [target] = &found[..] else {
        return Err(Stop::Told(NOT_EXPECTED));
    };
    Ok(text(target, "return_shipment_id")?.to_owned())
}

/// Writes down that a parcel is of this return. One that is already is left as it is.
pub(crate) async fn reconciled(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    package: &str,
    id: &str,
    reason: &str,
) -> Result<Value, Stop> {
    let stream = stream_of(package);
    let unnamed = Unnamed::of(&stored(db, &stream).await?)?;
    let user = &context.performed_by_user_id;
    let version = match unnamed.decide(id, reason, user, &now())? {
        Some(event) => {
            let version = unnamed.version;
            append(db, commits, context, &stream, version, &[event]).await?
        }
        None => unnamed.version,
    };
    Ok(json!({
        "unidentifiedPackageId": package,
        "returnShipmentId": id,
        "version": version,
    }))
}

/// The version the stream has with the events.
pub(crate) async fn append(
    db: &Pool,
    commits: &Commits,
    context: &Context,
    stream: &str,
    expected: i64,
    events: &[NewEvent],
) -> Result<i64, Stop> {
    let stored = add(&mut db.session().await?, context, stream, expected, events).await?;
    told(commits, &stored)
}

/// What [`append`] stores, in the transaction of the session if it has one.
pub(crate) async fn add(
    session: &mut Session,
    context: &Context,
    stream: &str,
    expected: i64,
    events: &[NewEvent],
) -> Result<Vec<Stored>, Stop> {
    let append = Append {
        stream,
        expected: Expected::Version(expected),
        context,
        events,
    };
    match append_all(session, &[append]).await {
        Ok(stored) => Ok(stored.concat()),
        Err(StoreError::Conflict) => Err(Stop::Overtaken),
        Err(why) => Err(why.into()),
    }
}

/// Tells of what was committed, and which version its stream has then.
pub(crate) fn told(commits: &Commits, stored: &[Stored]) -> Result<i64, Stop> {
    commits.record(NAME, stored);
    let last = stored.last().ok_or_else(unread)?;
    Ok(last.version)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-29T10:00:00.000Z";

    fn event(version: usize, kind: &str, payload: Value) -> Row {
        let event = json!({
            "stream_version": version.to_string(), "event_type": kind, "payload": payload,
        });
        event.as_object().unwrap().clone()
    }

    fn history(of: &[(&str, Value)]) -> Vec<Row> {
        let events = of.iter().zip(1..);
        let events = events.map(|((kind, payload), at)| event(at, kind, payload.clone()));
        events.collect()
    }

    fn taken_in(received: &str) -> Return {
        let requested = json!({ "returnShipmentId": "rsh_1", "remedyId": "rem_1", "metadata": {} });
        let intake = json!({ "intake": { "receivedAt": received, "discrepancies": [] } });
        let events = history(&[
            ("fulfillment.return-shipment.requested.v2", requested),
            (
                "fulfillment.return-shipment.facility-intake-completed.v1",
                intake,
            ),
        ]);
        Return::of(&events).unwrap()
    }

    fn correction(body: Value) -> Correction {
        Correction::read("cor_1".into(), &body).unwrap()
    }

    #[test]
    fn a_correction_says_only_what_changes() {
        let correction = correction(json!({ "reason": " Typo\n", "owner": 7, "nextAction": " " }));
        let of = taken_in(NOW);
        let event = correction.decide(&of, "rem_1", " usr_1 ", NOW).unwrap();
        assert_eq!(event.kind, CORRECTED);
        assert_eq!(
            js::stringify(&event.payload),
            concat!(
                r#"{"returnShipmentId":"rsh_1","correction":{"correctionId":"cor_1","reason":"Typo","#,
                r#""correctedByUserId":"usr_1","correctedAt":"2026-12-29T10:00:00.000Z","owner":"7","#,
                r#""nextAction":null,"custodyIdentifier":null},"metadata":{"correlationRemedyId":"rem_1","#,
                r#""causationId":null,"idempotencyKey":"cor_1","policyVersion":"return-intake-v1"}}"#
            )
        );
    }

    #[test]
    fn a_correction_is_refused_for_the_first_reason() {
        let good = json!({ "reason": "Typo", "owner": "facility" });
        let nothing = json!({});
        let bare = Return::of(&history(&[(
            "fulfillment.return-shipment.requested.v1",
            json!({ "returnShipmentId": "rsh_1", "remedyId": "rem_1", "metadata": {} }),
        )]))
        .unwrap();
        let later = "2026-12-29T10:00:00.001Z";
        for (of, body, remedy, user, words) in [
            (&Return::default(), &nothing, "", "", NOT_ASKED_FOR),
            (&bare, &nothing, "", "", NOT_TAKEN_IN),
            (&taken_in(later), &nothing, "", "", NOTHING_NEW),
            (
                &taken_in(later),
                &json!({ "owner": "facility", "reason": "\u{a0}" }),
                "",
                "",
                NO_REASON,
            ),
            (&taken_in(later), &good, "", " ", NO_CORRECTOR),
            (&taken_in(later), &good, "", "usr_1", TOO_EARLY),
            (&taken_in(""), &good, "rem_1", "usr_1", TOO_EARLY),
            (&taken_in(NOW), &good, "rem_2", "usr_1", ANOTHER_REMEDY),
        ] {
            let told = correction(body.clone()).decide(of, remedy, user, NOW);
            assert_eq!(told, Err(Stop::Told(words)), "{body}");
        }
    }

    #[test]
    fn a_correction_has_a_key_that_can_be_stored() {
        let given = |id: Value| key(&json!({ "correctionId": id }));
        assert_eq!(given(json!(" a b ")), Ok("a b".into()));
        assert_eq!(given(json!("k".repeat(200))), Ok("k".repeat(200)));
        for made in [key(&json!({})), given(Value::Null), key(&json!([]))] {
            assert!(chase_sets_event_store::is_id("ric", &made.unwrap()));
        }
        for (id, words) in [
            (json!(""), NO_KEY),
            (json!(7), NO_KEY),
            (json!(["a"]), NO_KEY),
            (json!("k".repeat(201)), LONG_KEY),
            (json!("\u{1f0cf}".repeat(101)), LONG_KEY),
            (json!("a\u{85}b"), ODD_KEY),
        ] {
            assert_eq!(given(id.clone()), Err(words), "{id}");
        }
    }

    #[test]
    fn a_version_is_a_whole_number() {
        for (given, version_of) in [
            (json!(3), Some(3)),
            (json!(3.0), Some(3)),
            (json!(-1), Some(-1)),
            (json!(1e300), Some(i64::MAX)),
            (json!(3.5), None),
            (json!("3"), None),
            (json!(null), None),
        ] {
            let body = json!({ "expectedVersion": given });
            assert_eq!(version(&body), version_of, "{given}");
        }
    }

    #[test]
    fn a_parcel_belongs_to_one_return() {
        let recorded = (RECORDED, json!({ "unidentifiedPackageId": "urp_1" }));
        let reconciled = (RECONCILED, json!({ "returnShipmentId": "rsh_1" }));
        let of = |events: &[(&str, Value)]| Unnamed::of(&history(events)).unwrap();
        let known = of(std::slice::from_ref(&recorded));
        let event = known.decide("rsh_1", " Label found ", "usr_1", NOW);
        let event = event.unwrap().unwrap();
        assert_eq!(event.kind, RECONCILED);
        assert_eq!(
            js::stringify(&event.payload),
            concat!(
                r#"{"unidentifiedPackageId":"urp_1","returnShipmentId":"rsh_1","reconciledByUserId":"usr_1","#,
                r#""reconciledAt":"2026-12-29T10:00:00.000Z","reason":"Label found"}"#
            )
        );
        let done = of(&[recorded.clone(), reconciled.clone()]);
        assert_eq!(done.version, 2);
        // It is done already, whatever else is asked with it.
        assert_eq!(done.decide("rsh_1", "", "", NOW), Ok(None));
        for (unnamed, id, user, words) in [
            (&of(&[]), "rsh_1", "usr_1", NOT_RECORDED),
            (&done, "rsh_2", "usr_1", ANOTHER_RETURN),
            (&known, "rsh_1", " ", NO_RECONCILER),
            (&known, "rsh_1", "usr_1", NO_RECONCILING),
        ] {
            let told = unnamed.decide(id, " ", user, NOW);
            assert_eq!(told, Err(Stop::Told(words)));
        }
        let odd = [recorded, ("fulfillment.shipment.created", json!({}))];
        assert!(Unnamed::of(&history(&odd)).is_err());
    }

    #[test]
    fn a_body_is_read_as_javascript_reads_it() {
        let body = json!({ "owner": { "toString": 1 }, "reason": [1, null, "a"] });
        assert_eq!(said_of(&body, "reason"), Ok("1,,a".into()));
        assert_eq!(said_of(&body, "owner"), Err(thrown()));
        assert_eq!(said_of(&json!([1]), "reason"), Ok(String::new()));
    }
}

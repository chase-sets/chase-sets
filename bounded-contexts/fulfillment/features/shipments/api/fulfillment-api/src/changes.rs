//! A change to a sale's shipment and the receipt it leaves, so that it is made once however often it is
//! sent: `route.ts`, `executeAttempt` in `runtime.ts` and `mutation-attempt.ts`.

use crate::{
    NAME, Row,
    packing::{BUSY, Command, Parcel, Refusal, number},
    recovery::{
        CLOSED, CONFLICTING, FAILED, POISONED, are_of, attempt_stream, has_gap, hex, payload, said,
        seller_of, stored,
    },
    setup::acting_for,
    shipments::NOT_FOUND,
};
use chase_sets_api_mounts::{
    Answer, Call, Commits, Failed, coerce,
    rows::{Bind, all},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, StoreError, append_all, now,
};
use chase_sets_fulfillment_order_source_runner::{payment_hold::HOLD, shipment::stream};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde::de::IgnoredAny;
use serde_json::{Value, json};
use std::borrow::Cow;

/// How often a change is decided anew because another writer was first.
const TRIES: usize = 3;

/// `getSellerShipment` and `hasActivePaymentFraudReviewHold`, of what they decide here.
const PAGE: &str = "\
SELECT EXISTS (
  SELECT 1 FROM fulfillment_payment_fraud_review_holds AS hold
  WHERE hold.status = 'opened' AND hold.order_ids ? page.order_id
) AS is_reviewed
FROM fulfillment_shipment_pages AS page
WHERE page.shipment_id = $1
  AND page.seller_account_id = $2";

pub const UNDER_REVIEW: &str = "Shipment dispatch is blocked while Stripe reviews the payment.";
/// `PaymentDisputedError`: while the bank decides, and once it took the money back.
pub const DISPUTED: &str = "Don't pack or ship this order yet. The buyer's bank disputed its payment, and we'll tell you when that has ended.";
pub const LOST: &str = "Don't ship this order. The buyer's bank took its payment back.";

/// Why a change was not made.
#[derive(Debug, PartialEq)]
pub(crate) enum Stop {
    /// For a reason its caller is told.
    Told(Cow<'static, str>),
    /// A dispute of the payment keeps the parcel here. The page tells that from other refusals.
    Disputed(&'static str),
    Failed(Failed),
}

impl Stop {
    pub(crate) fn told(words: &'static str) -> Self {
        Self::Told(words.into())
    }

    /// What the caller is told. The log alone has why it failed.
    pub(crate) fn words(self) -> Cow<'static, str> {
        match self {
            Self::Told(words) => words,
            Self::Disputed(words) => words.into(),
            Self::Failed(Failed(why)) => {
                tracing::error!(%why, "A shipment request failed on our side.");
                FAILED.into()
            }
        }
    }

    /// The answer to a request that was refused, which calls it `code`.
    pub(crate) fn answer(self, code: &'static str) -> Answer {
        let (status, code) = match self {
            Self::Disputed(_) => (StatusCode::CONFLICT, "payment_disputed"),
            _ => (StatusCode::BAD_REQUEST, code),
        };
        Answer::error(status, code, &self.words())
    }

    /// `executeAttempt`, of an attempt that was refused for good.
    fn refused(reason: &str) -> Self {
        Self::Told(format!("Shipment mutation was refused safely ({reason}).").into())
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Failed(error.into())
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        Self::Failed(error.into())
    }
}

/// The route a change is asked for by.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Start,
    Line,
    Pack,
    Dispatch,
    Deliver,
    Except,
    Cancel,
    Return,
}
/// The body, or None where it is JSON that JavaScript reads and this host does not: half of a surrogate
/// pair, or a number no double holds. It is not taken for an empty one, which would ask for another
/// change.
fn read(step: Step, bytes: &[u8]) -> Result<Option<Value>, Failed> {
    let body = coerce::parse(bytes);
    if step == Step::Line && body == Some(Value::Null) {
        return Err(Failed("a body that has no fields".into()));
    }
    if body.is_some() {
        return Ok(body);
    }
    if is_json(bytes) {
        return Ok(None);
    }
    match step {
        // These two take a body that is no JSON for an empty object.
        Step::Line | Step::Return => Ok(Some(json!({}))),
        _ => Err(Failed("a body that is not JSON".into())),
    }
}
/// Whether a body is JSON, also where this host does not read what is in it.
pub(crate) fn is_json(bytes: &[u8]) -> bool {
    let text = String::from_utf8_lossy(bytes);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str::<IgnoredAny>(text).is_ok()
}

/// `String(body[name] ?? usual)`. None where it throws.
fn text(body: &Value, name: &str, usual: &str) -> Option<String> {
    match body.get(name) {
        None | Some(Value::Null) => Some(usual.to_owned()),
        Some(given) => coerce::string(given),
    }
}

/// `typeof body[name] === "string" ? body[name] : null`
fn note(body: &Value, name: &str) -> Option<String> {
    body.get(name).and_then(Value::as_str).map(str::to_owned)
}

/// The command a body asks for. None where reading it throws.
fn command(step: Step, line: &str, body: &Value) -> Option<Command> {
    let line = || line.to_owned();
    Some(match step {
        Step::Start => Command::Start,
        Step::Dispatch => Command::Dispatch,
        Step::Deliver => Command::Deliver,
        Step::Cancel => Command::Cancel,
        // The others look for a field of theirs.
        _ if body.is_null() => return None,
        Step::Line => match (body.get("confirmedQuantity"), body.get("confirmed")) {
            (Some(quantity), _) => Command::SetQuantity(line(), coerce::number(quantity)?),
            (None, Some(is)) if *is == true || is == "true" => Command::Confirm(line()),
            _ => Command::Unconfirm(line()),
        },
        Step::Pack => Command::Pack(match body.get("packageCount") {
            None | Some(Value::Null) => 1.0,
            Some(count) => coerce::number(count)?,
        }),
        Step::Except => Command::Except {
            kind: text(body, "exceptionType", "other")?,
            notes: note(body, "notes"),
        },
        Step::Return => Command::Return(note(body, "reason")),
    })
}

/// Makes the change a request asks for under a key, for a caller who may.
pub async fn make(db: &Pool, call: Call, key: &str, step: Step) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let has_body = !matches!(
        step,
        Step::Start | Step::Dispatch | Step::Deliver | Step::Cancel
    );
    // Only a request whose body was read can be handed on, also where nothing in it counts.
    let body = match call.body.read().await {
        Ok(bytes) if has_body => read(step, &bytes)?,
        Ok(_) => Some(Value::Null),
        Err(refused) => return Ok(refused),
    };
    let line = call.params.get("lineId");
    let command = body.and_then(|body| command(step, line, &body));
    let shipment = call.params.get("id");
    let context = acting_for(&caller, call.trace);
    let made = match &command {
        Some(command) => {
            let version = made(db, &context, shipment, key, call.commits, command).await;
            version.map(|version| told(shipment, command, version))
        }
        None => Err(Failed("a body that could not be read".into()).into()),
    };
    Ok(made.unwrap_or_else(|stop| stop.answer("validation_failed")))
}

/// Makes a change under a key, for the account of the context. The version the shipment has with it.
pub(crate) async fn made(
    db: &Pool,
    context: &Context,
    shipment: &str,
    key: &str,
    commits: Commits,
    command: &Command,
) -> Result<Value, Stop> {
    let maker = Maker::new(db, context, shipment, key, commits);
    maker.make(command, context).await
}

fn told(shipment: &str, command: &Command, version: Value) -> Answer {
    let line = |line: &str, field: &str, value: Value| {
        let mut told = json!({ "id": shipment, "lineId": line, "version": version });
        told[field] = value;
        told
    };
    Answer::ok(match command {
        Command::Confirm(id) => line(id, "confirmed", true.into()),
        Command::Unconfirm(id) => line(id, "confirmed", false.into()),
        Command::SetQuantity(id, packed) => line(id, "confirmedQuantity", number(*packed)),
        command => {
            let status = match command {
                Command::Return(_) => "return-recorded",
                command => command.names().1,
            };
            json!({ "id": shipment, "version": version, "status": status })
        }
    })
}

/// `refuseWhilePaymentDisputed`: refuses what takes a parcel further while a dispute holds its order.
pub(crate) async fn is_free(db: &Pool, order: Option<&str>) -> Result<(), Stop> {
    let Some(order) = order.filter(|order| !order.is_empty()) else {
        return Ok(());
    };
    let rows = all(db, HOLD, &[Bind::Text(order)]).await?;
    let hold = rows.first().and_then(|row| row.get("payment_hold"));
    match hold.and_then(Value::as_str) {
        None => Ok(()),
        Some("open") => Err(Stop::Disputed(DISPUTED)),
        Some(_) => Err(Stop::Disputed(LOST)),
    }
}

/// The events of a seller's shipment. A missing shipment and another seller's are refused alike, and
/// only its own seller learns that one cannot be read.
pub(crate) async fn history(
    db: &Pool,
    shipment: &str,
    [tenant, seller]: [&str; 2],
) -> Result<Vec<Row>, Stop> {
    let events = stored(db, &stream(shipment)).await?;
    let first = events.first();
    let is_ours = first.is_some_and(|first| said(first, "tenant_id") == Ok(tenant));
    if !is_ours || seller_of(&events) != Some(seller) {
        return Err(Stop::told(NOT_FOUND));
    }
    if has_gap(&events) {
        return Err(StoreError::History.into());
    }
    Ok(events)
}

/// One attempt at a change: whose it is, of which shipment, and by which key.
struct Maker<'a> {
    db: &'a Pool,
    tenant: &'a str,
    seller: &'a str,
    shipment: &'a str,
    attempt: String,
    commits: Commits,
}

impl<'a> Maker<'a> {
    fn new(
        db: &'a Pool,
        context: &'a Context,
        shipment: &'a str,
        key: &str,
        commits: Commits,
    ) -> Self {
        let tenant = context.tenant_id.as_str();
        let seller = context.for_account_id.as_str();
        Self {
            db,
            tenant,
            seller,
            shipment,
            attempt: attempt_stream(tenant, seller, key),
            commits,
        }
    }

    /// The version the shipment has with the change.
    async fn make(&self, command: &Command, context: &Context) -> Result<Value, Stop> {
        if matches!(command, Command::Dispatch | Command::Cancel) {
            self.own().await?;
            // These two need its page, whatever they came to before.
            self.is_reviewed().await?;
        }
        for _ in 0..TRIES {
            if let Some(version) = self.attempt(command, context).await? {
                return Ok(version);
            }
        }
        Err(StoreError::Conflict.into())
    }

    /// `loadSellerShipment`
    async fn own(&self) -> Result<(i64, Parcel), Stop> {
        let events = history(self.db, self.shipment, [self.tenant, self.seller]).await?;
        let parcel = Parcel::of(&events)?;
        if !are_of(&events, self.tenant) {
            return Err(Stop::told(POISONED));
        }
        Ok((events.len() as i64, parcel))
    }

    /// Whether the payment for the shipment is being reviewed. Its page must have the shipment.
    async fn is_reviewed(&self) -> Result<bool, Stop> {
        let binds = [self.shipment, self.seller].map(Bind::Text);
        let rows = all(self.db, PAGE, &binds).await?;
        let page = rows.first().ok_or(Stop::told(NOT_FOUND))?;
        Ok(page.get("is_reviewed") == Some(&true.into()))
    }

    /// Decides once. None where another writer was first.
    async fn attempt(&self, command: &Command, context: &Context) -> Result<Option<Value>, Stop> {
        let (version, parcel) = self.own().await?;
        let (kind, done) = command.names();
        let (target, hash) = (command.target(), self.hash(command));
        let earlier = stored(self.db, &self.attempt).await?;
        if has_gap(&earlier) {
            return Err(StoreError::History.into());
        }
        if !earlier.is_empty() {
            let is_one = earlier.len() == 1
                && are_of(&earlier, self.tenant)
                && said(&earlier[0], "event_type").is_ok_and(|kind| CLOSED.contains(&kind));
            if !is_one {
                return Err(Stop::told(POISONED));
            }
            let receipt = payload(&earlier[0]);
            return replayed(receipt, kind, self.shipment, target, &hash).map(Some);
        }
        // What is refused here leaves no receipt, so the same key may be tried again.
        if command.goes_on() {
            is_free(self.db, parcel.held_order()).await?;
        }
        match command {
            Command::Dispatch if self.is_reviewed().await? => {
                return Err(Stop::told(UNDER_REVIEW));
            }
            Command::Cancel => may_cancel(&parcel)?,
            _ => {}
        }

        let (event, class, reason) = match parcel.decide(command, &now()) {
            Ok(Some(event)) => (Some(event), "succeeded", "applied"),
            Ok(None) => (None, "unchanged", "already-equivalent"),
            Err(Refusal::Rule(words)) => (None, "failed-safe", Refusal::reason(words)),
            Err(Refusal::Busy) => return Err(Stop::told(BUSY)),
        };
        let events: Vec<NewEvent> = event.into_iter().collect();
        let version_now = version + events.len() as i64;
        let status = if class == "succeeded" { done } else { class };
        let receipt = NewEvent {
            kind: CLOSED[1],
            payload: json!({
                "schemaVersion": 1,
                "receiptKind": "fulfillment-attempt",
                "commandKind": kind,
                "subjectKind": "shipment",
                "subjectId": self.shipment,
                "target": target,
                "requestHash": hash,
                "resultClass": class,
                "reason": reason,
                "subjectVersion": version_now,
                "response": {
                    "shipmentId": self.shipment,
                    "version": version_now,
                    "status": status,
                },
            }),
            metadata: Value::Null,
        };
        let appends = [
            Append {
                stream: &stream(self.shipment),
                expected: Expected::Version(version),
                context,
                events: &events,
            },
            Append {
                stream: &self.attempt,
                expected: Expected::Version(0),
                context,
                events: &[receipt],
            },
        ];
        let stored = append_all(&mut self.db.session().await?, &appends).await;
        let stored = match stored {
            Ok(stored) => stored,
            Err(StoreError::Conflict) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        // No projection reads the attempt's own stream, so nobody waits for it.
        if let Some(stored) = stored.first() {
            self.commits.record(NAME, stored);
        }
        if class == "failed-safe" {
            return Err(Stop::refused(reason));
        }
        Ok(Some(version_now.into()))
    }

    /// `fulfillmentMutationRequestHash`
    fn hash(&self, command: &Command) -> String {
        let mut asked = json!({
            "schemaVersion": 1,
            "commandKind": command.names().0,
            "tenantId": self.tenant,
            "sellerAccountId": self.seller,
            "shipmentId": self.shipment,
            "target": command.target(),
        });
        if let (Some(asked), Value::Object(own)) = (asked.as_object_mut(), command.request()) {
            asked.extend(own);
        }
        hex(js::identity(&asked))
    }
}

/// `assertShipmentCanBeCancelled`. A seller cancels only what the order's cancellation left to them.
fn may_cancel(parcel: &Parcel) -> Result<(), Stop> {
    let status = parcel.status().ok_or(Stop::told(NOT_FOUND))?;
    if parcel.is_held() {
        return Err(Stop::told(BUSY));
    }
    let why = match status {
        "cancelled" => "it's already cancelled",
        "delivered" => "it was already delivered",
        "returned" => "it was already returned",
        "dispatched" => "it already shipped",
        "exception" => "a problem with it was reported",
        "label-attached" => "it already has a label",
        _ if !parcel.is_called_off() => "its order hasn't been cancelled",
        "packing" | "awaiting-label" => return Ok(()),
        _ => "packing hasn't started",
    };
    let words = format!("This shipment can't be cancelled because {why}.");
    Err(Stop::Told(words.into()))
}

/// `parseAttemptReceipt`: what an attempt with this key came to before, if it asked for the same.
fn replayed(
    receipt: &Value,
    kind: &str,
    shipment: &str,
    target: Option<&str>,
    hash: &str,
) -> Result<Value, Stop> {
    let is_as_before = receipt["receiptKind"] == "shipment-attempt";
    let (subject, version) = if is_as_before {
        (&receipt["shipmentId"], &receipt["shipmentVersion"])
    } else {
        (&receipt["subjectId"], &receipt["subjectVersion"])
    };
    let class = receipt["resultClass"].as_str().unwrap_or_default();
    let response = &receipt["response"];
    let is_same = receipt["schemaVersion"].as_f64() == Some(1.0)
        && (is_as_before
            || (receipt["receiptKind"] == "fulfillment-attempt"
                && receipt["subjectKind"] == "shipment"))
        && receipt["commandKind"] == kind
        && subject == shipment
        && receipt.get("target") == Some(&target.into())
        && receipt["requestHash"] == hash
        && ["succeeded", "unchanged", "failed-safe"].contains(&class)
        && response["shipmentId"] == shipment
        && js::stringify(&response["version"]) == js::stringify(version);
    if !is_same {
        return Err(Stop::told(CONFLICTING));
    }
    if class == "failed-safe" {
        let reason = coerce::string(receipt.get("reason").unwrap_or(&Value::Null));
        return Err(Stop::refused(&reason.unwrap_or_default()));
    }
    Ok(version.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LINE: &str = "spl_1";

    fn asked(step: Step, body: &Value) -> Option<Command> {
        command(step, LINE, body)
    }

    #[test]
    fn a_body_is_read_as_the_typescript_reads_it() {
        let empty = Ok(Some(json!({})));
        for step in [Step::Line, Step::Return] {
            for none in ["", "{", "confirmed=true", "[1,]"] {
                assert_eq!(read(step, none.as_bytes()), empty, "{none}");
            }
        }
        for step in [Step::Pack, Step::Except] {
            assert!(read(step, b"").is_err());
            assert!(read(step, b"{").is_err());
        }
        for step in [Step::Line, Step::Return, Step::Pack, Step::Except] {
            // JavaScript reads these, so they are neither broken nor taken for an empty object.
            for odd in [r#"{"a":"\ud800"}"#, r#"{"confirmedQuantity":1e999}"#] {
                assert_eq!(read(step, odd.as_bytes()), Ok(None), "{odd}");
            }
        }
        assert!(read(Step::Line, b"null").is_err());
        assert_eq!(read(Step::Return, b"null"), Ok(Some(Value::Null)));
        for step in [Step::Return, Step::Pack, Step::Except] {
            assert_eq!(asked(step, &Value::Null), None);
        }
    }

    #[test]
    fn a_command_is_what_the_fields_of_a_body_say() {
        let line = || LINE.to_owned();
        let throws = json!({ "toString": 1 });
        for (body, told) in [
            (json!({}), Some(Command::Unconfirm(line()))),
            (json!("confirmed"), Some(Command::Unconfirm(line()))),
            (json!({ "confirmed": true }), Some(Command::Confirm(line()))),
            (
                json!({ "confirmed": "true" }),
                Some(Command::Confirm(line())),
            ),
            (json!({ "confirmed": 1 }), Some(Command::Unconfirm(line()))),
            (
                json!({ "confirmed": true, "confirmedQuantity": null }),
                Some(Command::SetQuantity(line(), 0.0)),
            ),
            (
                json!({ "confirmedQuantity": " 2 " }),
                Some(Command::SetQuantity(line(), 2.0)),
            ),
            (json!({ "confirmedQuantity": throws }), None),
        ] {
            assert_eq!(asked(Step::Line, &body), told, "{body}");
        }
        for (body, told) in [
            (json!({}), Some(1.0)),
            (json!([]), Some(1.0)),
            (json!({ "packageCount": null }), Some(1.0)),
            (json!({ "packageCount": "" }), Some(0.0)),
            (json!({ "packageCount": [3] }), Some(3.0)),
            (json!({ "packageCount": throws }), None),
        ] {
            assert_eq!(asked(Step::Pack, &body), told.map(Command::Pack), "{body}");
        }
        let except = |kind: &str, notes: Option<&str>| Command::Except {
            kind: kind.into(),
            notes: notes.map(str::to_owned),
        };
        for (body, told) in [
            (json!({}), Some(except("other", None))),
            (
                json!({ "exceptionType": 1, "notes": 1 }),
                Some(except("1", None)),
            ),
            (
                json!({ "exceptionType": "", "notes": " x" }),
                Some(except("", Some(" x"))),
            ),
            (json!({ "exceptionType": throws }), None),
        ] {
            assert_eq!(asked(Step::Except, &body), told, "{body}");
        }
        for (body, told) in [
            (json!({}), None),
            (json!({ "reason": 1 }), None),
            (json!({ "reason": "" }), Some("")),
        ] {
            let told = Command::Return(told.map(str::to_owned));
            assert_eq!(asked(Step::Return, &body), Some(told), "{body}");
        }
    }

    /// The values are `fulfillmentMutationRequestHash`'s for the same input.
    #[test]
    fn a_request_is_kept_as_its_hash() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: std::time::Duration::ZERO,
            wait: std::time::Duration::ZERO,
            idle_transaction: None,
        };
        let db = Pool::new("postgresql://nowhere.invalid/none", limits);
        let maker = Maker {
            db: &db,
            tenant: "tnt_1",
            seller: "acc_1",
            shipment: "shp_1",
            attempt: String::new(),
            commits: Commits::default(),
        };
        for (command, hash) in [
            (
                Command::Start,
                "2bffc4d70bfb1ca067498e06cb8f8cc25771c63898dfa3a347c751a4494738c0",
            ),
            (
                Command::SetQuantity(LINE.into(), 2.0),
                "de0cbf0809d7a7caf376c93a1a11ea8e7bcec2ae96bc28e4849f175526f0473b",
            ),
            (
                Command::Pack(f64::NAN),
                "464b214eaf43ea9d78b9be4ede43032eca852e726d69f24293d808deba74f68d",
            ),
            (
                Command::Pack(1.5),
                "02143b44eb8193003676cbc3167732c7dd5bc8b742c0ad1f08d62f16b83f5e20",
            ),
            (
                Command::Return(None),
                "f4cd4c1af335188bc3da909169d89848c4d0fcff48524e78f106a437d8065602",
            ),
            (
                Command::Except {
                    kind: "other".into(),
                    notes: Some(" a\n".into()),
                },
                "c42ec887823e869ebc4f7bbc0dbaf35152fb78977bddb9b15de3a8bd74675a30",
            ),
        ] {
            assert_eq!(maker.hash(&command), hash, "{command:?}");
        }
    }

    #[test]
    fn a_receipt_answers_only_the_same_request() {
        let new = json!({
            "schemaVersion": 1,
            "receiptKind": "fulfillment-attempt",
            "commandKind": "confirm-packing-line",
            "subjectKind": "shipment",
            "subjectId": "shp_1",
            "target": LINE,
            "requestHash": "hash",
            "resultClass": "succeeded",
            "reason": "applied",
            "subjectVersion": 3,
            "response": { "shipmentId": "shp_1", "version": 3, "status": "confirmed" },
        });
        let mut old = new.clone();
        old["receiptKind"] = "shipment-attempt".into();
        for (is, was) in [
            ("subjectId", "shipmentId"),
            ("subjectVersion", "shipmentVersion"),
        ] {
            old[was] = old[is].clone();
            old.as_object_mut().unwrap().remove(is);
        }
        old.as_object_mut().unwrap().remove("subjectKind");
        let told = |receipt: &Value| {
            replayed(receipt, "confirm-packing-line", "shp_1", Some(LINE), "hash")
        };
        for receipt in [&new, &old] {
            assert_eq!(told(receipt), Ok(json!(3)));
            for (field, value) in [
                ("schemaVersion", json!(2)),
                ("receiptKind", json!("other")),
                ("commandKind", json!("unconfirm-packing-line")),
                ("target", Value::Null),
                ("requestHash", json!("other")),
                ("resultClass", json!("other")),
                ("response", json!({ "shipmentId": "shp_1", "version": 4 })),
                ("response", json!({ "shipmentId": "shp_2", "version": 3 })),
            ] {
                let mut receipt = receipt.clone();
                receipt[field] = value;
                assert_eq!(told(&receipt), Err(Stop::told(CONFLICTING)), "{field}");
            }
            let mut refused = receipt.clone();
            refused["resultClass"] = "failed-safe".into();
            refused["reason"] = "closed-state".into();
            assert_eq!(told(&refused), Err(Stop::refused("closed-state")));
        }
        let mut another = new.clone();
        another["subjectKind"] = "return-shipment".into();
        assert_eq!(told(&another), Err(Stop::told(CONFLICTING)));
    }

    #[test]
    fn an_answer_says_what_was_done() {
        let of = |command: Command| told("shp_1", &command, 3.into()).body;
        assert_eq!(
            of(Command::Return(None)),
            json!({ "id": "shp_1", "version": 3, "status": "return-recorded" })
        );
        assert_eq!(
            of(Command::Pack(1.0)),
            json!({ "id": "shp_1", "version": 3, "status": "packed" })
        );
        assert_eq!(
            of(Command::Unconfirm(LINE.into())),
            json!({ "id": "shp_1", "lineId": LINE, "version": 3, "confirmed": false })
        );
        assert_eq!(
            of(Command::SetQuantity(LINE.into(), 2.0)),
            json!({ "id": "shp_1", "lineId": LINE, "version": 3, "confirmedQuantity": 2 })
        );
    }
}

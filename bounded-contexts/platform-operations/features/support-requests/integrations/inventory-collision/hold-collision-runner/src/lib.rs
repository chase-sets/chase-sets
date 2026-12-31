//! The leased passes of Platform Operations' hold collision reaction, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. A reservation Inventory released to honor an
//! offline sale opens a support case the seller cannot fulfill, records the
//! seller's attestation on it and resolves it by cancelling the order. Each of
//! the three commands reads the case's stream, folds it and decides as
//! `decideSupportRequest` does, and what it decides is appended. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const RELEASED: &str = "inventory.reservation.released";
pub const EVENT_TYPES: [&str; 1] = [RELEASED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

const OPENED: &str = "support.support-request.opened";
const LINES_RECORDED: &str = "support.support-request.affected-line-items-recorded";
const EVIDENCE_SUBMITTED: &str = "support.support-request.evidence-submitted";
const RESOLVED: &str = "support.support-request.resolved";
/// The case events that change nothing these commands read. A remedy needs a
/// refund resolution, which a case these commands accept does not have.
const QUIET: [&str; 17] = [
    "support.support-request.response-reminder-emitted",
    "support.support-request.review-reminder-emitted",
    "support.support-request.return-delivered",
    "support.support-request.return-condition-disputed",
    "support.support-request.return-decided",
    "support.support-request.return-refund-released",
    "support.support-request.remedy-proposed",
    "support.support-request.remedy-approved",
    "support.support-request.remedy-effect-retry-requested",
    "support.support-request.remedy-correction-requested",
    "support.support-request.remedy-authorized.v1",
    "support.support-request.platform-coverage-requested.v1",
    "support.support-request.remedy-effect-recorded",
    "support.support-request.remedy-effect-waived",
    "support.support-request.refund-released.v1",
    "support.support-request.remedy-completed.v1",
    "support.support-request.participant-attempt-recorded",
];
const CSAT_OUTCOME: &str = "platform-operations.csat-outcome-fact.v1";

const SELLER_ATTESTATION: &str = "seller-attestation";
const READY: &str = "ready-for-support";
/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX_CENTS: u64 = 999_999_999_999;
const HOUR_MS: i64 = 3_600_000;
/// `AUTO_CLOSE_DAYS_AFTER_RESOLUTION`.
const AUTO_CLOSE_DAYS: i64 = 7;

pub const REPLAY: Replay = Replay {
    subscription: "platform-operations.support-inventory-hold-collision",
    projection: "support-inventory-hold-collision",
    source: "inventory",
    target: "platform-operations",
    version: 1,
    revision: 1,
    checkpoint: "support-inventory-hold-collision:inventory:v1",
    lease: "projection-group:platform-operations.support-inventory-hold-collision",
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "support hold collision rejected",
    interrupted: "support hold collision transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not evaluate: a time outside the ISO forms
    /// or not text, an id that is not text, a quantity given as text, or a case
    /// event in a shape no command writes.
    Shape,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// Whether a stored value is this text.
fn is(value: Option<&Value>, text: &str) -> bool {
    value.and_then(Value::as_str) == Some(text)
}

/// JavaScript's falsy values among parsed JSON.
fn falsy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => true,
        Some(Value::Number(n)) => n.as_f64() == Some(0.0),
        Some(Value::String(s)) => s.is_empty(),
        Some(_) => false,
    }
}

/// `normalizeRequiredText`: a value that is not text has no `trim`.
fn required(value: Option<&Value>) -> Result<&str, Stop> {
    match value.and_then(Value::as_str).map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text),
    }
}

/// `normalizeOptionalText`.
fn optional(value: Option<&Value>) -> Result<Option<&str>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(js::trim(text)).filter(|text| !text.is_empty())),
        Some(_) => Err(Stop::Poison),
    }
}

/// `Date.parse` of a text that must be a time.
fn millis(text: &str) -> Result<i64, Stop> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

/// `moneyToCents` of a stored amount.
fn cents(value: Option<&Value>) -> Result<u64, Stop> {
    let text = js::trim(value.and_then(Value::as_str).ok_or(Stop::Poison)?);
    let (whole, part) = text.split_once('.').unwrap_or((text, "00"));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return Err(Stop::Poison);
    }
    // A number that does not fit is beyond the largest amount.
    format!("{whole}{part:0<2}")
        .parse()
        .ok()
        .filter(|cents| *cents <= MAX_CENTS)
        .ok_or(Stop::Poison)
}

/// `centsToMoneyAmount`.
fn amount(cents: u64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// `normalizeCurrencyCode`.
fn currency(value: Option<&Value>) -> Result<String, Stop> {
    let text = value.and_then(Value::as_str).ok_or(Stop::Poison)?;
    let code = js::trim(text).to_lowercase();
    if code.len() == 3 && code.bytes().all(|b| b.is_ascii_lowercase()) {
        Ok(code)
    } else {
        Err(Stop::Poison)
    }
}

/// `deterministicSupportId`.
fn support_id(prefix: &str, reference: &str) -> String {
    let digest = Sha256::digest(reference);
    let hex: String = digest.iter().take(13).map(|b| format!("{b:02x}")).collect();
    format!("{prefix}_{hex}")
}

/// A release that displaced an order's reservation.
#[derive(Debug)]
pub struct Release<'a> {
    data: &'a Map<String, Value>,
    /// `normalizeOrderId` of its order.
    pub order: &'a str,
}

/// The release a fact asks this reaction to act on, None for a fact it skips.
pub fn release(row: &Fact) -> Result<Option<Release<'_>>, Stop> {
    if row.kind != RELEASED {
        return Ok(None);
    }
    let Value::Object(data) = &row.payload else {
        return Err(Stop::Data);
    };
    if !is(data.get("releaseReason"), "hold-collision") {
        return Ok(None);
    }
    let order = required(data.get("orderId"))?;
    if !order.starts_with("ord_") {
        return Err(Stop::Poison);
    }
    Ok(Some(Release { data, order }))
}

/// Platform Operations' own page of the order: `getOrderSource`.
#[derive(Clone, Debug)]
pub struct Order {
    pub id: String,
    pub buyer: String,
    pub seller: String,
    pub total: String,
    pub delivered: Option<String>,
    pub return_context: Value,
    pub lines: Value,
}

impl<'a> Release<'a> {
    /// Only the order's own seller may open its case.
    pub fn sold_by(&self, order: &Order) -> Result<(), Stop> {
        if is(self.data.get("sellerAccountId"), &order.seller) {
            Ok(())
        } else {
            Err(Stop::Poison)
        }
    }

    /// The case this release is about. Its ids are the release's own, so a
    /// repeated release finds it.
    pub fn collision(&self, order: &'a Order, review_hours: i64) -> Result<Collision<'a>, Stop> {
        let text = |name: &str| {
            self.data
                .get(name)
                .and_then(Value::as_str)
                .ok_or(Stop::Shape)
        };
        let reservation = text("reservationRequestId")?;
        let hold = text("holdId")?;
        let reference = format!("{RELEASED}:{reservation}");
        Ok(Collision {
            order,
            review_hours,
            released: self.data.get("releasedAt"),
            request: support_id("sup", &reference),
            evidence: support_id("sev", &reference),
            summary: format!(
                "Authorized Honor Offline released inventory reservation {reservation} (hold {hold}); the seller cannot fulfill this order."
            ),
        })
    }
}

/// What the three commands of `openAutomatedSellerCannotFulfillRequest` share.
#[derive(Debug)]
pub struct Collision<'a> {
    order: &'a Order,
    review_hours: i64,
    released: Option<&'a Value>,
    request: String,
    evidence: String,
    summary: String,
}

/// One of the commands: what it decides over the case as it stands.
pub type Command = fn(&Collision<'_>, Option<&Case>) -> Result<Vec<Decision>, Stop>;
/// The commands in the incumbent's order, each over what the last one left.
pub const COMMANDS: [Command; 3] = [
    |collision, case| collision.open(case),
    |collision, case| collision.attest(case),
    |collision, case| collision.resolve(case),
];

impl Collision<'_> {
    pub fn stream(&self) -> String {
        format!("support.support-request-{}", self.request)
    }

    /// The release's time as it is stored, and its `Date.parse`.
    fn released(&self) -> Result<(&str, i64), Stop> {
        match self.released {
            // `Date.parse(undefined)` and `Date.parse(null)` are NaN.
            None | Some(Value::Null) => Err(Stop::Poison),
            Some(Value::String(text)) => Ok((text, millis(text)?)),
            Some(_) => Err(Stop::Shape),
        }
    }

    /// `OpenSupportRequest`.
    fn open(&self, case: Option<&Case>) -> Result<Vec<Decision>, Stop> {
        let Order {
            id, buyer, seller, ..
        } = self.order;
        let mut opened = json!({
            "supportRequestId": self.request,
            "orderId": id,
            "buyerAccountId": buyer,
            "sellerAccountId": seller,
            "flowType": policy::FLOW,
            "openedByAccountId": seller,
            "openedByRole": "seller",
        });
        if let Some(case) = case {
            let named = opened.as_object().into_iter().flatten();
            let same = named
                .into_iter()
                .all(|(name, value)| case.opened.get(name) == Some(value))
                && case.opened.get("openedAt") == self.released;
            return if same { Ok(vec![]) } else { Err(Stop::Poison) };
        }
        let (at, ms) = self.released()?;
        let delivered = self.order.delivered.as_deref();
        if let Some(delivered) = delivered {
            millis(delivered)?;
        }
        let total = cents(Some(&json!(self.order.total)))?;
        let due = time::iso(ms + self.review_hours * HOUR_MS).ok_or(Stop::Shape)?;
        let rest = json!({
            "orderTotalAmount": amount(total),
            "status": READY,
            "priority": "urgent",
            "openedAt": at,
            "deliveredAt": delivered,
            "postDeliveryOpenWindowDays": null,
            "sellerResponseDueAt": null,
            "supportReviewDueAt": due,
            "sellerConditionAttestationDueAt": null,
            "orderReturnContext": return_context(&self.order.return_context)?,
            "returnInvestigation": null,
            "checklist": [{
                "key": "seller-cannot-fulfill",
                "label": "Seller confirms the order cannot be fulfilled.",
                "ownerRole": "seller",
                "evidenceTypes": [SELLER_ATTESTATION],
                "required": true,
                "satisfiedAt": null,
            }],
        });
        for (name, value) in rest.as_object().into_iter().flatten() {
            opened[name] = value.clone();
        }
        let mut decided = vec![Decision {
            kind: OPENED,
            payload: opened,
        }];
        let lines = affected_lines(&self.order.lines)?;
        if !lines.is_empty() {
            decided.push(Decision {
                kind: LINES_RECORDED,
                payload: json!({ "supportRequestId": self.request, "affectedLineItems": lines }),
            });
        }
        Ok(decided)
    }

    /// `SubmitSupportEvidence` of the seller's attestation.
    fn attest(&self, case: Option<&Case>) -> Result<Vec<Decision>, Stop> {
        let case = case.ok_or(Stop::Poison)?;
        let (at, _) = self.released()?;
        let evidence = json!({
            "evidenceId": self.evidence,
            "submittedByAccountId": self.order.seller,
            "submittedByRole": "seller",
            "evidenceType": SELLER_ATTESTATION,
            "summary": self.summary,
            "occurredAt": at,
            "submittedAt": at,
            "attachments": [],
        });
        let mut held = case.evidence.iter();
        if let Some(held) = held.find(|held| is(held.get("evidenceId"), &self.evidence)) {
            let mut given = evidence.as_object().into_iter().flatten();
            let same = given.all(|(name, value)| held.get(name) == Some(value));
            return if same { Ok(vec![]) } else { Err(Stop::Poison) };
        }
        if ["resolved", "closed", "cancelled"]
            .iter()
            .any(|status| case.is(status))
        {
            return Err(Stop::Poison);
        }
        let checklist = case.satisfied(at)?;
        let mut payload = json!({
            "supportRequestId": self.request,
            "evidence": evidence,
            "status": case.after_evidence(&checklist),
            "priority": case.priority.clone().filter(|v| !v.is_null()).unwrap_or(json!("normal")),
            "updatedChecklist": checklist,
        });
        // JSON omits a member the case never had.
        for (name, value) in [
            ("sellerConditionAttestationDueAt", &case.attestation_due),
            ("returnInvestigation", &case.investigation),
        ] {
            if let Some(value) = value {
                payload[name] = value.clone();
            }
        }
        Ok(vec![Decision {
            kind: EVIDENCE_SUBMITTED,
            payload,
        }])
    }

    /// `ResolveSupportRequest` to cancel the order, which refunds nothing here.
    fn resolve(&self, case: Option<&Case>) -> Result<Vec<Decision>, Stop> {
        let case = case.ok_or(Stop::Poison)?;
        if case.is("closed") || case.is("cancelled") || case.escalated {
            return Err(Stop::Poison);
        }
        let (at, ms) = self.released()?;
        let resolution = json!({
            "resolutionType": "cancel-order",
            "summary": "Automatically cancelled because an authorized Honor Offline decision released the order reservation.",
            "refundAmount": null,
            "resolvedByAccountId": null,
            "resolvedByRole": null,
            "resolvedAt": at,
            "responsibility": "seller",
            "evidenceBasis": { "type": "deterministic-policy", "reference": "inventory.honor-offline.v1" },
            "responsibilityReasonCode": "seller-cannot-fulfill.seller-unable-to-fulfill",
        });
        if case.is("resolved") {
            // A resolution stored without its responsibility is read as a
            // legacy one, which is never this one. The amount of one that stands
            // is its own, and its lines are not added up again.
            let mut given = resolution.as_object().into_iter().flatten();
            let same = given.all(|(name, value)| {
                name == "refundAmount" || case.resolution.get(name) == Some(value)
            });
            return if same { Ok(vec![]) } else { Err(Stop::Poison) };
        }
        case.lines_sum()?;
        let closes = time::iso(time::add_days(ms, AUTO_CLOSE_DAYS)).ok_or(Stop::Shape)?;
        Ok(vec![Decision {
            kind: RESOLVED,
            payload: json!({
                "supportRequestId": self.request,
                "orderId": self.order.id,
                "buyerAccountId": self.order.buyer,
                "sellerAccountId": self.order.seller,
                "flowType": policy::FLOW,
                "resolution": resolution,
                "autoCloseDueAt": closes,
            }),
        }])
    }
}

/// `normalizeOrderReturnContext`.
pub fn return_context(stored: &Value) -> Result<Vec<Value>, Stop> {
    match stored {
        Value::Null => Ok(vec![]),
        Value::Array(lines) => lines.iter().map(return_line).collect(),
        // Nothing else has a `map`.
        _ => Err(Stop::Poison),
    }
}

fn return_line(line: &Value) -> Result<Value, Stop> {
    let quantity = match line.get("quantity") {
        Some(Value::String(_) | Value::Array(_)) => return Err(Stop::Shape),
        // `Number` is NaN, which JSON writes as null.
        None | Some(Value::Object(_)) => Value::Null,
        // `Number` is 0 or 1.
        Some(Value::Null | Value::Bool(_)) => json!(1),
        Some(Value::Number(n)) => json!(n.as_f64().ok_or(Stop::Shape)?.trunc().max(1.0)),
    };
    let card = line.get("gradedCard");
    let graded = if falsy(card) {
        Value::Null
    } else {
        let member = |name: &str| card.and_then(|card| card.get(name));
        json!({
            "gradingCompany": required(member("gradingCompany"))?,
            "grade": required(member("grade"))?,
            "certificationNumber": optional(member("certificationNumber"))?,
        })
    };
    Ok(json!({
        "lineId": required(line.get("lineId"))?,
        "listingId": required(line.get("listingId"))?,
        "itemTitle": required(line.get("itemTitle"))?,
        "productSummary": optional(line.get("productSummary"))?,
        "quantity": quantity,
        "gradedCard": graded,
    }))
}

/// `normalizeAffectedLineItemAmounts` of the lines the order's page lists.
pub fn affected_lines(stored: &Value) -> Result<Vec<Value>, Stop> {
    let mut lines: Vec<Value> = Vec::new();
    for line in stored.as_array().ok_or(Stop::Shape)? {
        let id = required(line.get("lineId"))?;
        let cents = cents(line.get("amount"))?;
        let currency = currency(line.get("currencyCode"))?;
        if lines.iter().any(|line| is(line.get("lineId"), id)) {
            return Err(Stop::Poison);
        }
        lines.push(json!({ "lineId": id, "amount": amount(cents), "currencyCode": currency }));
    }
    Ok(lines)
}

/// What the commands read of a folded support case.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Case {
    opened: Map<String, Value>,
    status: Option<Value>,
    priority: Option<Value>,
    attestation_due: Option<Value>,
    investigation: Option<Value>,
    checklist: Option<Value>,
    lines: Option<Value>,
    evidence: Vec<Value>,
    escalated: bool,
    resolution: Value,
}

impl Case {
    fn is(&self, status: &str) -> bool {
        is(self.status.as_ref(), status)
    }

    /// `satisfyChecklist` by the seller's attestation.
    fn satisfied(&self, at: &str) -> Result<Vec<Value>, Stop> {
        let list = |value: Option<&Value>| value.and_then(Value::as_array).cloned();
        let mut items = list(self.checklist.as_ref()).ok_or(Stop::Shape)?;
        for item in &mut items {
            if item.is_null() {
                return Err(Stop::Shape);
            }
            if item.get("satisfiedAt") != Some(&Value::Null) {
                continue;
            }
            let types = list(item.get("evidenceTypes")).ok_or(Stop::Shape)?;
            if types.contains(&json!(SELLER_ATTESTATION)) {
                item["satisfiedAt"] = json!(at);
            }
        }
        Ok(items)
    }

    /// `inferStatusAfterEvidence` of a case that is not over.
    fn after_evidence(&self, checklist: &[Value]) -> Value {
        let awaited = |item: &Value| {
            is(item.get("ownerRole"), "buyer")
                && !falsy(item.get("required"))
                && item.get("satisfiedAt") == Some(&Value::Null)
        };
        if self.is("waiting-on-buyer") && !checklist.iter().any(awaited) {
            return json!(if falsy(self.opened.get("sellerResponseDueAt")) {
                READY
            } else {
                "waiting-on-seller"
            });
        }
        let held = self.status.clone().filter(|status| !status.is_null());
        held.unwrap_or(json!("open"))
    }

    /// `selectAffectedLineItems` of every line: distinct, in one currency and
    /// with a sum that is an amount.
    fn lines_sum(&self) -> Result<(), Stop> {
        let lines = self.lines.as_ref().and_then(Value::as_array);
        let lines = lines.ok_or(Stop::Shape)?;
        let mut sum = 0;
        for (at, line) in lines.iter().enumerate() {
            let same = |other: &Value| other.get("lineId") == line.get("lineId");
            if lines[..at].iter().any(same)
                || currency(line.get("currencyCode"))? != currency(lines[0].get("currencyCode"))?
            {
                return Err(Stop::Poison);
            }
            sum += cents(line.get("amount"))?;
        }
        if sum <= MAX_CENTS {
            Ok(())
        } else {
            Err(Stop::Poison)
        }
    }
}

/// `evolveSupportRequest`, for the members the commands read. None is a case
/// that is not opened: an opening starts it afresh, so nothing before one counts.
pub fn evolve(case: Option<Case>, kind: &str, payload: &Value) -> Result<Option<Case>, Stop> {
    // The store refuses to read a payload that is not an object.
    let data = payload.as_object().ok_or(Stop::Poison)?;
    let member = |name: &str| data.get(name).cloned();
    if kind == OPENED {
        if !data.get("supportRequestId").is_some_and(Value::is_string) {
            return Err(Stop::Shape);
        }
        return Ok(Some(Case {
            opened: data.clone(),
            status: member("status"),
            priority: member("priority"),
            attestation_due: member("sellerConditionAttestationDueAt"),
            investigation: member("returnInvestigation"),
            checklist: member("checklist"),
            lines: Some(json!([])),
            ..Case::default()
        }));
    }
    let object = |name: &str| member(name).filter(Value::is_object).ok_or(Stop::Shape);
    let opened = case.is_some();
    let mut case = case.unwrap_or_default();
    match kind {
        LINES_RECORDED => case.lines = member("affectedLineItems"),
        EVIDENCE_SUBMITTED => {
            case.status = member("status");
            case.priority = member("priority");
            case.attestation_due = member("sellerConditionAttestationDueAt");
            case.investigation = member("returnInvestigation");
            case.checklist = member("updatedChecklist");
            case.evidence.push(object("evidence")?);
        }
        "support.support-request.response-recorded" | "support.support-request.offer-declined" => {
            case.status = member("status");
        }
        "support.support-request.offer-accepted" => {
            case.status = member("status").filter(|v| !v.is_null()).or(case.status);
        }
        "support.support-request.escalated" => {
            case.status = Some(json!(READY));
            case.escalated = true;
        }
        RESOLVED => {
            case.status = Some(json!("resolved"));
            case.resolution = object("resolution")?;
        }
        "support.support-request.closed" => case.status = Some(json!("closed")),
        "support.support-request.cancelled" => case.status = Some(json!("cancelled")),
        CSAT_OUTCOME => {}
        kind if QUIET.contains(&kind) => {}
        _ => return Err(Stop::Poison),
    }
    Ok(opened.then_some(case))
}

/// A whole stream folded.
pub fn fold(history: &[Fact]) -> Result<Option<Case>, Stop> {
    history.iter().try_fold(None, |case, event| {
        evolve(case, &event.kind, &event.payload)
    })
}

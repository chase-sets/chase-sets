//! The leased passes of the two Settlement projections that command the
//! protection reserve, their replay-only recovery and the operator's
//! blocked-stream retry. No bootstrap, readiness or serving change. A platform
//! coverage request reserves the amount or records why it cannot, and a
//! recovered item's reported value is posted back to the settled coverage it
//! came from. Each command reads the currency's whole reserve stream, folds it
//! and decides as `decideProtectionCoverage` does. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const REQUESTED: &str = "support.support-request.platform-coverage-requested.v1";
pub const VALUE_REPORTED: &str = "inventory.recovered-item.value-reported.v1";
pub const RESERVE_TYPES: [&str; 1] = [REQUESTED];
pub const RECOVER_TYPES: [&str; 1] = [VALUE_REPORTED];
/// Neither projection writes a table. Their events are their whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const RESERVED: &str = "settlement.protection-coverage.reserved.v1";
pub const REJECTED: &str = "settlement.protection-coverage.rejected.v1";
const SETTLED: &str = "settlement.protection-coverage.settled.v1";
const RELEASED: &str = "settlement.protection-coverage.released.v1";
const EXPIRED: &str = "settlement.protection-coverage.expired.v1";
const RECOVERY_POSTED: &str = "settlement.protection-coverage.recovery-posted.v1";

const RECOVERY_TYPES: [&str; 5] = [
    "resale-proceeds",
    "liquidation-proceeds",
    "carrier-claim",
    "postage-refund",
    "disposition-cost",
];
/// What every JavaScript object inherits. The incumbent finds one of these for
/// an id it never recorded and throws on it.
const INHERITED: [&str; 12] = [
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

pub const RESERVE_REPLAY: Replay = Replay {
    subscription: "settlement.liability-allocation-reserve-projection",
    projection: "settlement-liability-allocation-reserve-projection",
    source: "platform-operations",
    target: "settlement",
    version: 1,
    revision: 1,
    checkpoint: "settlement-liability-allocation-reserve-projection:platform-operations:v1",
    lease: "projection-group:settlement.settlement-liability-allocation-reserve-projection",
    event_types: &RESERVE_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "settlement coverage reservation rejected",
    interrupted: "settlement coverage reservation transaction interrupted",
};
pub const RECOVER_REPLAY: Replay = Replay {
    subscription: "settlement.inventory-recovery-workflow",
    projection: "settlement-inventory-recovery-workflow",
    source: "inventory",
    checkpoint: "settlement-inventory-recovery-workflow:inventory:v1",
    lease: "projection-group:settlement.settlement-inventory-recovery-workflow",
    event_types: &RECOVER_TYPES,
    rejected: "settlement recovered value rejected",
    interrupted: "settlement recovered value transaction interrupted",
    ..RESERVE_REPLAY
};

/// The projection a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Reserve,
    Recover,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A value this port does not evaluate: a request's time outside the ISO
    /// forms, a recovered value without a time in text, or a reserve event whose
    /// id is not text.
    Shape,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// A coverage request as `normalizeSupportRequestPlatformCoverageRequestedV1`
/// leaves it.
#[derive(Debug, PartialEq)]
pub struct Asked {
    pub coverage: String,
    pub remedy: String,
    pub currency: String,
    amount: i64,
    /// The members both of its outcomes carry.
    envelope: Value,
}

/// The coverage a stored fact asks for, or `None` for another type.
pub fn asked(row: &Fact) -> Result<Option<Asked>, Stop> {
    let Some(data) = data(row, REQUESTED)? else {
        return Ok(None);
    };
    if data["factSchemaVersion"].as_f64() != Some(1.0) {
        return Err(Stop::Poison);
    }
    let currency = currency(&data["currencyCode"])?;
    let amount = amount(&data["requestedAmount"])?;
    if amount == 0 {
        return Err(Stop::Poison);
    }
    let coverage = text(&data["coverageId"])?;
    let remedy = text(&data["remedyId"])?;
    text(&data["reasonCode"])?;
    let envelope = json!({
        "factSchemaVersion": 1,
        "supportRequestId": text(&data["supportRequestId"])?,
        "remedyId": remedy,
        "idempotencyKey": text(&data["idempotencyKey"])?,
        "causationId": match &data["causationId"] {
            Value::Null => None,
            cause => Some(text(cause)?),
        },
        "policyVersion": text(&data["policyVersion"])?,
        "coverageId": coverage,
        "currencyCode": currency,
        // Last: a time this port cannot read hides no rejection.
        "occurredAt": moment(text(&data["occurredAt"])?)?,
    });
    Ok(Some(Asked {
        coverage: coverage.into(),
        remedy: remedy.into(),
        currency,
        amount,
        envelope,
    }))
}

/// The remedy whose recovered value a stored fact reports, or `None` for
/// another type. An id that is not text matches no coverage.
pub fn recovered(row: &Fact) -> Result<Option<&str>, Stop> {
    match data(row, VALUE_REPORTED)? {
        None => Ok(None),
        Some(data) => data["remedyId"].as_str().map(Some).ok_or(Stop::Poison),
    }
}

fn data<'a>(row: &'a Fact, kind: &str) -> Result<Option<&'a Value>, Stop> {
    match &row.payload {
        _ if row.kind != kind => Ok(None),
        data @ Value::Object(_) => Ok(Some(data)),
        _ => Err(Stop::Data),
    }
}

/// `protectionReserveStreamId` of a currency code as a fact gives it.
pub fn stream(code: &Value) -> Result<String, Stop> {
    Ok(format!("settlement.protection-reserve-{}", currency(code)?))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Status {
    Reserved,
    Settled,
    /// Released or expired, by that name.
    Ended(&'static str),
}

struct Reservation<'a> {
    support: &'a Value,
    remedy: &'a Value,
    currency: &'a Value,
    /// What `amount` was stored as.
    reserved: &'a Value,
    amount: i64,
    status: Status,
    /// The refund a settled reservation was consumed by.
    refund: &'a Value,
    policy: &'a Value,
}

/// A coverage's reservation as the reserve's events leave it.
#[derive(Debug, PartialEq)]
pub struct Held<'a> {
    /// The amount as it was stored.
    pub reserved: &'a str,
    pub status: &'static str,
    pub refund: Option<&'a str>,
    pub policy: &'a str,
}

/// A `SettleProtectionCoverage` command, its amounts in cents.
#[derive(Clone, Copy, Debug)]
pub struct Settle<'a> {
    pub coverage: &'a str,
    pub refund: &'a str,
    pub platform: i64,
    pub seller: i64,
    pub currency: &'a Value,
    pub policy: &'a str,
    pub causation: &'a str,
    pub at: &'a Value,
}

/// A currency's reserve as `evolveProtectionCoverage` leaves it, without the
/// totals only its metrics read.
#[derive(Default)]
pub struct Reserve<'a> {
    currency: Option<&'a Value>,
    outstanding: i64,
    consumed: i64,
    recovered: i64,
    reservations: HashMap<&'a str, Reservation<'a>>,
    recoveries: HashMap<&'a str, &'a Value>,
}

impl<'a> Reserve<'a> {
    pub fn fold(history: &'a [Fact]) -> Result<Self, Stop> {
        let events = history.iter();
        Self::of(events.map(|event| (event.kind.as_str(), &event.payload)))
    }

    /// The same of each event's type and payload.
    pub fn of(events: impl IntoIterator<Item = (&'a str, &'a Value)>) -> Result<Self, Stop> {
        let mut reserve = Self::default();
        for (kind, data) in events {
            let id = |name: &str| data[name].as_str().ok_or(Stop::Shape);
            match kind {
                RESERVED => {
                    let amount = signed(&data["reservedAmount"])?;
                    let currency = &data["currencyCode"];
                    reserve.currency.get_or_insert(currency);
                    reserve.outstanding = bounded(reserve.outstanding + amount)?;
                    let reservation = Reservation {
                        support: &data["supportRequestId"],
                        remedy: &data["remedyId"],
                        currency,
                        reserved: &data["reservedAmount"],
                        amount,
                        status: Status::Reserved,
                        refund: &Value::Null,
                        policy: &data["policyVersion"],
                    };
                    reserve.reservations.insert(id("coverageId")?, reservation);
                }
                REJECTED => {}
                kind @ (SETTLED | RELEASED | EXPIRED) => {
                    let Some(held) = reserve
                        .reservations
                        .get_mut(id("coverageId")?)
                        .filter(|held| held.status == Status::Reserved)
                    else {
                        continue;
                    };
                    reserve.outstanding = bounded(reserve.outstanding - held.amount)?;
                    held.status = Status::Ended(match kind {
                        EXPIRED => "expired",
                        _ => "released",
                    });
                    if kind == SETTLED {
                        let consumed = signed(&data["allocation"]["platformFundedAmount"])?;
                        reserve.consumed = bounded(reserve.consumed + consumed)?;
                        held.status = Status::Settled;
                        held.refund = &data["refundId"];
                    }
                }
                RECOVERY_POSTED => {
                    let net = signed(&data["netAmount"])?;
                    reserve.recovered = bounded(reserve.recovered + net)?;
                    reserve.recoveries.insert(id("recoveryId")?, data);
                }
                _ => return Err(Stop::Poison),
            }
        }
        Ok(reserve)
    }

    /// The reservation of a coverage, if one was made.
    pub fn held(&self, coverage: &str) -> Result<Option<Held<'a>>, Stop> {
        let Some(held) = known(&self.reservations, coverage)? else {
            return Ok(None);
        };
        let text = |value: &'a Value| value.as_str().ok_or(Stop::Shape);
        Ok(Some(Held {
            reserved: text(held.reserved)?,
            status: match held.status {
                Status::Reserved => "reserved",
                Status::Settled => "settled",
                Status::Ended(name) => name,
            },
            refund: match held.refund {
                Value::Null => None,
                refund => Some(text(refund)?),
            },
            policy: text(held.policy)?,
        }))
    }

    /// `decideReserve` against the funded amount as PostgreSQL renders it.
    /// `None` when the same terms were already reserved.
    pub fn reserve(&self, asked: &Asked, funded: &str) -> Result<Option<Decision>, Stop> {
        let decided = |kind, members: Value| {
            let mut payload = asked.envelope.clone();
            for (name, value) in members.as_object().into_iter().flatten() {
                payload[name] = value.clone();
            }
            Ok(Some(Decision { kind, payload }))
        };
        let amount = money(asked.amount);
        let rejected = |reason: &str| {
            decided(
                REJECTED,
                json!({ "requestedAmount": amount, "reasonCode": reason }),
            )
        };
        if let Some(held) = known(&self.reservations, &asked.coverage)? {
            let same = held.amount == asked.amount
                && *held.currency == asked.currency
                && *held.remedy == asked.remedy;
            return if same {
                Ok(None)
            } else {
                rejected("conflicting-terms")
            };
        }
        if self
            .currency
            .is_some_and(|currency| *currency != asked.currency)
        {
            return rejected("currency-mismatch");
        }
        let funded = unsigned(funded).ok_or(Stop::Poison)?;
        let unreserved = bounded(funded - self.outstanding)?;
        let available = bounded(bounded(unreserved - self.consumed)? + self.recovered)?;
        if asked.amount > available {
            return rejected("insufficient-reserve");
        }
        decided(RESERVED, json!({ "reservedAmount": amount }))
    }

    /// `decideSettle` for a completed refund. `None` when this refund already
    /// consumed the coverage.
    pub fn settle(&self, settle: &Settle<'_>) -> Result<Option<Decision>, Stop> {
        let held = known(&self.reservations, settle.coverage)?.ok_or(Stop::Poison)?;
        match held.status {
            Status::Settled if held.refund == settle.refund => return Ok(None),
            Status::Settled | Status::Ended(_) => return Err(Stop::Poison),
            Status::Reserved => {}
        }
        let currency = currency(settle.currency)?;
        let same = *held.currency == currency && held.amount == settle.platform;
        if !same || settle.platform <= 0 || !(0..=LIMIT).contains(&settle.seller) {
            return Err(Stop::Poison);
        }
        let funding = match settle.seller {
            0 => "platform-funded",
            _ => "split",
        };
        let payload = json!({
            "factSchemaVersion": 1,
            "supportRequestId": text(held.support)?,
            "remedyId": text(held.remedy)?,
            "idempotencyKey": filled(&format!("coverage-settle:{}", settle.coverage))?,
            "causationId": filled(settle.causation)?,
            "policyVersion": filled(settle.policy)?,
            "coverageId": filled(settle.coverage)?,
            "refundId": filled(settle.refund)?,
            "allocation": {
                "sellerFundedAmount": money(settle.seller),
                "platformFundedAmount": money(settle.platform),
                "currencyCode": currency,
                "fundingKind": funding,
            },
            "currencyCode": currency,
            "occurredAt": moment(text(settle.at)?)?,
        });
        Ok(Some(Decision {
            kind: SETTLED,
            payload,
        }))
    }

    /// `decideRecovery` for the reported value and the coverage its remedy's row
    /// names. `None` when the same value was already posted.
    pub fn recover(&self, row: &Fact, coverage: &str) -> Result<Option<Decision>, Stop> {
        let data = &row.payload;
        let (gross, cost) = (amount(&data["grossAmount"])?, amount(&data["costAmount"])?);
        if gross == 0 && cost == 0 {
            return Err(Stop::Poison);
        }
        let currency = currency(&data["currencyCode"])?;
        let kind = &data["recoveryType"];
        let id = data["recoveryId"].as_str().ok_or(Stop::Poison)?;
        if let Some(posted) = known(&self.recoveries, id)? {
            let same = posted["coverageId"] == coverage
                && posted["recoveryType"] == *kind
                && posted["grossAmount"] == money(gross)
                && posted["costAmount"] == money(cost)
                && posted["currencyCode"] == currency;
            return if same { Ok(None) } else { Err(Stop::Poison) };
        }
        let settled = known(&self.reservations, coverage)?.is_some_and(|held| {
            held.status == Status::Settled
                && *held.remedy == data["remedyId"]
                && *held.currency == currency
        });
        if !settled || !RECOVERY_TYPES.iter().any(|listed| kind == listed) {
            return Err(Stop::Poison);
        }
        let mut evidence = Vec::new();
        for reference in data["evidenceReferences"].as_array().ok_or(Stop::Poison)? {
            let reference = js::trim(reference.as_str().ok_or(Stop::Poison)?);
            if !reference.is_empty() && !evidence.contains(&reference) {
                evidence.push(reference);
            }
        }
        if evidence.is_empty() {
            return Err(Stop::Poison);
        }
        let payload = json!({
            "factSchemaVersion": 1,
            "recoveryId": text(&data["recoveryId"])?,
            "coverageId": coverage,
            "remedyId": data["remedyId"],
            "recoveredItemId": text(&data["recoveredItemId"])?,
            "returnShipmentId": text(&data["returnShipmentId"])?,
            "recoveryType": kind,
            "grossAmount": money(gross),
            "costAmount": money(cost),
            "netAmount": money(gross - cost),
            "currencyCode": currency,
            "policyVersion": text(&data["policyVersion"])?,
            "evidenceReferences": evidence,
            "causationId": row.id,
            "occurredAt": match data["recordedAt"].as_str() {
                // The incumbent stamps its own time, which this port leaves to it.
                None => return Err(Stop::Shape),
                Some(at) if time::parse(at) == Parsed::NaN => return Err(Stop::Poison),
                // Kept as it is. An operator may have written it in another form,
                // which Inventory's command put through `Date.parse` first.
                Some(at) => at,
            },
        });
        Ok(Some(Decision {
            kind: RECOVERY_POSTED,
            payload,
        }))
    }
}

/// A property of a record keyed by ids, which the incumbent keeps in an object.
fn known<'m, V>(record: &'m HashMap<&str, V>, id: &str) -> Result<Option<&'m V>, Stop> {
    match record.get(id) {
        None if INHERITED.contains(&id) => Err(Stop::Poison),
        found => Ok(found),
    }
}

/// Text that is not blank, trimmed.
fn text(value: &Value) -> Result<&str, Stop> {
    value.as_str().ok_or(Stop::Poison).and_then(filled)
}

fn filled(text: &str) -> Result<&str, Stop> {
    match js::trim(text) {
        "" => Err(Stop::Poison),
        text => Ok(text),
    }
}

/// A text `Date.parse` reads.
fn moment(text: &str) -> Result<&str, Stop> {
    match time::parse(text) {
        Parsed::Ms(_) => Ok(text),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

/// `normalizePlatformCoverageCurrencyCode`.
fn currency(value: &Value) -> Result<String, Stop> {
    let code = text(value)?.to_lowercase();
    if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_lowercase()) {
        Ok(code)
    } else {
        Err(Stop::Poison)
    }
}

/// `MONEY_AMOUNT_MAX_CENTS`.
const LIMIT: i64 = 999_999_999_999;

/// The cents of a sum, which the incumbent refuses beyond its limit.
fn bounded(cents: i64) -> Result<i64, Stop> {
    if cents.abs() <= LIMIT {
        Ok(cents)
    } else {
        Err(Stop::Poison)
    }
}

/// `moneyToCents` of a payload member.
fn amount(value: &Value) -> Result<i64, Stop> {
    value.as_str().and_then(unsigned).ok_or(Stop::Poison)
}

/// `signedMoneyToCents` of a payload member.
fn signed(value: &Value) -> Result<i64, Stop> {
    let text = js::trim(value.as_str().ok_or(Stop::Poison)?);
    match text.strip_prefix('-') {
        Some(digits) if !digits.starts_with(js::is_whitespace) => {
            unsigned(digits).map(|cents| -cents)
        }
        Some(_) => None,
        None => unsigned(text),
    }
    .ok_or(Stop::Poison)
}

/// `tryMoneyToCents`: whole units and up to two decimals.
fn unsigned(text: &str) -> Option<i64> {
    let text = js::trim(text);
    let (whole, part) = text.split_once('.').unwrap_or((text, "0"));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return None;
    }
    let part: i64 = format!("{part:0<2}").parse().ok()?;
    let cents = whole
        .parse::<i64>()
        .ok()?
        .checked_mul(100)?
        .checked_add(part)?;
    (cents <= LIMIT).then_some(cents)
}

/// `centsToSignedMoneyAmount`.
fn money(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    format!("{sign}{}.{:02}", cents.abs() / 100, cents.abs() % 100)
}

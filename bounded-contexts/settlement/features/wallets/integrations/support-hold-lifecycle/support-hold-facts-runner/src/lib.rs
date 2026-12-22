//! The leased Settlement support hold fact pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, readiness or serving
//! change. Each step of a support case becomes the incumbent's command on the
//! case's hold: the hold's stream is read, folded and decided as
//! `evolveSupportHoldLifecycle` and `decideSupportHoldLifecycle` do, and the
//! fact it decides is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "settlement.support-hold-lifecycle-projection";
pub const PROJECTION: &str = "settlement-support-hold-lifecycle-projection";
pub const CHECKPOINT: &str = "settlement-support-hold-lifecycle-projection:platform-operations:v1";
pub const LEASE: &str = "projection-group:settlement.settlement-support-hold-lifecycle-projection";
const REQUEST_OPENED: &str = "support.support-request.opened";
const REQUEST_RESOLVED: &str = "support.support-request.resolved";
const REQUEST_CLOSED: &str = "support.support-request.closed";
const REQUEST_CANCELLED: &str = "support.support-request.cancelled";
pub const EVENT_TYPES: [&str; 4] = [
    REQUEST_OPENED,
    REQUEST_RESOLVED,
    REQUEST_CLOSED,
    REQUEST_CANCELLED,
];
/// The projection writes no table. The facts it appends are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const PLACED: &str = "settlement.support-hold.placed.v1";
pub const RELEASED: &str = "settlement.support-hold.released.v1";
pub const CONSUMED: &str = "settlement.support-hold.consumed.v1";

/// `supportHoldRefundResolutionTypes`: these spend the hold on the refund.
const REFUNDS: [&str; 4] = [
    "full-refund",
    "partial-refund",
    "return-for-refund",
    "cancel-order",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "settlement",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "settlement support hold facts rejected",
    interrupted: "settlement support hold facts transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A time this port cannot say `Date.parse` accepts or refuses. The group
    /// stalls rather than decide it differently.
    Time,
}

/// The incumbent's command for a stored fact, and the hold's stream.
#[derive(Clone, Debug, PartialEq)]
pub struct Command<'a> {
    pub stream: String,
    hold: String,
    step: Step<'a>,
}

#[derive(Clone, Debug, PartialEq)]
enum Step<'a> {
    Place(&'a Map<String, Value>),
    Resolve {
        resolution: Option<&'a Value>,
        at: Option<&'a Value>,
    },
    /// Closed or cancelled, which releases the hold for the given reason.
    End {
        reason: &'static str,
        at: Option<&'a Value>,
    },
}

/// The handler's command, `None` for another type.
pub fn command(row: &Fact) -> Result<Option<Command<'_>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let step = match row.kind.as_str() {
        REQUEST_OPENED => Step::Place(data),
        // Reading a member of null or undefined throws. Of another value
        // without the member it is undefined, which only an active hold minds.
        REQUEST_RESOLVED => match data.get("resolution") {
            None | Some(Value::Null) => return Err(Stop::Poison),
            Some(resolution) => Step::Resolve {
                resolution: resolution.get("resolutionType"),
                at: resolution.get("resolvedAt"),
            },
        },
        REQUEST_CLOSED => Step::End {
            reason: "support-closed",
            at: data.get("closedAt"),
        },
        _ => Step::End {
            reason: "support-cancelled",
            at: data.get("cancelledAt"),
        },
    };
    // `createSettlementSupportHoldId`: an id that is not text has no `replace`.
    let request = data
        .get("supportRequestId")
        .and_then(Value::as_str)
        .ok_or(Stop::Poison)?;
    let hold = format!("hold_{}", request.strip_prefix("sup_").unwrap_or(request));
    let hold = js::trim(&hold).to_owned();
    Ok(Some(Command {
        stream: format!("settlement.support-hold-lifecycle-{hold}"),
        hold,
        step,
    }))
}

/// `SupportHoldLifecycleState`.
#[derive(Clone, Copy, PartialEq)]
enum Hold<'a> {
    Unplaced,
    /// With the routing the placed fact stored.
    Placed(&'a Map<String, Value>),
    Ended,
}

/// `evolveSupportHoldLifecycle` over a complete stream. A type the aggregate
/// does not know throws, and so does the store's read of a payload that is not
/// an object.
fn fold(history: &[Fact]) -> Result<Hold<'_>, Stop> {
    let mut hold = Hold::Unplaced;
    for event in history {
        let data = event.payload.as_object().ok_or(Stop::Poison)?;
        hold = match event.kind.as_str() {
            PLACED => Hold::Placed(data),
            RELEASED | CONSUMED => Hold::Ended,
            _ => return Err(Stop::Poison),
        };
    }
    Ok(hold)
}

/// The fact the command decides for a hold's complete history, or `None` when
/// the hold was already placed, has already ended or was never placed.
pub fn decide(
    history: &[Fact],
    command: &Command<'_>,
) -> Result<Option<(&'static str, Value)>, Stop> {
    let (kind, fact) = match (fold(history)?, &command.step) {
        (Hold::Unplaced, Step::Place(data)) => {
            let hold = command.hold.clone();
            (PLACED, envelope(hold, data, data.get("openedAt"))?)
        }
        (Hold::Placed(routing), Step::Resolve { resolution, at }) => {
            // `isRefundResolution` trims before it compares.
            let resolution = js::trim(resolution.and_then(Value::as_str).ok_or(Stop::Poison)?);
            if REFUNDS.contains(&resolution) {
                let mut fact = envelope(required(routing.get("holdId"))?, routing, *at)?;
                fact.insert("resolutionType".into(), resolution.into());
                (CONSUMED, fact)
            } else {
                (RELEASED, released(routing, "support-resolved", *at)?)
            }
        }
        (Hold::Placed(routing), Step::End { reason, at }) => {
            (RELEASED, released(routing, reason, *at)?)
        }
        _ => return Ok(None),
    };
    Ok(Some((kind, Value::Object(fact))))
}

/// `releasedFact`.
fn released(
    routing: &Map<String, Value>,
    reason: &str,
    at: Option<&Value>,
) -> Result<Map<String, Value>, Stop> {
    let mut fact = envelope(required(routing.get("holdId"))?, routing, at)?;
    fact.insert("releaseReason".into(), reason.into());
    Ok(fact)
}

/// `normalizeEnvelope`: the members every one of these facts carries.
fn envelope(
    hold: String,
    from: &Map<String, Value>,
    at: Option<&Value>,
) -> Result<Map<String, Value>, Stop> {
    let mut fact = Map::new();
    fact.insert("factSchemaVersion".into(), 1.into());
    fact.insert("holdId".into(), hold.into());
    for key in [
        "supportRequestId",
        "orderId",
        "buyerAccountId",
        "sellerAccountId",
        "flowType",
    ] {
        fact.insert(key.into(), required(from.get(key))?.into());
    }
    fact.insert("occurredAt".into(), timestamp(at)?.into());
    Ok(fact)
}

/// `normalizeRequiredText`: anything but text has no `trim`.
fn required(value: Option<&Value>) -> Result<String, Stop> {
    match value.and_then(Value::as_str).map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text.to_owned()),
    }
}

/// `ensureIsoTimestamp`: the text as it stands, once `Date.parse` accepts it.
fn timestamp(value: Option<&Value>) -> Result<String, Stop> {
    match value {
        Some(Value::String(text)) => match time::parse(text) {
            Parsed::Ms(_) => Ok(text.clone()),
            Parsed::NaN => Err(Stop::Poison),
            Parsed::Unknown => Err(Stop::Time),
        },
        // `Date.parse` can read a number or a list, as the text of either.
        Some(Value::Number(_) | Value::Array(_)) => Err(Stop::Time),
        None | Some(Value::Null | Value::Bool(_) | Value::Object(_)) => Err(Stop::Poison),
    }
}

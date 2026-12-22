//! The leased Fulfillment tracking outcome pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, readiness or serving
//! change. Channels reports how telling a channel that an order shipped ended;
//! the package's whole stream is read, the report is matched to the dispatch
//! it answers, and `write-back-recorded` is appended to that stream. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.channel-tracking-writeback-subscription";
pub const PROJECTION: &str = "fulfillment-channel-tracking-writeback-subscription";
pub const CHECKPOINT: &str = "fulfillment-channel-tracking-writeback-subscription:channels:v1";
pub const LEASE: &str =
    "projection-group:fulfillment.fulfillment-channel-tracking-writeback-subscription";
pub const REPORTED: &str = "channels.tracking-writeback.reported";
pub const EVENT_TYPES: [&str; 1] = [REPORTED];
/// The projection writes no table. The facts it appends are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

const DISPATCHED: &str = "fulfillment.channel-package.dispatched";
const RETRIED: &str = "fulfillment.channel-package.write-back-retry-queued";
/// The fact the handler appends.
pub const RECORDED: &str = "fulfillment.channel-package.write-back-recorded";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "channels",
    target: "fulfillment",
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
    rejected: "fulfillment tracking outcome rejected",
    interrupted: "fulfillment tracking outcome transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The report came before the dispatch it answers. The incumbent calls
    /// that transient, so its group retries the fact.
    Waiting,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A package id JavaScript would render from an array or object. The group
    /// stalls rather than name a stream the incumbent might not.
    PackageId,
}

/// The fact a report becomes.
#[derive(Debug, PartialEq)]
pub struct Outcome<'a> {
    /// The dispatch it answers, whose tenant and account the fact keeps.
    pub dispatch: &'a str,
    pub payload: Value,
}

/// The report of a stored fact, `None` for another type.
pub fn report(row: &Fact) -> Result<Option<&Map<String, Value>>, Stop> {
    if row.kind != REPORTED {
        return Ok(None);
    }
    row.payload.as_object().map(Some).ok_or(Stop::Data)
}

/// `channelPackageStream`.
pub fn stream(report: &Map<String, Value>) -> Result<String, Stop> {
    let id = match report.get("packageId") {
        None => "undefined".to_owned(),
        Some(Value::String(id)) => id.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::PackageId),
        Some(scalar) => js::stringify(scalar),
    };
    Ok(format!("fulfillment.channel-package-{id}"))
}

/// `===` between two stored values: an array or object equals only itself.
fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// The outcome to record on a package's complete history, or `None` for an
/// operation it already records.
pub fn decide<'a>(
    history: &'a [Fact],
    report: &Map<String, Value>,
) -> Result<Option<Outcome<'a>>, Stop> {
    let named = |entry: &Value, keys: &[&str]| {
        keys.iter()
            .all(|key| same(entry.get(key), report.get(*key)))
    };
    if history
        .iter()
        .any(|entry| entry.kind == RECORDED && named(&entry.payload, &["operationId"]))
    {
        return Ok(None);
    }
    let dispatch = history
        .iter()
        .rfind(|entry| entry.kind == DISPATCHED)
        .ok_or(Stop::Waiting)?;
    let mut member = None;
    // `members.find` on anything but an array throws, and so does reading a
    // member of a null entry before the one it finds.
    for candidate in dispatch.payload["members"].as_array().ok_or(Stop::Poison)? {
        if candidate.is_null() {
            return Err(Stop::Poison);
        }
        if named(candidate, &["recordId"]) {
            member = Some(candidate);
            break;
        }
    }
    let member = member.ok_or(Stop::Waiting)?;
    let kind = match report.get("kind") {
        None | Some(Value::Null) => "tracking".into(),
        Some(kind) => kind.clone(),
    };
    // A seller's retry carries its own attempt, which the dispatch never names.
    const RETRY: [&str; 4] = [
        "recordId",
        "labelReference",
        "externalOrderReference",
        "attemptKey",
    ];
    let retried = || {
        history
            .iter()
            .any(|entry| entry.kind == RETRIED && named(&entry.payload, &RETRY))
    };
    if !same(member.get("kind"), Some(&kind))
        || !(named(member, &["attemptKey"]) || retried())
        || !named(member, &["externalOrderReference"])
        || !named(&dispatch.payload, &["labelReference"])
    {
        return Err(Stop::Waiting);
    }
    let last = history.last().map_or(0, |entry| entry.version);
    // An undefined member is one `JSON.stringify` leaves out.
    let mut payload = Map::new();
    let mut put = |key: &str, value: Option<&Value>| {
        if let Some(value) = value {
            payload.insert(key.to_owned(), value.clone());
        }
    };
    for key in [
        "packageId",
        "batchId",
        "purchaseRecordId",
        "sellerAccountId",
    ] {
        put(key, dispatch.payload.get(key));
    }
    for key in [
        "occurredAt",
        "recordId",
        "externalOrderReference",
        "labelReference",
        "attemptKey",
        "state",
        "operationId",
    ] {
        put(key, report.get(key));
    }
    put("packageVersion", Some(&(last + 1).into()));
    put("kind", Some(&kind));
    put(
        "reason",
        report.get("reason").filter(|reason| truthy(reason)),
    );
    Ok(Some(Outcome {
        dispatch: &dispatch.id,
        payload: Value::Object(payload),
    }))
}

/// `Boolean(value)`.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

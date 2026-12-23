//! The leased passes of Marketplace's two reactions to support requests, their
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. A support request opened, resolved or cancelled
//! becomes the incumbent's review hold or review scoring command: the order's
//! hold or scoring stream is read, folded and decided as
//! `decideReviewHold` or `decideReviewScoring` does, and the event it decides
//! is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const OPENED: &str = "support.support-request.opened";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const CANCELLED: &str = "support.support-request.cancelled";
/// Both subscriptions' types, in the manifest's order.
pub const EVENT_TYPES: [&str; 3] = [OPENED, RESOLVED, CANCELLED];
/// Neither reaction writes a table. Their events are their whole output.
pub const OWNED_TABLES: &[&str] = &[];
/// The event every scoring fact appends.
pub const PROJECTED: &str = "marketplace.review-scoring.disposition-projected.v1";
/// `marketplaceReviewScoringPolicyVersion`.
pub const POLICY_VERSION: &str = "resolution-aware-v1";
/// `REVIEW_DIRECTIONS`.
pub const DIRECTIONS: [&str; 2] = ["buyer-to-seller", "seller-to-buyer"];

const fn replay(
    subscription: &'static str,
    projection: &'static str,
    checkpoint: &'static str,
    lease: &'static str,
    rejected: &'static str,
    interrupted: &'static str,
) -> Replay {
    Replay {
        subscription,
        projection,
        source: "platform-operations",
        target: "marketplace",
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types: &EVENT_TYPES,
        // A reaction applies one event to a transaction.
        checkpoint_stride: NonZeroUsize::new(1).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected,
        interrupted,
    }
}

pub const HOLD_REPLAY: Replay = replay(
    "marketplace.review-hold-reaction",
    "marketplace-review-hold-reaction",
    "marketplace-review-hold-reaction:platform-operations:v1",
    "projection-group:marketplace.marketplace-review-hold-reaction",
    "marketplace review hold reaction rejected",
    "marketplace review hold reaction transaction interrupted",
);
pub const SCORING_REPLAY: Replay = replay(
    "marketplace.review-scoring-reaction",
    "marketplace-review-scoring-reaction",
    "marketplace-review-scoring-reaction:platform-operations:v1",
    "projection-group:marketplace.marketplace-review-scoring-reaction",
    "marketplace review scoring reaction rejected",
    "marketplace review scoring reaction transaction interrupted",
);

/// The reaction a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Hold,
    Scoring,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A stored value this port does not evaluate: a time outside the ISO forms
    /// or not text, a scoring fact whose request id is not text, or an event of
    /// the order's own stream in a shape neither command writes.
    Shape,
    /// Several request ids `localeCompare` would order with a character whose
    /// place was not measured.
    Collation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Open,
    Resolved,
    Cancelled,
}

impl Status {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Resolved => "resolved",
            Self::Cancelled => "cancelled",
        }
    }
    fn stored(value: Option<&Value>) -> Result<Self, Stop> {
        match value.and_then(Value::as_str) {
            Some("open") => Ok(Self::Open),
            Some("resolved") => Ok(Self::Resolved),
            Some("cancelled") => Ok(Self::Cancelled),
            _ => Err(Stop::Shape),
        }
    }
}

/// The command a support fact dispatches to either aggregate.
#[derive(Clone, Debug, PartialEq)]
pub struct Command {
    /// The trimmed order id, which names the stream.
    pub order: String,
    /// `supportRequestId` as stored.
    pub request: Option<Value>,
    pub status: Status,
    /// The request's lifecycle time as stored, which is not falsy.
    pub at: Value,
    /// The support fact's own stream version.
    pub version: i64,
    pub directions: Option<Value>,
    pub responsibility: Option<Value>,
    pub resolution_type: Option<Value>,
}

impl Command {
    /// The order's stream in one of the two aggregates.
    pub fn stream(&self, group: Group) -> String {
        match group {
            Group::Hold => format!("marketplace.review-hold-{}", self.order),
            Group::Scoring => format!("marketplace.review-scoring-{}", self.order),
        }
    }
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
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

/// The command either incumbent handler dispatches for a stored fact, `None`
/// for another type or a fact without its time.
pub fn command(row: &Fact) -> Result<Option<Command>, Stop> {
    let status = match row.kind.as_str() {
        OPENED => Status::Open,
        RESOLVED => Status::Resolved,
        CANCELLED => Status::Cancelled,
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // A member of a resolution that is no object is undefined.
    let resolution = data.get("resolution");
    let resolved = |key: &str| match status {
        Status::Resolved => resolution.and_then(|stored| stored.get(key)).cloned(),
        Status::Open | Status::Cancelled => None,
    };
    let at = match status {
        Status::Open => data.get("openedAt").cloned(),
        Status::Resolved => resolved("resolvedAt"),
        Status::Cancelled => data.get("cancelledAt").cloned(),
    };
    if falsy(at.as_ref()) {
        return Ok(None);
    }
    Ok(Some(Command {
        order: required(data.get("orderId"))?,
        request: data.get("supportRequestId").cloned(),
        status,
        at: at.ok_or(Stop::Shape)?,
        version: row.version,
        directions: match status {
            Status::Open => data.get("reviewDirections").cloned(),
            Status::Resolved | Status::Cancelled => None,
        },
        responsibility: resolved("responsibility"),
        resolution_type: resolved("resolutionType"),
    }))
}

/// `normalizeRequiredText`: a value that is not text has no `trim`.
fn required(value: Option<&Value>) -> Result<String, Stop> {
    match value.and_then(Value::as_str).map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text.to_owned()),
    }
}

/// `ensureIsoTimestamp` of a command's time: the text as written, and its
/// milliseconds.
fn timestamp(at: &Value) -> Result<(&str, i64), Stop> {
    let text = at.as_str().ok_or(Stop::Shape)?;
    match time::parse(text) {
        Parsed::Ms(ms) => Ok((text, ms)),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

/// `Date.parse` of a time one of the commands stored.
fn stored_ms(text: &str) -> Result<i64, Stop> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN | Parsed::Unknown => Err(Stop::Shape),
    }
}

/// One character's place in `localeCompare`'s primary order, with whether it
/// is uppercase, for the characters measured.
fn weight(c: char) -> Option<(u8, bool)> {
    Some(match c {
        '_' => (0, false),
        '-' => (1, false),
        '0'..='9' => (2 + (c as u8 - b'0'), false),
        'a'..='z' => (12 + (c as u8 - b'a'), false),
        'A'..='Z' => (12 + (c as u8 - b'A'), true),
        _ => return None,
    })
}

/// `left.localeCompare(right)` for request ids under the worker's locale: by
/// primary place, a shorter prefix first, then lowercase before uppercase at the
/// first difference in case. `None` for a character outside those measured.
pub fn locale_compare(left: &str, right: &str) -> Option<Ordering> {
    let weights = |s: &str| s.chars().map(weight).collect::<Option<Vec<_>>>();
    let (left, right) = (weights(left)?, weights(right)?);
    let primary = left.iter().map(|w| w.0).cmp(right.iter().map(|w| w.0));
    Some(primary.then_with(|| left.iter().map(|w| w.1).cmp(right.iter().map(|w| w.1))))
}

/// Entries by request id in `localeCompare` order. One needs no comparison.
fn ordered<T>(mut entries: Vec<(&str, T)>) -> Result<Vec<(&str, T)>, Stop> {
    if entries.len() > 1
        && !entries
            .iter()
            .all(|(id, _)| id.chars().all(|c| weight(c).is_some()))
    {
        return Err(Stop::Collation);
    }
    entries.sort_by(|a, b| locale_compare(a.0, b.0).unwrap_or(Ordering::Equal));
    Ok(entries)
}

/// The event a command decides over its stream's complete history, `None` for
/// one that changes nothing.
pub fn decide(group: Group, history: &[Fact], command: &Command) -> Result<Option<Decision>, Stop> {
    // The incumbent's stream read throws on a payload that is not an object,
    // whatever its type, before it folds anything.
    if !history.iter().all(|event| event.payload.is_object()) {
        return Err(Stop::Poison);
    }
    match group {
        Group::Hold => hold(history, command),
        Group::Scoring => scoring(history, command),
    }
}

/// `ReviewHoldRequestState`.
#[derive(Clone)]
struct Held {
    status: Status,
    directions: Vec<&'static str>,
    opened: Option<String>,
    terminal: Option<String>,
}

/// A stored text member.
fn text<'a>(data: &'a Value, key: &str) -> Result<&'a str, Stop> {
    data.get(key).and_then(Value::as_str).ok_or(Stop::Shape)
}

/// `evolveReviewHold` over the whole stream, whatever each event's type.
fn fold_hold(history: &[Fact]) -> Result<(BTreeMap<String, Held>, Option<String>), Stop> {
    let mut requests: BTreeMap<String, Held> = BTreeMap::new();
    let mut started = None;
    for event in history {
        let data = &event.payload;
        let id = text(data, "supportRequestId")?;
        let status = Status::stored(data.get("requestStatus"))?;
        let at = text(data, "lifecycleAt")?.to_owned();
        let directions = data
            .get("requestDirections")
            .and_then(Value::as_array)
            .ok_or(Stop::Shape)?
            .iter()
            .map(|stored| {
                let known = DIRECTIONS.into_iter().find(|name| stored == name);
                known.ok_or(Stop::Shape)
            })
            .collect::<Result<_, _>>()?;
        let (opened, terminal) = match status {
            Status::Open => (Some(at), None),
            Status::Resolved | Status::Cancelled => (
                requests
                    .get(id)
                    .and_then(|previous| previous.opened.clone()),
                Some(at),
            ),
        };
        requests.insert(
            id.to_owned(),
            Held {
                status,
                directions,
                opened,
                terminal,
            },
        );
        started = match data.get("holdStartedAt") {
            Some(Value::Null) => None,
            Some(Value::String(at)) => Some(at.clone()),
            _ => return Err(Stop::Shape),
        };
    }
    Ok((requests, started))
}

/// `isReviewDirectionHeld` for each direction over an order's hold stream: those
/// an open request holds.
pub fn held_directions(history: &[Fact]) -> Result<Vec<&'static str>, Stop> {
    let (requests, _) = fold_hold(history)?;
    Ok(DIRECTIONS
        .into_iter()
        .filter(|name| {
            let mut open = requests.values().filter(|r| r.status == Status::Open);
            open.any(|request| request.directions.contains(name))
        })
        .collect())
}

/// `normalizeDirections`: `directions?.includes(direction) ?? true`, and both
/// when that leaves none. A text includes what it contains; any other value has
/// no `includes`.
fn normalized(directions: Option<&Value>) -> Result<Vec<&'static str>, Stop> {
    // The handler and the runtime each pass only a truthy value on.
    if falsy(directions) {
        return Ok(DIRECTIONS.to_vec());
    }
    let named: Vec<_> = match directions {
        Some(Value::Array(items)) => DIRECTIONS
            .into_iter()
            .filter(|name| items.iter().any(|item| item == name))
            .collect(),
        Some(Value::String(text)) => DIRECTIONS
            .into_iter()
            .filter(|name| text.contains(name))
            .collect(),
        _ => return Err(Stop::Poison),
    };
    Ok(if named.is_empty() {
        DIRECTIONS.to_vec()
    } else {
        named
    })
}

/// `decideReviewHold`.
fn hold(history: &[Fact], command: &Command) -> Result<Option<Decision>, Stop> {
    let (mut requests, started) = fold_hold(history)?;
    let id = required(command.request.as_ref())?;
    let (at, ms) = timestamp(&command.at)?;
    let existing = requests.get(&id).cloned();
    let was_held = requests.values().any(|r| r.status == Status::Open);
    let reached = |stored: &Option<String>| match stored {
        Some(stored) => stored_ms(stored).map(|stored| stored >= ms),
        None => Ok(false),
    };
    let request = if command.status == Status::Open {
        if let Some(existing) = &existing
            && (existing.status == Status::Open || reached(&existing.terminal)?)
        {
            return Ok(None);
        }
        Held {
            status: Status::Open,
            directions: normalized(command.directions.as_ref())?,
            opened: Some(at.to_owned()),
            terminal: None,
        }
    } else {
        if let Some(existing) = &existing {
            if let Some(opened) = &existing.opened
                && ms < stored_ms(opened)?
            {
                return Ok(None);
            }
            if reached(&existing.terminal)? {
                return Ok(None);
            }
        }
        let (directions, opened) = match existing {
            Some(existing) => (existing.directions, existing.opened),
            None => (DIRECTIONS.to_vec(), None),
        };
        Held {
            status: command.status,
            directions,
            opened,
            terminal: Some(at.to_owned()),
        }
    };
    requests.insert(id.clone(), request.clone());
    let active = requests
        .iter()
        .filter(|(_, r)| r.status == Status::Open)
        .map(|(id, r)| (id.as_str(), r))
        .collect();
    let active = ordered(active)?;
    let is_held = !active.is_empty();
    let kind = match (command.status, was_held, is_held) {
        (Status::Open, true, _) => "marketplace.review-hold.extended",
        (Status::Open, false, _) => "marketplace.review-hold.placed",
        (_, false, _) => "marketplace.review-hold.terminal-recorded",
        (_, true, true) => "marketplace.review-hold.reduced",
        (_, true, false) => "marketplace.review-hold.released",
    };
    let started = match command.status {
        Status::Open if !was_held => Some(at.to_owned()),
        _ if is_held => started,
        _ => None,
    };
    let held: Vec<_> = DIRECTIONS
        .into_iter()
        .filter(|name| active.iter().any(|(_, r)| r.directions.contains(name)))
        .collect();
    Ok(Some(Decision {
        kind,
        payload: json!({
            "orderId": command.order,
            "supportRequestId": id,
            "requestStatus": request.status.name(),
            "requestDirections": request.directions,
            "lifecycleAt": at,
            "activeSupportRequestIds": active.iter().map(|(id, _)| id).collect::<Vec<_>>(),
            "heldDirections": held,
            "holdStartedAt": started,
        }),
    }))
}

/// One of the scoring aggregate's support facts, kept as stored.
struct Supported {
    version: i64,
    status: Status,
    /// `None` for a missing responsibility.
    responsibility: Option<String>,
    stored: Value,
}

fn supported(stored: &Value) -> Result<(String, Supported), Stop> {
    // The policy reads the time of a resolved fact without evaluating it.
    text(stored, "lifecycleAt")?;
    Ok((
        text(stored, "supportRequestId")?.to_owned(),
        Supported {
            version: stored
                .get("sourceStreamVersion")
                .and_then(Value::as_i64)
                .ok_or(Stop::Shape)?,
            status: Status::stored(stored.get("status"))?,
            responsibility: match stored.get("responsibility") {
                None | Some(Value::Null) => None,
                Some(Value::String(party)) => Some(party.clone()),
                Some(_) => return Err(Stop::Shape),
            },
            stored: stored.clone(),
        },
    ))
}

/// `evolveReviewScoring` over the whole stream: each event replaces the facts.
fn fold_scoring(history: &[Fact]) -> Result<BTreeMap<String, Supported>, Stop> {
    let mut facts = BTreeMap::new();
    for event in history {
        facts = event
            .payload
            .get("supportFacts")
            .and_then(Value::as_array)
            .ok_or(Stop::Shape)?
            .iter()
            .map(supported)
            .collect::<Result<_, _>>()?;
    }
    Ok(facts)
}

/// `decideReviewScoring`.
fn scoring(history: &[Fact], command: &Command) -> Result<Option<Decision>, Stop> {
    let mut facts = fold_scoring(history)?;
    // The aggregate keys its facts by the id as stored and never trims it.
    let id = command
        .request
        .as_ref()
        .and_then(Value::as_str)
        .ok_or(Stop::Shape)?;
    if facts
        .get(id)
        .is_some_and(|existing| existing.version >= command.version)
    {
        return Ok(None);
    }
    let (at, _) = timestamp(&command.at)?;
    let responsibility = match &command.responsibility {
        None | Some(Value::Null) => None,
        Some(Value::String(party)) => Some(party.clone()),
        Some(_) => Some("unrecognized-non-text-responsibility".to_owned()),
    };
    let stored = json!({
        "supportRequestId": id,
        "sourceStreamVersion": command.version,
        "status": command.status.name(),
        "responsibility": responsibility,
        "resolutionType": command.resolution_type,
        "lifecycleAt": at,
    });
    facts.insert(
        id.to_owned(),
        Supported {
            version: command.version,
            status: command.status,
            responsibility,
            stored,
        },
    );
    let facts = ordered(facts.iter().map(|(id, fact)| (id.as_str(), fact)).collect())?;
    let facts: Vec<_> = facts.into_iter().map(|(_, fact)| fact).collect();
    let versions: Vec<_> = facts
        .iter()
        .map(|fact| {
            json!({
                "supportRequestId": fact.stored["supportRequestId"],
                "sourceStreamVersion": fact.version,
                "status": fact.status.name(),
            })
        })
        .collect();
    Ok(Some(Decision {
        kind: PROJECTED,
        payload: json!({
            "factSchemaVersion": 1,
            "orderId": command.order,
            "policyVersion": POLICY_VERSION,
            "supportFacts": facts.iter().map(|fact| &fact.stored).collect::<Vec<_>>(),
            "sourceFactVersions": versions,
            "buyerToSeller": disposition("buyer", &facts),
            "sellerToBuyer": disposition("seller", &facts),
            "operationalSignal": operational_signal(&facts),
            "projectedAt": at,
        }),
    }))
}

fn recognized(party: &str) -> bool {
    matches!(
        party,
        "seller" | "buyer" | "carrier" | "platform" | "shared" | "undetermined"
    )
}

/// The responsibility of each resolved request, `None` for a missing one.
fn resolved_parties<'a>(facts: &[&'a Supported]) -> Vec<Option<&'a str>> {
    facts
        .iter()
        .filter(|fact| fact.status == Status::Resolved)
        .map(|fact| fact.responsibility.as_deref())
        .collect()
}

/// `operationalSignal`.
fn operational_signal(facts: &[&Supported]) -> Option<&'static str> {
    let parties = resolved_parties(facts);
    if parties.iter().flatten().any(|party| !recognized(party)) {
        Some("responsibility-unrecognized")
    } else if parties.contains(&None) {
        Some("responsibility-missing")
    } else {
        None
    }
}

/// `scoringDecision` and `decideReviewScoringForDirection`.
fn disposition(reviewer: &str, facts: &[&Supported]) -> Value {
    let (scoring, reason) = if facts.iter().any(|fact| fact.status == Status::Open) {
        ("context-only", "support-request-open")
    } else {
        let parties: Vec<_> = resolved_parties(facts)
            .into_iter()
            .map(|party| party.unwrap_or("undetermined"))
            .collect();
        let subject = if reviewer == "buyer" {
            "seller"
        } else {
            "buyer"
        };
        match parties.split_first() {
            None => ("included", "normal-completion"),
            _ if !parties.iter().all(|party| recognized(party)) => {
                ("context-only", "responsibility-unrecognized")
            }
            Some((first, rest)) if rest.iter().any(|party| party != first) => {
                ("context-only", "multiple-responsibilities")
            }
            Some((&party, _)) if party == subject => ("included", "subject-responsible"),
            Some((&party, _)) if party == reviewer => ("context-only", "reviewer-responsible"),
            Some((&("carrier" | "platform"), _)) => ("context-only", "external-responsibility"),
            Some((&"shared", _)) => ("context-only", "non-directional-responsibility"),
            Some(_) => ("context-only", "responsibility-undetermined"),
        }
    };
    json!({ "scoringDisposition": scoring, "reasonCode": reason })
}

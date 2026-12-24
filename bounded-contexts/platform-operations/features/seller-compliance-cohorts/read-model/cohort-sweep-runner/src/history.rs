//! The policy's documents: `createPolicyHistoryReader`'s records over one fixed
//! prefix of the event store, and the incumbent's `selectCohortPolicyHistory`.
use crate::{
    Stop, locale_compare,
    policy::{Decoded, Policy, decode},
};
use chase_sets_projection_runner::time::{Parsed, parse};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::Arc;

pub(crate) const POLICY_KEY: &str = "platform-operations.seller-compliance-cohort";
pub(crate) const PREFIX: &str = "platform-policy.document-";
pub(crate) const CREATED: &str = "platform-policy.document.created";
pub(crate) const REVISED: &str = "platform-policy.document.revised";

/// A stored policy document event.
pub struct Event {
    pub position: i64,
    pub id: String,
    pub stream: String,
    pub version: i64,
    pub kind: String,
    pub payload: Value,
    pub recorded_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub event: String,
    pub document: String,
    pub version: i64,
    pub position: i64,
    pub recorded_at: i64,
    pub active: bool,
    pub value: Value,
    pub from: i64,
    pub until: Option<i64>,
}

/// The history cannot be read whole, so no pass may start from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Incomplete;

impl Record {
    /// The stored policy version: the record's identity as `JSON.stringify` writes it.
    pub fn identity(&self) -> String {
        let text = |text: &str| Value::from(text).to_string();
        format!(
            "{{\"policyKey\":{},\"documentId\":{},\"eventId\":{},\"streamVersion\":{}}}",
            text(POLICY_KEY),
            text(&self.document),
            text(&self.event),
            self.version
        )
    }

    /// Whether a stored version names this record, whatever its members' order.
    fn is_named_by(&self, stored: &Value) -> bool {
        let Some(stored) = stored.as_object() else {
            return false;
        };
        let text = |key: &str| stored.get(key).and_then(Value::as_str);
        stored.len() == 4
            && text("policyKey") == Some(POLICY_KEY)
            && text("documentId") == Some(&self.document)
            && text("eventId") == Some(&self.event)
            && stored.get("streamVersion").and_then(Value::as_f64) == Some(self.version as f64)
    }

    /// When it takes effect. A revision never does before it was recorded.
    pub fn starts_at(&self) -> i64 {
        self.recorded_at.max(self.from)
    }
}

/// `isPolicyKey`.
fn policy_key(key: &str) -> bool {
    let part = |part: &str| {
        part.starts_with(|c: char| c.is_ascii_lowercase())
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    key.contains('.') && key.split('.').all(part)
}

fn date(value: &Value) -> Option<i64> {
    match parse(value.as_str()?) {
        Parsed::Ms(at) => Some(at),
        _ => None,
    }
}

/// The policy's records from every policy document event, in position order.
/// An event of another policy only has its identity checked.
pub fn read(events: impl IntoIterator<Item = Event>) -> Result<Vec<Record>, Incomplete> {
    let mut versions: HashMap<String, i64> = HashMap::new();
    let mut records = Vec::new();
    for event in events {
        let document = event.stream.strip_prefix(PREFIX).filter(|d| !d.is_empty());
        let document = document.ok_or(Incomplete)?.to_owned();
        let payload = event.payload.as_object().ok_or(Incomplete)?;
        let text = |key: &str| payload.get(key).and_then(Value::as_str);
        let key = text("policyKey").filter(|key| policy_key(key));
        if event.id.is_empty()
            || event.version < 1
            || ![CREATED, REVISED].contains(&event.kind.as_str())
            || text("documentId") != Some(&document)
            || key.is_none()
        {
            return Err(Incomplete);
        }
        if key != Some(POLICY_KEY) {
            continue;
        }
        let active = match text("status") {
            Some("active") => true,
            Some("inactive") => false,
            _ => return Err(Incomplete),
        };
        let from = payload.get("effectiveFrom").and_then(date);
        let from = from.ok_or(Incomplete)?;
        let until = match payload.get("effectiveUntil").ok_or(Incomplete)? {
            Value::Null => None,
            until => Some(
                date(until)
                    .filter(|until| *until > from)
                    .ok_or(Incomplete)?,
            ),
        };
        let value = payload.get("value").ok_or(Incomplete)?.clone();
        let last = versions.insert(document.clone(), event.version);
        let kind = if last.is_some() { REVISED } else { CREATED };
        if event.version != last.unwrap_or(0) + 1 || event.kind != kind {
            return Err(Incomplete);
        }
        records.push(Record {
            event: event.id,
            document,
            version: event.version,
            position: event.position,
            recorded_at: event.recorded_at,
            active,
            value,
            from,
            until,
        });
    }
    Ok(records)
}

/// A policy in force from an instant until the next segment. None: not activated,
/// or no document covers the time.
#[derive(Debug, Clone)]
pub struct Segment {
    pub from: i64,
    pub policy: Option<Arc<Policy>>,
}

/// The policy a seller is evaluated under and those before it.
#[derive(Debug, Clone)]
pub struct Selection {
    pub version: String,
    pub policy: Arc<Policy>,
    /// The longest lookback of any of them, activated or not.
    pub lookback_months: i64,
    pub prior: Vec<Segment>,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The seller's stored policy version is not in the history.
    MissingPrior,
    /// The record with this identity does not decode.
    Decode(String),
    Stop(Stop),
}

/// None: no activated policy is in force at the tick.
pub fn select(
    records: &[Record],
    tick: i64,
    stored: Option<&str>,
) -> Result<Option<Selection>, Refusal> {
    if let Some(stored) = stored {
        let stored = serde_json::from_str(stored).unwrap_or(Value::Null);
        if !records.iter().any(|record| record.is_named_by(&stored)) {
            return Err(Refusal::MissingPrior);
        }
    }
    // Of one document's records at one instant only the last counts.
    let mut last: HashMap<(&str, i64), &Record> = HashMap::new();
    for record in records {
        last.insert((&record.document, record.recorded_at), record);
    }
    let mut records: Vec<&Record> = last.into_values().collect();
    records.sort_by_key(|record| record.position);
    // The first activation admits the approved history from its own start.
    let first = records
        .iter()
        .copied()
        .find(|record| record.active && record.value.get("activated") != Some(&Value::Bool(false)));
    let starts_at = |record: &Record| match first {
        Some(first) if first.event == record.event => record.from,
        _ => record.starts_at(),
    };
    let mut boundaries: Vec<i64> = records
        .iter()
        .flat_map(|record| [Some(starts_at(record)), record.until])
        .flatten()
        .filter(|at| *at <= tick)
        .collect();
    boundaries.sort_unstable();
    boundaries.dedup();
    let selected_at = |at: i64| -> Result<Option<&Record>, Stop> {
        let mut documents: HashMap<&str, &Record> = HashMap::new();
        for record in records.iter().filter(|record| starts_at(record) <= at) {
            documents.insert(&record.document, record);
        }
        let mut selected: Option<&Record> = None;
        for record in documents.into_values().filter(|record| {
            record.active && record.from <= at && record.until.is_none_or(|until| at < until)
        }) {
            let key = |record: &Record| (record.from, record.recorded_at);
            let later = match selected {
                None => true,
                Some(other) => match key(record).cmp(&key(other)) {
                    Ordering::Equal => {
                        locale_compare(&record.document, &other.document)? == Ordering::Greater
                    }
                    order => order == Ordering::Greater,
                },
            };
            if later {
                selected = Some(record);
            }
        }
        Ok(selected)
    };
    let mut timeline: Vec<(i64, Option<&Record>)> = Vec::new();
    for at in boundaries {
        let record = selected_at(at).map_err(Refusal::Stop)?;
        let event = |record: Option<&Record>| record.map(|record| record.event.clone());
        if timeline
            .last()
            .is_none_or(|last| event(last.1) != event(record))
        {
            timeline.push((at, record));
        }
    }
    let read =
        |record: &Record| decode(&record.value).map_err(|_| Refusal::Decode(record.identity()));
    let selected = selected_at(tick).map_err(Refusal::Stop)?;
    let current = selected.map(|r| Ok((r, read(r)?))).transpose()?;
    let revision = timeline.pop().map(|segment| segment.0);
    let prior: Vec<(i64, Option<Decoded>)> = timeline
        .into_iter()
        .map(|(from, record)| Ok((from, record.map(read).transpose()?)))
        .collect::<Result<_, _>>()?;
    let Some((record, decoded)) = current else {
        return Ok(None);
    };
    let (Some(policy), Some(revision)) = (decoded.policy, revision) else {
        return Ok(None);
    };
    let lookbacks = prior
        .iter()
        .filter_map(|(_, d)| d.as_ref()?.lookback_months);
    let longest = lookbacks.fold(policy.lookback_months, i64::max);
    Ok(Some(Selection {
        version: record.identity(),
        lookback_months: longest,
        policy,
        prior: prior
            .into_iter()
            .map(|(from, decoded)| Segment {
                from,
                policy: decoded.and_then(|decoded| decoded.policy),
            })
            .collect(),
        revision,
    }))
}

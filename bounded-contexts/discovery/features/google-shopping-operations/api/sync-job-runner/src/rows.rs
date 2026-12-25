//! What a lane does with one feed row (`processGoogleShoppingSyncRow` and
//! `processGoogleShoppingDiagnosticsRow`): what it asks Google, what it writes to the row
//! and what its job counts.
use crate::{
    REFRESH,
    issues::{self, Normalized},
    progress::{Check, Outcome},
};
use chase_sets_google_merchant::{Answer, Ask};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

/// Why requests ask for no more than a new price and availability.
const PATCHED: [&str; 3] = ["price", "availability", "seller-availability"];
pub const EMPTY: &str = "Eligible Google Shopping feed row is missing payload or payload hash.";
/// What a row says whose own write PostgreSQL refused.
pub const UNSYNCED: &str = "Google Shopping sync row failed.";
/// Likewise, of a question about what Google made of it.
pub const UNCHECKED: &str = "Google Shopping diagnostics refresh failed.";

/// `GoogleShoppingFeedRowForSync`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Row {
    pub id: String,
    pub listing: String,
    pub offer: String,
    pub payload: Value,
    pub hash: Option<String>,
    pub eligibility: String,
    pub tombstone: String,
    /// The hash of the payload Google was last sent.
    pub sent: Option<String>,
    /// Whether Google was told to forget it since.
    pub deleted: bool,
}

/// What a row needs.
#[derive(Debug, Clone, Copy)]
pub enum Step<'a> {
    /// Google knows of it what it should.
    Leave(Outcome),
    /// It should be shown, but there is nothing to show.
    Empty,
    Ask(Ask<'a>),
}

impl Row {
    /// `classifyGoogleShoppingSyncRow`, and how the row is sent for these reasons. A full
    /// sync has none.
    pub fn step(&self, reasons: &[&str]) -> Step<'_> {
        let sent = self.sent.as_deref().filter(|hash| !hash.is_empty());
        let known = sent.is_some() && !self.deleted;
        if self.tombstone != "live" || self.eligibility != "eligible" {
            return if known {
                Step::Ask(Ask::Delete(&self.offer))
            } else {
                Step::Leave(Outcome::Excluded)
            };
        }
        let hash = self.hash.as_deref().filter(|hash| !hash.is_empty());
        if self.payload.is_null() || hash.is_none() {
            return Step::Empty;
        }
        if known && sent == hash && !reasons.contains(&REFRESH) {
            return Step::Leave(Outcome::Skipped);
        }
        let patched = |reason| PATCHED.contains(reason);
        Step::Ask(
            if known && !reasons.is_empty() && reasons.iter().all(patched) {
                Ask::Patch(&self.offer, &self.payload)
            } else {
                Ask::Insert(&self.payload)
            },
        )
    }
}

/// The rows a sync of these listings has left after `last`, the row or listing it did
/// last. A listing without a row goes by its own id, and is excluded as a row is that
/// Google never had.
pub fn left(listings: &[&str], rows: Vec<Row>, last: Option<&str>) -> Vec<Row> {
    let mut rows: HashMap<_, _> = rows
        .into_iter()
        .map(|row| (row.listing.clone(), row))
        .collect();
    let without = |listing: &str| Row {
        id: listing.into(),
        listing: listing.into(),
        ..Row::default()
    };
    let mut rows: Vec<_> = listings
        .iter()
        .map(|listing| rows.remove(*listing).unwrap_or_else(|| without(listing)))
        .collect();
    let done = rows
        .iter()
        .position(|row| last.is_some_and(|last| row.id == last || row.listing == last));
    rows.split_off(done.map_or(0, |at| at + 1))
}

/// What is written to a row. A dry run writes nothing.
#[derive(Debug, PartialEq)]
pub enum Record {
    /// Google has the payload.
    Sent(Reply),
    /// Google was told to forget it.
    Gone(Reply),
    Failed(Reply, Reason),
    /// What Google made of it.
    Checked(Reply, Normalized),
    Unchecked(Reply, Reason),
}

/// The question, and the client's result.
#[derive(Debug, PartialEq)]
pub struct Reply {
    pub operation: &'static str,
    pub response: Value,
}

/// Why Google did not do as asked, in the lengths the row keeps.
#[derive(Debug, PartialEq)]
pub struct Reason {
    pub code: String,
    pub message: String,
    pub request_id: Option<String>,
}

impl Reason {
    fn new(code: &str, message: &str, request_id: Option<&str>) -> Self {
        Self {
            code: cut(&storable(code), 200),
            message: cut(&storable(message), 1_000),
            request_id: request_id.map(storable),
        }
    }

    /// `GoogleMerchantClientError`.
    fn of(result: &Value) -> Self {
        let field = |name| result.get("error")?.get(name)?.as_str();
        Self::new(
            field("code").unwrap_or_default(),
            field("message").unwrap_or_default(),
            field("providerRequestId"),
        )
    }
}

fn reply(operation: &'static str, response: &Value) -> Reply {
    let response = safe(response);
    Reply {
        operation,
        response,
    }
}

/// What a row without a payload gets.
pub fn empty() -> Record {
    let why = json!({ "classification": { "action": "fail", "reason": "missing-payload" } });
    let operation = Ask::Insert(&Value::Null).operation();
    Record::Failed(
        reply(operation, &why),
        Reason::new("google_shopping_missing_payload", EMPTY, None),
    )
}

/// What became of a sync's question.
pub fn synced(ask: Ask<'_>, answer: Answer) -> (Outcome, Option<Record>) {
    let deleted = matches!(ask, Ask::Delete(_));
    let done = if deleted {
        Outcome::Deleted
    } else {
        Outcome::Submitted
    };
    match answer {
        Answer::DryRun => (done, None),
        Answer::Success(result) => {
            let reply = reply(ask.operation(), &result);
            let record = if deleted {
                Record::Gone(reply)
            } else {
                Record::Sent(reply)
            };
            (done, Some(record))
        }
        Answer::Failure(result) => {
            let record = Record::Failed(reply(ask.operation(), &result), Reason::of(&result));
            (Outcome::Failed, Some(record))
        }
        Answer::Exception(message) => {
            // The incumbent names a patch that never arrived an insert.
            let named = if deleted {
                ask
            } else {
                Ask::Insert(&Value::Null)
            };
            let record = Record::Failed(
                reply(named.operation(), &json!({ "error": message })),
                Reason::new("google_shopping_sync_exception", &message, None),
            );
            (Outcome::Failed, Some(record))
        }
    }
}

/// What became of a question about a row with these issues, asked at this time.
pub fn checked(ask: Ask<'_>, answer: Answer, issues: &Value, at: &str) -> (Check, Option<Record>) {
    let (reply, reason) = match answer {
        Answer::DryRun => return (Check::Skipped, None),
        Answer::Success(result) => {
            let reply = reply(ask.operation(), &result);
            let found = issues::normalize(issues, &reply.response["diagnostics"], at);
            let check = Check::Checked {
                status: found.status,
                unknown: found.unknown,
                resolved: found.resolved,
            };
            return (check, Some(Record::Checked(reply, found)));
        }
        Answer::Failure(result) => (reply(ask.operation(), &result), Reason::of(&result)),
        Answer::Exception(message) => (
            reply(ask.operation(), &json!({ "error": message })),
            Reason::new("google_shopping_diagnostics_exception", &message, None),
        ),
    };
    (Check::Failed, Some(Record::Unchecked(reply, reason)))
}

/// `safeProviderResponse`, in text that PostgreSQL can hold and numbers as `JSON.parse`
/// reads them.
pub fn safe(value: &Value) -> Value {
    match value {
        Value::String(text) => storable(text).into(),
        Value::Number(_) => serde_json::from_str(&js::stringify(value)).unwrap_or_default(),
        Value::Array(items) => items.iter().map(safe).collect(),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, field)| {
                let hidden = key.to_lowercase() == "body";
                let field = if hidden {
                    "[omitted]".into()
                } else {
                    safe(field)
                };
                (storable(key), field)
            })
            .collect(),
        other => other.clone(),
    }
}

/// Without U+0000, which no column takes.
fn storable(text: &str) -> String {
    text.replace('\0', "\u{fffd}")
}

/// `slice(0, units)`. The incumbent's driver, too, sends half a character as U+FFFD.
fn cut(text: &str, units: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(units).collect();
    String::from_utf16_lossy(&units)
}

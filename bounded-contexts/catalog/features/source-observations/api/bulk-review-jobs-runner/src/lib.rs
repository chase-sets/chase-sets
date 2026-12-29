//! Catalog's durable job lane for bulk review: the Source Observations an operator rejects,
//! defers, promotes or brings up to date together, the Catalog Merge Candidates of a scope that
//! they defer, and those of a scope that they promote to Items. See the README for what differs
//! from the incumbent.
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub mod candidate;
pub mod job;
pub mod observation;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod promotion;
#[cfg(test)]
mod tests;

/// What the asker reads of a unit whose job was not bound to the provider send window
/// it was asked in, where such windows may be armed.
pub const UNBOUND: &str = "Catalog provider-send window stopped (stale-binding).";

/// One stored event of a stream a review decides on.
#[derive(Debug, Clone, PartialEq)]
pub struct Event {
    pub kind: String,
    pub payload: Value,
}

/// Why a stored stream cannot be followed, in the words of the incumbent's own
/// check. None for a shape or an event that no Catalog command writes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unread(pub Option<String>);

impl From<&str> for Unread {
    fn from(words: &str) -> Self {
        Self(Some(words.to_owned()))
    }
}

/// What a review does with the one record of its unit.
#[derive(Debug, Clone, PartialEq)]
pub enum Decision {
    /// Its event, and how the unit ends once that is stored.
    Write(&'static str, Value, Outcome),
    /// Nothing is written.
    End(Outcome),
}

/// How a unit ended, but for whose it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub status: &'static str,
    /// The Catalog Item an observation belongs to.
    pub item: Option<String>,
    pub reason: Option<String>,
}

impl Outcome {
    pub fn done(status: &'static str) -> Self {
        let (item, reason) = (None, None);
        Self {
            status,
            item,
            reason,
        }
    }

    pub fn failed(words: impl Into<String>) -> Self {
        Self::told("failed", words)
    }

    fn told(status: &'static str, words: impl Into<String>) -> Self {
        Self {
            reason: Some(words.into()),
            ..Self::done(status)
        }
    }

    /// As its unit and its job store it.
    pub fn value(&self, member: &str, id: Option<&str>) -> Value {
        let mut value = json!({
            "status": self.status, "catalogItemId": self.item, "reason": self.reason,
        });
        if let Some(id) = id {
            value[member] = id.into();
        }
        value
    }
}

/// `assert(text.trim().length > 0, ...)`: the trimmed text.
fn required<'a>(text: &'a str, words: &str) -> Result<&'a str, String> {
    Some(js::trim(text))
        .filter(|text| !text.is_empty())
        .ok_or_else(|| words.to_owned())
}

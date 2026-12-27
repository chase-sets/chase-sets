//! What the other reads of an order allow one from the seller's order history to
//! record: `HistoryRule`, without the connection's cutoff.
use crate::{
    absorption::Facts,
    record::{HISTORY_PULL, Order, Record},
};
use serde_json::Value;
use std::collections::HashSet;

/// `orderObservationBound`: past it, a read records nothing new rather than
/// guess what the reads left out recorded.
pub const READS: usize = 100;

/// Another read of the same order.
#[derive(Debug, Clone, Default)]
pub struct Other {
    pub pull: Option<String>,
    pub sequence: i64,
    pub record: Option<Value>,
    /// The lines it has a sale for.
    pub sold: Vec<String>,
    /// The lines it began recording.
    pub started: Vec<String>,
}

impl Other {
    fn history(&self) -> bool {
        self.pull.as_deref() == Some(HISTORY_PULL)
    }

    /// Whether the order may have begun recording from it. A read of the history
    /// that has a sale it did not begin only agreed with the one that did.
    fn began(&self) -> bool {
        !self.started.is_empty() || (!self.history() && !self.sold.is_empty())
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Rule {
    /// A later read of the history exists, so this one only finishes the lines
    /// it began.
    pub superseded: bool,
    /// The lines another read has a sale for or began recording.
    pub recorded: HashSet<String>,
    /// The order began recording from a read with other lines, so this one
    /// records no new sale.
    pub changed: bool,
}

impl Rule {
    /// `others` holds one more than `READS` when there are that many.
    pub fn of(order: &Order<'_>, sequence: i64, others: &[Other]) -> Self {
        let facts = Facts::of(order);
        let same = |other: &Other| {
            let record = other.record.as_ref().and_then(Record::read);
            matches!(record, Some(Record::Order(order)) if Facts::of(&order) == facts)
        };
        let later = |other: &Other| other.history() && other.sequence > sequence;
        let lines = |other: &Other| {
            other
                .sold
                .iter()
                .chain(&other.started)
                .cloned()
                .collect::<Vec<_>>()
        };
        Self {
            superseded: others.iter().any(later),
            recorded: others.iter().flat_map(lines).collect(),
            changed: others.len() > READS
                || others.iter().any(|other| other.began() && !same(other)),
        }
    }
}

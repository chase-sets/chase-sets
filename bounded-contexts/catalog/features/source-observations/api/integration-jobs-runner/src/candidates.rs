//! The Catalog Merge Candidates of an import that belongs to a sync run: each says which Source
//! Observations are one card, and what its Item would be made of them.
//! `persistCatalogMergeCandidatesFromObservations`.
pub mod matching;
pub mod plan;
pub mod references;
pub mod stored;
#[cfg(test)]
mod tests;

use serde_json::Value;
use std::sync::Arc;

pub const STREAM: &str = "catalog.merge-candidate-";
/// The statuses in which an observation takes part.
pub const MATCHED: [&str; 3] = ["observed", "changed", "promoted"];

/// `SourceObservationListRow`, as far as a candidate asks for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Row {
    pub id: String,
    pub run: Option<String>,
    pub provider: String,
    pub external: String,
    pub language: String,
    pub hash: String,
    pub profile: String,
    pub version: String,
    pub fingerprint: String,
    pub observed_at: String,
    pub normalized: Arc<Value>,
    pub status: String,
    /// The Item it was promoted to.
    pub item: Option<String>,
}

/// A candidate that observations come to: its id and its `CatalogMergeCandidateReviewSnapshot`,
/// which is shared, for a set has thousands of them.
#[derive(Debug, Clone, PartialEq)]
pub struct Proposed {
    pub id: String,
    pub snapshot: Arc<Value>,
}

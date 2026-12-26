//! The `channels.connector-transport` policy, as far as this job reads it.
use crate::snapshot::{Limits, whole};
use serde_json::Value;

pub const KEY: &str = "channels.connector-transport";
/// The incumbent's fallback.
pub(crate) const DEFAULT: Limits = Limits {
    records: 100_000,
    bytes: 33_554_432,
};
/// Every member with its bounds. Older documents leave the last one out.
pub(crate) const MEMBERS: [(&str, i64, i64); 6] = [
    ("leaseMs", 60_000, 7_200_000),
    ("pollWindowSeconds", 1, 3_600),
    ("maxOperationsPerClaim", 1, 1_000_000),
    ("maxIngestBytes", 1_048_576, 134_217_728),
    ("maxIngestRecords", 1, 1_000_000),
    ("liveExportIntervalSeconds", 60, 86_400),
];

/// The most an export may hold. None is a document `decodeConnectorPolicy`
/// refuses, whichever of its members is wrong.
pub fn limits(document: Option<&Value>) -> Option<Limits> {
    let Some(document) = document else {
        return Some(DEFAULT);
    };
    let document = document.as_object()?;
    let known = |key: &String| MEMBERS.iter().any(|(name, ..)| name == key);
    if !document.keys().all(known) {
        return None;
    }
    let member = |(name, least, most): (&str, i64, i64)| whole(document.get(name)?, least, most);
    let [lease, poll, operations, bytes, records, interval] = MEMBERS;
    for required in [lease, poll, operations] {
        member(required)?;
    }
    if document.contains_key(interval.0) {
        member(interval)?;
    }
    Some(Limits {
        records: member(records)?,
        bytes: member(bytes)?,
    })
}

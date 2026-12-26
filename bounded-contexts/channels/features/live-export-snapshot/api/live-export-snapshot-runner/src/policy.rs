//! The `channels.connector-transport` policy, as far as this job and the outbound
//! lanes read it.
use crate::snapshot::{Limits, whole};
use serde_json::Value;

pub const KEY: &str = "channels.connector-transport";
/// The incumbent's fallback.
pub(crate) const DEFAULT: Limits = Limits {
    records: 100_000,
    bytes: 33_554_432,
};
const DEFAULT_LEASE_MS: i64 = 1_800_000;
const DEFAULT_INTERVAL_SECONDS: i64 = 21_600;
/// Every member with its bounds. Older documents leave the last one out.
pub(crate) const MEMBERS: [(&str, i64, i64); 6] = [
    ("leaseMs", 60_000, 7_200_000),
    ("pollWindowSeconds", 1, 3_600),
    ("maxOperationsPerClaim", 1, 1_000_000),
    ("maxIngestBytes", 1_048_576, 134_217_728),
    ("maxIngestRecords", 1, 1_000_000),
    ("liveExportIntervalSeconds", 60, 86_400),
];

/// What the policy says of Live exports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Exports {
    /// How long the extension may hold a claim.
    pub lease_ms: i64,
    /// How often a connection's Live inventory is read.
    pub interval_seconds: i64,
    pub limits: Limits,
}

/// The most an export may hold. None is a document `decodeConnectorPolicy`
/// refuses, whichever of its members is wrong.
pub fn limits(document: Option<&Value>) -> Option<Limits> {
    exports(document).map(|exports| exports.limits)
}

/// `decodeConnectorPolicy`, None where it throws.
pub fn exports(document: Option<&Value>) -> Option<Exports> {
    let Some(document) = document else {
        return Some(Exports {
            lease_ms: DEFAULT_LEASE_MS,
            interval_seconds: DEFAULT_INTERVAL_SECONDS,
            limits: DEFAULT,
        });
    };
    let document = document.as_object()?;
    let known = |key: &String| MEMBERS.iter().any(|(name, ..)| name == key);
    if !document.keys().all(known) {
        return None;
    }
    let member = |(name, least, most): (&str, i64, i64)| whole(document.get(name)?, least, most);
    let [lease, poll, operations, bytes, records, interval] = MEMBERS;
    for required in [poll, operations] {
        member(required)?;
    }
    Some(Exports {
        lease_ms: member(lease)?,
        interval_seconds: if document.contains_key(interval.0) {
            member(interval)?
        } else {
            DEFAULT_INTERVAL_SECONDS
        },
        limits: Limits {
            records: member(records)?,
            bytes: member(bytes)?,
        },
    })
}

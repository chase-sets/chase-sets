//! How old the seller's newest Live exports are, which says whether a run can
//! compare anything with them.
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::{js, time};
use serde_json::Value;

/// The finding that the exports cannot be compared with, and its member.
pub const FINDING: &str = "snapshot-age";
pub const MEMBER: &str = "finding:snapshot-age";

/// One Live export. Its times are milliseconds since the epoch.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Snapshot {
    pub id: String,
    pub generation: i64,
    pub ingested: i64,
    pub captured: i64,
    /// Who says when it was captured.
    pub source: String,
}

/// `evaluateSnapshotAge` of the newest exports: why the last one is not to be
/// compared with, or none when it is.
pub fn refused(newest: &[Snapshot], now: i64, max_age_ms: i64) -> Option<&'static str> {
    let Some(latest) = newest.first() else {
        return Some("snapshot-missing");
    };
    for snapshot in newest.iter().take(2) {
        // When an export arrived says nothing of its age.
        if !["operator-declared", "connector-captured"].contains(&snapshot.source.as_str()) {
            return Some("snapshot-capture-unattributed");
        }
        if snapshot.captured > snapshot.ingested || snapshot.captured > now {
            return Some("snapshot-capture-future");
        }
    }
    if newest
        .get(1)
        .is_some_and(|previous| latest.captured <= previous.captured)
    {
        return Some("snapshot-capture-not-increasing");
    }
    (now - latest.captured > max_age_ms).then_some("snapshot-capture-stale")
}

/// The digest of the reason and of the exports it was read from, as
/// `JSON.stringify` writes them. None is an export of a year past 9999.
pub fn fingerprint(reason: &str, newest: &[Snapshot]) -> Option<String> {
    let text = |text: &str| js::stringify(&Value::from(text));
    let mut snapshots = Vec::with_capacity(newest.len());
    for snapshot in newest {
        snapshots.push(format!(
            r#"{{"snapshotId":{},"snapshotGeneration":{},"ingestedAt":"{}","capturedAt":"{}","capturedAtSource":{}}}"#,
            text(&snapshot.id),
            snapshot.generation,
            time::iso(snapshot.ingested)?,
            time::iso(snapshot.captured)?,
            text(&snapshot.source),
        ));
    }
    let (reason, snapshots) = (text(reason), snapshots.join(","));
    Some(sha256(&format!("[{reason},[{snapshots}]]")))
}

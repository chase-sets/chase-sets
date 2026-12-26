//! The `channels.reconciliation` policy, as far as this job reads it.
use serde_json::Value;

pub const KEY: &str = "channels.reconciliation";
/// The incumbent's fallback for `backdatingAttentionAfterMs`.
const BACKDATING_AFTER_MS: i64 = 21_600_000;
/// Every member with its bounds. Older documents leave the last one out.
pub(crate) const MEMBERS: [(&str, i64, i64); 8] = [
    ("cadenceMs", 60_000, 86_400_000),
    ("saleLookbackMs", 3_600_000, 7_776_000_000),
    ("backdatingAttentionAfterMs", 0, 7_776_000_000),
    ("gapPersistenceRuns", 1, 100),
    ("maxListingsPerRun", 1, 100_000),
    ("maxSaleLinesPerRun", 1, 100_000),
    ("attentionListingLimit", 1, 1_000),
    ("snapshotMaxAgeMs", 1, 7_776_000_000),
];

/// How long after an order was made its sale is still recorded without asking
/// the seller to look. None is a document `decodeChannelReconciliationPolicy`
/// refuses, whichever of its members is wrong.
pub fn backdating_after(document: Option<&Value>) -> Option<i64> {
    let Some(document) = document else {
        return Some(BACKDATING_AFTER_MS);
    };
    let document = document.as_object()?;
    let older = !document.contains_key(MEMBERS[7].0);
    let members = &MEMBERS[..MEMBERS.len() - usize::from(older)];
    if document.len() != members.len() {
        return None;
    }
    let mut after = None;
    for (name, least, most) in members {
        let value = document.get(*name)?.as_f64()?;
        if value.fract() != 0.0 || value < *least as f64 || value > *most as f64 {
            return None;
        }
        if *name == "backdatingAttentionAfterMs" {
            after = Some(value as i64);
        }
    }
    after
}

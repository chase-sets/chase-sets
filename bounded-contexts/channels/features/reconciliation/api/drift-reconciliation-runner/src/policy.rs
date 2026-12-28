//! The policies a run reads: `channels.reconciliation`, which sets its pace and
//! its limits, and the operators' `channels.outbound-kill-switch`.
use crate::whole;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

pub const KEY: &str = "channels.reconciliation";
pub const KILL_SWITCH: &str = "channels.outbound-kill-switch";
/// Every member with its bounds and the incumbent's fallback. Older documents
/// leave the last one out.
pub(crate) const MEMBERS: [(&str, i64, i64, i64); 8] = [
    ("cadenceMs", 60_000, 86_400_000, 900_000),
    ("saleLookbackMs", 3_600_000, 7_776_000_000, 86_400_000),
    ("backdatingAttentionAfterMs", 0, 7_776_000_000, 21_600_000),
    ("gapPersistenceRuns", 1, 100, 3),
    ("maxListingsPerRun", 1, 100_000, 50_000),
    ("maxSaleLinesPerRun", 1, 100_000, 5_000),
    ("attentionListingLimit", 1, 1_000, 100),
    ("snapshotMaxAgeMs", 1, 7_776_000_000, 86_400_000),
];
/// The most entries a kill switch lists of one kind, and the longest of them.
const HELD: (usize, usize) = (1_000, 128);

/// What this job reads of the policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Policy {
    pub cadence_ms: i64,
    pub listings: i64,
    pub sale_lines: i64,
    pub snapshot_max_age_ms: i64,
}

impl Policy {
    /// None is a document `decodeChannelReconciliationPolicy` refuses, whichever
    /// of its members is wrong.
    pub fn read(document: Option<&Value>) -> Option<Self> {
        let mut values = MEMBERS.map(|(.., fallback)| fallback);
        if let Some(document) = document {
            let document = document.as_object()?;
            let named = MEMBERS.len() - usize::from(!document.contains_key(MEMBERS[7].0));
            if document.len() != named {
                return None;
            }
            for (value, (name, least, most, _)) in values.iter_mut().zip(MEMBERS).take(named) {
                *value = whole(document.get(name)?, least, most)?;
            }
        }
        let [
            cadence_ms,
            _,
            _,
            _,
            listings,
            sale_lines,
            _,
            snapshot_max_age_ms,
        ] = values;
        Some(Self {
            cadence_ms,
            listings,
            sale_lines,
            snapshot_max_age_ms,
        })
    }
}

/// The providers and the connections operators keep from sending anything.
#[derive(Debug, Default, PartialEq)]
pub struct KillSwitch {
    providers: Vec<String>,
    connections: Vec<String>,
}

impl KillSwitch {
    /// None is a document `decodeChannelOutboundKillSwitchPolicy` refuses, which
    /// holds every connection.
    pub fn read(document: Option<&Value>) -> Option<Self> {
        let Some(document) = document else {
            return Some(Self::default());
        };
        let document = document.as_object().filter(|members| members.len() == 2)?;
        Some(Self {
            providers: ascending(document, "heldProviderKeys")?,
            connections: ascending(document, "heldConnectionIds")?,
        })
    }

    pub fn holds(&self, provider: &str, connection: &str) -> bool {
        self.providers.iter().any(|held| held == provider)
            || self.connections.iter().any(|held| held == connection)
    }
}

/// `boundedSortedStrings`: each text once, in the order JavaScript's `<` has them.
fn ascending(document: &Map<String, Value>, key: &str) -> Option<Vec<String>> {
    let entries = document.get(key)?.as_array()?;
    let bounded = |entry: &Value| {
        let entry = entry.as_str()?;
        (1..=HELD.1)
            .contains(&js::length(entry))
            .then(|| entry.to_owned())
    };
    let entries: Vec<String> = entries.iter().map(bounded).collect::<Option<_>>()?;
    let ordered = entries.is_sorted_by(|a, b| a.encode_utf16().lt(b.encode_utf16()));
    (entries.len() <= HELD.0 && ordered).then_some(entries)
}

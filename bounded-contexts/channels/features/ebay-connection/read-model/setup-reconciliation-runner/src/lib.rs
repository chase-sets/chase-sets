//! The leased replay pass of Channels' eBay seller setup cycles, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored fact passes the incumbent's codec
//! and then joins its connection's history, read from Channels' own event store
//! with the connection's stream locked. See the README for what it does not
//! cover.
use chase_sets_channels_connection_runner::{activated, connection_only};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub use chase_sets_channels_connection_runner::{ACTIVATED, CONNECTED, DISCONNECTED};

pub const SUBSCRIPTION: &str = "channels.ebay-seller-setup-reconciliation";
pub const PROJECTION: &str = "ebay-seller-setup-reconciliation";
pub const CHECKPOINT: &str = "ebay-seller-setup-reconciliation:channels:v1";
pub const LEASE: &str = "projection-group:channels.ebay-seller-setup-reconciliation";
pub const SELECTED: &str = "channels.ebay-seller-setup.selected";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 3] = [ACTIVATED, DISCONNECTED, SELECTED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["channels."];
/// The group's `ownedTables`. Its reset keeps them.
pub const OWNED_TABLES: &[&str] = &[
    "channels_ebay_setup_lifecycle",
    "channels_ebay_setup_cycles",
];
/// `ebaySellerSetupReconciliationPolicy`'s default cadence, which the
/// incumbent handlers use whatever policy is published.
pub const CADENCE_SECONDS: &str = "86400";
/// `ebaySellerSetupFallbackRevision`: the runner that claims a cycle settles
/// its policy revision.
pub const FALLBACK_REVISION: &str = "fallback";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "channels",
    target: "channels",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "ebay seller setup mutation rejected",
    interrupted: "ebay seller setup transaction interrupted",
};

/// What a handled fact asks of its connection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Work {
    /// A seller chose their eBay setup: the connection's next generation.
    Selected { connection: String, generation: i64 },
    /// A connection finished setup.
    Activated { connection: String },
    /// A connection ended.
    Disconnected { connection: String },
}

impl Work {
    pub fn connection(&self) -> &str {
        match self {
            Self::Selected { connection, .. }
            | Self::Activated { connection }
            | Self::Disconnected { connection } => connection,
        }
    }
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's codec throws, which quarantines the stream.
    Poison,
}

/// The stream of a connection's own facts.
pub fn connection_stream(connection: &str) -> String {
    format!("channels.connection-{connection}")
}

/// The stream of what its seller chose, whose version is the setup's generation.
pub fn selection_stream(connection: &str) -> String {
    format!("channels.ebay-seller-setup-{connection}")
}

/// The incumbent handler's work for a stored fact. `None`: another type, a
/// fact on a stream its data does not name, or a selection whose generation is
/// not its stream version.
pub fn plan(row: &Fact) -> Result<Option<Work>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    Ok(match kind {
        SELECTED => {
            let chosen = Selection::read(&row.payload).ok_or(Stop::Poison)?;
            (row.stream == selection_stream(&chosen.connection) && row.version == chosen.generation)
                .then_some(Work::Selected {
                    connection: chosen.connection,
                    generation: chosen.generation,
                })
        }
        ACTIVATED => {
            let id = activated(data).ok_or(Stop::Poison)?.connection;
            (row.stream == connection_stream(id)).then(|| Work::Activated {
                connection: id.to_owned(),
            })
        }
        _ => {
            let id = connection_only(data).ok_or(Stop::Poison)?;
            (row.stream == connection_stream(id)).then(|| Work::Disconnected {
                connection: id.to_owned(),
            })
        }
    })
}

/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// What a seller chose at eBay (`SetupSelection`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    pub connection: String,
    pub generation: i64,
    /// One policy of each of eBay's three kinds, with its kind, in the order they were
    /// chosen in.
    pub policies: Vec<(String, Chosen)>,
    /// The eBay location of each storage location. Two may share one.
    pub locations: Vec<Pair>,
}

/// A storage location and the eBay location its stock is sold from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub storage: String,
    pub location: Chosen,
}

/// One thing a seller chose, and the fingerprint of what eBay said of it then.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Chosen {
    pub id: String,
    pub fingerprint: String,
}

impl Selection {
    /// `parseSetupSelection`. `None` is a throw.
    pub fn read(selection: &Value) -> Option<Self> {
        let data = selection.as_object()?;
        closed(
            data,
            &[
                "connectionId",
                "setupGeneration",
                "policies",
                "locationPairs",
            ],
        )?;
        let connection = id(data, "connectionId")?;
        let generation = data
            .get("setupGeneration")?
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (1.0..=MAX_SAFE).contains(n))?;
        let listed = data.get("policies")?.as_array()?;
        let mut kinds = BTreeSet::new();
        let mut policies = Vec::with_capacity(listed.len());
        for policy in listed {
            let policy = policy.as_object()?;
            closed(policy, &["policyType", "policyId", "materialFingerprint"])?;
            let kind = policy
                .get("policyType")?
                .as_str()
                .filter(|v| matches!(*v, "fulfillment" | "payment" | "return"))?;
            kinds.insert(kind);
            policies.push((kind.to_owned(), chosen(policy, "policyId")?));
        }
        let paired = data.get("locationPairs")?.as_array()?;
        let mut pairs = BTreeSet::new();
        let mut locations = Vec::with_capacity(paired.len());
        for pair in paired {
            let pair = pair.as_object()?;
            closed(
                pair,
                &[
                    "storageLocationId",
                    "merchantLocationKey",
                    "materialFingerprint",
                ],
            )?;
            let location = chosen(pair, "merchantLocationKey")?;
            let storage = id(pair, "storageLocationId")?;
            pairs.insert((storage, location.id.clone()));
            locations.push(Pair {
                storage: storage.to_owned(),
                location,
            });
        }
        let valid = listed.len() == 3
            && kinds.len() == 3
            && (1..=200).contains(&locations.len())
            && pairs.len() == locations.len();
        valid.then(|| Self {
            connection: connection.to_owned(),
            // A whole number up to MAX_SAFE_INTEGER is exact in both types.
            generation: generation as i64,
            policies,
            locations,
        })
    }
}

fn chosen(data: &Map<String, Value>, name: &str) -> Option<Chosen> {
    Some(Chosen {
        id: id(data, name)?.to_owned(),
        fingerprint: fingerprint(data)?.to_owned(),
    })
}

/// The selection's `closed`: exactly these fields.
fn closed(data: &Map<String, Value>, keys: &[&str]) -> Option<()> {
    (data.len() == keys.len() && keys.iter().all(|key| data.contains_key(*key))).then_some(())
}

/// The selection's `id`: 1 to 256 UTF-16 code units without a C0 control.
fn id<'a>(data: &'a Map<String, Value>, name: &str) -> Option<&'a str> {
    data.get(name)?
        .as_str()
        .filter(|text| (1..=256).contains(&js::length(text)) && !text.chars().any(|c| c < '\u{20}'))
}

/// `/^v1:[a-f0-9]{64}$/`
fn fingerprint(data: &Map<String, Value>) -> Option<&str> {
    let text = data.get("materialFingerprint")?.as_str()?;
    let digits = text.strip_prefix("v1:")?;
    (digits.len() == 64
        && digits
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
    .then_some(text)
}

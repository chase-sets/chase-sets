//! The leased Catalog source observation replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored fact becomes the
//! writes of the incumbent `buildSourceObservationProjectionHandlers`, then
//! the Catalog admin invalidation patch its wrapper records. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use observations::{Chunk, Scoped};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod candidates;
pub mod observations;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-source-observation-projection";
pub const PROJECTION: &str = "catalog-source-observation-projection";
pub const CHECKPOINT: &str = "catalog-source-observation-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-source-observation-projection";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 23] = [
    "catalog.merge-candidate.created",
    "catalog.merge-candidate.deferred",
    "catalog.merge-candidate.ignored",
    "catalog.merge-candidate.marked-stale",
    "catalog.merge-candidate.observation-added",
    "catalog.merge-candidate.observation-removed",
    "catalog.merge-candidate.promoted",
    "catalog.merge-candidate.promotion-applied",
    "catalog.merge-candidate.refreshed",
    "catalog.merge-candidate.split",
    "catalog.merge-candidate.superseded",
    "catalog.merge-candidate.updated",
    CHANGED,
    "catalog.source-observation.deferred",
    EVIDENCE_CHUNK,
    "catalog.source-observation.promoted",
    "catalog.source-observation.promotion-plan-recorded",
    RECORDED,
    "catalog.source-observation.reference-promoted",
    "catalog.source-observation.reference-promotion-plan-recorded",
    REFRESHED,
    "catalog.source-observation.rejected",
    PAYLOAD_CHUNK,
];
pub const RECORDED: &str = "catalog.source-observation.recorded";
pub const CHANGED: &str = "catalog.source-observation.changed";
pub const REFRESHED: &str = "catalog.source-observation.refreshed";
pub const PAYLOAD_CHUNK: &str = "catalog.source-observation.source-payload-chunk-recorded";
pub const EVIDENCE_CHUNK: &str = "catalog.source-observation.normalized-evidence-chunk-recorded";
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
pub const OBSERVATION_STREAM_PREFIX: &str = "catalog.source-observation-";
pub const CANDIDATE_STREAM_PREFIX: &str = "catalog.merge-candidate-";
/// `SOURCE_OBSERVATION_PAYLOAD_ENCODING`.
pub const ENCODING: &str = "json-utf8-base64-v1";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "source-observations";
/// The group's `ownedTables`, and the incumbent's default reset over them.
/// The two payload assembly tables are not among them.
pub const OWNED_TABLES: &[&str] = &[
    "catalog_source_observations",
    "catalog_source_observation_integration_scope_summaries",
    "catalog_merge_candidates",
    "catalog_merge_candidate_observations",
];
pub const TRUNCATE: &str = "TRUNCATE TABLE catalog_source_observations, catalog_source_observation_integration_scope_summaries, catalog_merge_candidates, catalog_merge_candidate_observations";

/// A fact aggregates every observation of its integration scope, and may
/// rewrite a payload of several megabytes, so the limits are longer than a
/// single-row group's.
pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(30).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(20).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(60),
    rejected: "catalog source observation mutation rejected",
    interrupted: "catalog source observation transaction interrupted",
};

/// A fact this port does not write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream. The throw
    /// comes whatever it bound before, so it outranks the stall below.
    Poison,
    /// A shape no command writes and this port does not follow, such as an
    /// array bound directly: the group stalls until an operator hands it back
    /// to the incumbent.
    Unported(&'static str),
}

/// A bound value: `None` is SQL NULL, otherwise the text node-postgres sends
/// for the incumbent's value.
pub type Bind = Result<Option<String>, Stop>;

#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

impl Statement {
    pub fn new<const N: usize>(sql: &'static str, values: [Bind; N]) -> Result<Self, Stop> {
        let values = settle(values)?;
        Ok(Self { sql, values })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Statements(Vec<Statement>),
    Scoped(Scoped),
    Chunk(Chunk),
}

/// The incumbent's work for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Action>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    if let Some(action) = row.kind.strip_prefix("catalog.merge-candidate.") {
        return Ok(candidates::plan(action, data, row)?.map(Action::Statements));
    }
    match row.kind.strip_prefix("catalog.source-observation.") {
        Some(action) => observations::plan(action, data, row),
        None => Ok(None),
    }
}

/// Every value, or the throw among them, or the first stall.
pub fn settle<T>(values: impl IntoIterator<Item = Result<T, Stop>>) -> Result<Vec<T>, Stop> {
    let mut settled = Vec::new();
    let mut stall = None;
    for value in values {
        match value {
            Ok(value) => settled.push(value),
            Err(Stop::Poison) => return Err(Stop::Poison),
            Err(stop) => stall = stall.or(Some(stop)),
        }
    }
    stall.map_or(Ok(settled), Err)
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
pub fn bind(value: Option<&Value>, name: &'static str) -> Bind {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Unported(name)),
    })
}

/// `JSON.stringify(value)`: undefined binds NULL.
pub fn json_bind(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `value.name`, which throws on undefined and null.
pub fn read<'a>(value: Option<&'a Value>, name: &str) -> Result<Option<&'a Value>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(value) => Ok(value.get(name)),
    }
}

/// A value in a template literal.
pub fn text(value: Option<&Value>) -> Result<String, Stop> {
    match value {
        None => Ok("undefined".to_owned()),
        Some(Value::Null) => Ok("null".to_owned()),
        value => bind(value, "text").map(Option::unwrap_or_default),
    }
}

/// `shouldInvalidateSourceObservationEvent`: a chunked header records no
/// patch, and of its chunks only the last one does.
pub fn invalidates(row: &Fact) -> bool {
    match row.kind.as_str() {
        RECORDED | CHANGED | REFRESHED => {
            let counts = ["sourcePayloadChunkCount", "normalizedEvidenceChunkCount"];
            counts.iter().all(|count| row.payload.get(count).is_none())
        }
        PAYLOAD_CHUNK | EVIDENCE_CHUNK => {
            let number = |name| row.payload.get(name).and_then(Value::as_f64);
            matches!(
                (number("chunkIndex"), number("chunkCount")),
                (Some(index), Some(count)) if index + 1.0 == count
            )
        }
        _ => true,
    }
}

/// `catalogRealtimeTopics.adminSurface("source-observations")`.
pub fn admin_topic() -> String {
    format!("catalog:admin:{SURFACE}")
}

/// `createCatalogAdminInvalidationPatch` for a handled fact and its key. The
/// wrapper's `id` is `event.streamId || eventType`.
pub fn invalidation(row: &Fact) -> (String, Value) {
    let id = if row.stream.is_empty() {
        row.kind.as_str()
    } else {
        row.stream.as_str()
    };
    let key = format!("{SURFACE}:{id}");
    let patch = json!({
        "kind": "projection.patch",
        "context": "catalog",
        "projection": PROJECTION,
        "topics": [admin_topic()],
        "changes": [{
            "op": "summary",
            "entity": "catalog.adminProjection",
            "id": key,
            "value": { "surface": SURFACE, "id": id, "eventType": row.kind },
        }],
    });
    (key, patch)
}

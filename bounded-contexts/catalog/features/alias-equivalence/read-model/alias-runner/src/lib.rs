//! The leased Catalog alias projection replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored alias fact becomes the writes of the incumbent
//! `buildCatalogAliasProjectionHandlers`, with the values node-postgres would
//! bind: the alias row, the resolved-alias recompute work it enqueues, and the
//! Catalog admin invalidation patch its `withCatalogAdminRealtimeInvalidation`
//! wrapper records. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-alias-projection";
pub const PROJECTION: &str = "catalog-alias-projection";
pub const CHECKPOINT: &str = "catalog-alias-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-alias-projection";
pub const ACCEPTED: &str = "catalog.alias.accepted";
pub const PROPOSED: &str = "catalog.alias.proposed";
pub const REJECTED: &str = "catalog.alias.rejected";
pub const REVOKED: &str = "catalog.alias.revoked";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [ACCEPTED, PROPOSED, REJECTED, REVOKED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["catalog_item_aliases", "catalog_reference_record_aliases"];
/// `CATALOG_ALIAS_STREAM_PREFIX`, for `extractIdFromStreamId`.
pub const ALIAS_STREAM_PREFIX: &str = "catalog.alias-";
/// The admin surface the wrapper invalidates.
pub const SURFACE: &str = "catalog-aliases";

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
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog alias mutation rejected",
    interrupted: "catalog alias transaction interrupted",
};

/// `upsertCatalogItemAlias`, for a proposed alias whose target kind is `catalog-item`.
pub const ITEM_UPSERT_SQL: &str = r#"INSERT INTO catalog_item_aliases (
       alias_hash,
       catalog_item_id,
       target_field,
       alias_text,
       normalized_alias_text,
       alias_language_code,
       source_language_code,
       alias_type,
       confidence,
       review_status,
       provider_key,
       observation_id,
       source_category,
       source_profile_key,
       source_profile_version,
       mapping_fingerprint,
       evidence,
       last_actor,
       last_reason,
       policy_version,
       proposed_at,
       reviewed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NULL, $19, $20, $21, $20)
     ON CONFLICT (alias_hash) DO UPDATE SET
       catalog_item_id = EXCLUDED.catalog_item_id,
       target_field = EXCLUDED.target_field,
       alias_text = EXCLUDED.alias_text,
       source_language_code = EXCLUDED.source_language_code,
       confidence = EXCLUDED.confidence,
       review_status = EXCLUDED.review_status,
       observation_id = EXCLUDED.observation_id,
       source_profile_key = EXCLUDED.source_profile_key,
       source_profile_version = EXCLUDED.source_profile_version,
       mapping_fingerprint = EXCLUDED.mapping_fingerprint,
       evidence = EXCLUDED.evidence,
       last_actor = EXCLUDED.last_actor,
       policy_version = EXCLUDED.policy_version,
       reviewed_at = EXCLUDED.reviewed_at,
       updated_at = EXCLUDED.updated_at"#;
/// `upsertReferenceRecordAlias`, for any other proposed alias.
pub const REFERENCE_UPSERT_SQL: &str = r#"INSERT INTO catalog_reference_record_aliases (
       alias_hash,
       reference_record_id,
       type_key,
       alias_text,
       normalized_alias_text,
       alias_language_code,
       source_language_code,
       alias_type,
       confidence,
       review_status,
       provider_key,
       observation_id,
       source_category,
       source_profile_key,
       source_profile_version,
       mapping_fingerprint,
       evidence,
       last_actor,
       last_reason,
       policy_version,
       proposed_at,
       reviewed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, NULL, $19, $20, $21, $20)
     ON CONFLICT (alias_hash) DO UPDATE SET
       reference_record_id = EXCLUDED.reference_record_id,
       type_key = EXCLUDED.type_key,
       alias_text = EXCLUDED.alias_text,
       source_language_code = EXCLUDED.source_language_code,
       confidence = EXCLUDED.confidence,
       review_status = EXCLUDED.review_status,
       observation_id = EXCLUDED.observation_id,
       source_profile_key = EXCLUDED.source_profile_key,
       source_profile_version = EXCLUDED.source_profile_version,
       mapping_fingerprint = EXCLUDED.mapping_fingerprint,
       evidence = EXCLUDED.evidence,
       last_actor = EXCLUDED.last_actor,
       policy_version = EXCLUDED.policy_version,
       reviewed_at = EXCLUDED.reviewed_at,
       updated_at = EXCLUDED.updated_at"#;
/// `applyAliasReview` on `catalog_item_aliases`.
pub const ITEM_REVIEW_SQL: &str = r#"UPDATE catalog_item_aliases
       SET review_status = $2,
           last_actor = $3,
           last_reason = $4,
           policy_version = $5,
           reviewed_at = $6,
           updated_at = $6
       WHERE alias_hash = $1"#;
/// `applyAliasReview` on `catalog_reference_record_aliases`.
pub const REFERENCE_REVIEW_SQL: &str = r#"UPDATE catalog_reference_record_aliases
       SET review_status = $2,
           last_actor = $3,
           last_reason = $4,
           policy_version = $5,
           reviewed_at = $6,
           updated_at = $6
       WHERE alias_hash = $1"#;
/// `enqueueAliasRecomputeForStream`'s Catalog Item route.
pub const ITEM_LOOKUP_SQL: &str =
    r#"SELECT catalog_item_id FROM catalog_item_aliases WHERE alias_hash = $1"#;
/// `enqueueAliasRecomputeForStream`'s Reference Record route.
pub const REFERENCE_LOOKUP_SQL: &str =
    r#"SELECT reference_record_id FROM catalog_reference_record_aliases WHERE alias_hash = $1"#;
/// `enqueueAliasRecomputeWork` on `catalog_item_alias_recompute_work`.
pub const ITEM_ENQUEUE_SQL: &str = r#"INSERT INTO catalog_item_alias_recompute_work (
       catalog_item_id,
       reason,
       source_event_type,
       source_stream_id,
       source_recorded_at,
       status,
       attempts,
       last_error,
       available_at,
       updated_at,
       completed_at
     )
     SELECT target_id, $2, $3, $4, $5, 'pending', 0, NULL, now(), now(), NULL
     FROM unnest($1::text[]) AS target_id
     ON CONFLICT (catalog_item_id) DO UPDATE SET
       reason = EXCLUDED.reason,
       source_event_type = EXCLUDED.source_event_type,
       source_stream_id = EXCLUDED.source_stream_id,
       source_recorded_at = EXCLUDED.source_recorded_at,
       status = 'pending',
       attempts = 0,
       last_error = NULL,
       available_at = now(),
       updated_at = now(),
       completed_at = NULL"#;
/// `enqueueAliasRecomputeWork` on `catalog_reference_record_alias_recompute_work`.
pub const REFERENCE_ENQUEUE_SQL: &str = r#"INSERT INTO catalog_reference_record_alias_recompute_work (
       reference_record_id,
       reason,
       source_event_type,
       source_stream_id,
       source_recorded_at,
       status,
       attempts,
       last_error,
       available_at,
       updated_at,
       completed_at
     )
     SELECT target_id, $2, $3, $4, $5, 'pending', 0, NULL, now(), now(), NULL
     FROM unnest($1::text[]) AS target_id
     ON CONFLICT (reference_record_id) DO UPDATE SET
       reason = EXCLUDED.reason,
       source_event_type = EXCLUDED.source_event_type,
       source_stream_id = EXCLUDED.source_stream_id,
       source_recorded_at = EXCLUDED.source_recorded_at,
       status = 'pending',
       attempts = 0,
       last_error = NULL,
       available_at = now(),
       updated_at = now(),
       completed_at = NULL"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream:
    /// `extractIdFromStreamId` on a stream without the alias prefix, a
    /// nullish `target` or `provenance` member read, `requireTargetId` on
    /// a Catalog Item alias without a truthy `targetId`, or `trim` on a
    /// truthy `targetId` that is not a string. Every such throw comes from
    /// the payload alone, so it is decided before any write.
    Poison,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls.
    ObjectBind(&'static str),
}

/// Which alias and recompute tables a target routes to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    CatalogItem,
    ReferenceRecord,
}

impl Target {
    pub fn enqueue_sql(self) -> &'static str {
        match self {
            Target::CatalogItem => ITEM_ENQUEUE_SQL,
            Target::ReferenceRecord => REFERENCE_ENQUEUE_SQL,
        }
    }
}

/// The incumbent handler's writes for a stored fact.
#[derive(Debug, PartialEq)]
pub enum Plan {
    /// `catalog.alias.proposed`: the alias upsert, then the recompute work
    /// for the event's target when it has one.
    Proposed {
        upsert: Statement,
        enqueue: Option<Statement>,
    },
    /// Accepted, rejected or revoked: the review update on both alias
    /// tables (`values` binds each), then the recompute work for the target
    /// the stored alias row names, found with [`ITEM_LOOKUP_SQL`] and then
    /// [`REFERENCE_LOOKUP_SQL`] and enqueued with [`enqueue`] and no source
    /// event type.
    Reviewed {
        alias_hash: String,
        values: Vec<Option<String>>,
        reason: &'static str,
        stream: String,
        recorded_at: String,
    },
}

/// The incumbent's writes for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Plan>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, &row.stream, data, &row.recorded_at).map(Some)
}

/// node-postgres's `prepareValue` for a value: undefined and null bind NULL,
/// a string as itself, a number or boolean through `String`. Arrays and
/// objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// `JSON.stringify(value)`: undefined binds NULL, anything else its text.
/// It is written to a jsonb column, so member order is immaterial.
pub fn stringify(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `extractIdFromStreamId(event.streamId, CATALOG_ALIAS_STREAM_PREFIX)`.
pub fn alias_hash(stream: &str) -> Result<String, Stop> {
    stream
        .strip_prefix(ALIAS_STREAM_PREFIX)
        .map(str::to_owned)
        .ok_or(Stop::Poison)
}

/// JavaScript truthiness of a parsed payload value (`undefined` is `None`).
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

/// A member read on a payload value that is not nullish. A string, number,
/// boolean or array has none of the members the handlers read (`kind`,
/// `targetId`, `targetKey` and the provenance keys), so each reads
/// `undefined`.
fn member<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.as_object().and_then(|object| object.get(name))
}

/// A member read that throws on a nullish holder.
fn holder<'a>(data: &'a Map<String, Value>, name: &str) -> Result<&'a Value, Stop> {
    match data.get(name) {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(value) => Ok(value),
    }
}

/// node-postgres's `arrayString` for an array of strings, as
/// `unnest($1::text[])` receives it: each element quoted with its
/// backslashes and double quotes escaped.
pub fn text_array(items: &[&str]) -> String {
    let elements: Vec<String> = items
        .iter()
        .map(|item| format!("\"{}\"", item.replace('\\', "\\\\").replace('"', "\\\"")))
        .collect();
    format!("{{{}}}", elements.join(","))
}

/// `enqueueAliasRecomputeWork` for one target id: the trimmed id, or no
/// statement when it trims to nothing. `event_type` is the source's
/// `eventType ?? null`.
pub fn enqueue(
    target: Target,
    id: &str,
    reason: &'static str,
    event_type: Option<&'static str>,
    stream: &str,
    recorded_at: &str,
) -> Option<Statement> {
    let id = js::trim(id);
    if id.is_empty() {
        return None;
    }
    Some(Statement {
        sql: target.enqueue_sql(),
        values: vec![
            Some(text_array(&[id])),
            Some(reason.to_owned()),
            event_type.map(str::to_owned),
            Some(stream.to_owned()),
            Some(recorded_at.to_owned()),
        ],
    })
}

/// The writes for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    stream: &str,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Plan, Stop> {
    let reason = match kind {
        ACCEPTED => "alias-accepted",
        REJECTED => "alias-rejected",
        REVOKED => "alias-revoked",
        _ => return proposed(stream, data, recorded_at),
    };
    let alias_hash = alias_hash(stream)?;
    let values = vec![
        Some(alias_hash.clone()),
        bind(data.get("reviewStatus"), "reviewStatus")?,
        bind(data.get("actor"), "actor")?,
        bind(data.get("reason"), "reason")?,
        bind(data.get("policyVersion"), "policyVersion")?,
        Some(recorded_at.to_owned()),
    ];
    Ok(Plan::Reviewed {
        alias_hash,
        values,
        reason,
        stream: stream.to_owned(),
        recorded_at: recorded_at.to_owned(),
    })
}

fn proposed(stream: &str, data: &Map<String, Value>, recorded_at: &str) -> Result<Plan, Stop> {
    // Every throw of the incumbent comes from the payload: the target and
    // provenance reads and `requireTargetId` while it builds the bind list,
    // and `trim` in the enqueue after the upsert (which a throw rolls back).
    // Each is decided here, before any bind this port stalls on.
    let target = holder(data, "target")?;
    let provenance = holder(data, "provenance")?;
    let target_kind = match member(target, "kind") {
        Some(Value::String(kind)) if kind == "catalog-item" => Target::CatalogItem,
        _ => Target::ReferenceRecord,
    };
    let target_id = member(target, "targetId");
    if target_kind == Target::CatalogItem && !truthy(target_id) {
        return Err(Stop::Poison);
    }
    let enqueue_id = match target_id {
        _ if !truthy(target_id) => None,
        Some(Value::String(id)) => Some(id.as_str()),
        _ => return Err(Stop::Poison),
    };
    let reviewed_at = match data.get("reviewStatus") {
        Some(Value::String(status)) if status == "auto-accepted" => Some(recorded_at.to_owned()),
        _ => None,
    };
    let sql = match target_kind {
        Target::CatalogItem => ITEM_UPSERT_SQL,
        Target::ReferenceRecord => REFERENCE_UPSERT_SQL,
    };
    let upsert = Statement {
        sql,
        values: vec![
            bind(data.get("aliasHash"), "aliasHash")?,
            bind(target_id, "target.targetId")?,
            bind(member(target, "targetKey"), "target.targetKey")?,
            bind(data.get("aliasText"), "aliasText")?,
            bind(data.get("normalizedAliasText"), "normalizedAliasText")?,
            bind(data.get("aliasLanguageCode"), "aliasLanguageCode")?,
            bind(data.get("sourceLanguageCode"), "sourceLanguageCode")?,
            bind(data.get("aliasType"), "aliasType")?,
            bind(data.get("confidence"), "confidence")?,
            bind(data.get("reviewStatus"), "reviewStatus")?,
            bind(member(provenance, "providerKey"), "provenance.providerKey")?,
            bind(
                member(provenance, "observationId"),
                "provenance.observationId",
            )?,
            bind(
                member(provenance, "sourceCategory"),
                "provenance.sourceCategory",
            )?,
            bind(
                member(provenance, "sourceProfileKey"),
                "provenance.sourceProfileKey",
            )?,
            bind(
                member(provenance, "sourceProfileVersion"),
                "provenance.sourceProfileVersion",
            )?,
            bind(
                member(provenance, "mappingFingerprint"),
                "provenance.mappingFingerprint",
            )?,
            stringify(data.get("evidence")),
            bind(data.get("actor"), "actor")?,
            bind(data.get("policyVersion"), "policyVersion")?,
            Some(recorded_at.to_owned()),
            reviewed_at,
        ],
    };
    let enqueue = enqueue_id.and_then(|id| {
        enqueue(
            target_kind,
            id,
            "alias-proposed",
            Some(PROPOSED),
            stream,
            recorded_at,
        )
    });
    Ok(Plan::Proposed { upsert, enqueue })
}

/// `catalogRealtimeTopics.adminSurface("catalog-aliases")`.
pub fn admin_topic() -> String {
    format!("catalog:admin:{SURFACE}")
}

/// `createCatalogAdminInvalidationPatch` for a handled fact. The wrapper's
/// `id` is `event.streamId || eventType`.
pub fn invalidation(row: &Fact) -> (String, Value) {
    let id = if row.stream.is_empty() {
        row.kind.as_str()
    } else {
        row.stream.as_str()
    };
    let topic = admin_topic();
    let patch = json!({
        "kind": "projection.patch",
        "context": "catalog",
        "projection": PROJECTION,
        "topics": [topic],
        "changes": [{
            "op": "summary",
            "entity": "catalog.adminProjection",
            "id": format!("{SURFACE}:{id}"),
            "value": { "surface": SURFACE, "id": id, "eventType": row.kind },
        }],
    });
    (format!("{SURFACE}:{id}"), patch)
}

/// The surfaces `catalogAdminRealtimeSurfaces` lists.
pub const ADMIN_SURFACES: [&str; 11] = [
    "blueprints",
    "catalog-aliases",
    "catalog-items",
    "categories",
    "components",
    "dimensions",
    "display-templates",
    "fields",
    "reference-records",
    "reference-types",
    "source-observations",
];

/// `catalogRealtimeTopicPolicyManifest`'s one policy, `catalog-admin-surface`.
pub fn catalog_topic(topic: &str) -> bool {
    matches!(
        topic.split(':').collect::<Vec<_>>().as_slice(),
        ["catalog", "admin", surface] if ADMIN_SURFACES.contains(surface)
    )
}

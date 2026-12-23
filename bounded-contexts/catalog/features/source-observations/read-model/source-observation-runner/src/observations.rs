//! `buildSourceObservationProjectionHandlers`' own handlers: what each stored
//! source observation fact writes, and what a finished payload assembly does.
use crate::sql::*;
use crate::{
    Action, Bind, CHANGED, ENCODING, OBSERVATION_STREAM_PREFIX, RECORDED, REFRESHED, Statement,
    Stop, bind, json_bind, settle,
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

/// The two payloads an oversized observation is split into.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Half {
    Source,
    Evidence,
}

pub const HALVES: [Half; 2] = [Half::Source, Half::Evidence];

impl Half {
    pub const fn other(self) -> Self {
        match self {
            Self::Source => Self::Evidence,
            Self::Evidence => Self::Source,
        }
    }
    const fn inline(self) -> &'static str {
        match self {
            Self::Source => "sourcePayload",
            Self::Evidence => "normalized",
        }
    }
    const fn encoding(self) -> &'static str {
        match self {
            Self::Source => "sourcePayloadEncoding",
            Self::Evidence => "normalizedEvidenceEncoding",
        }
    }
    const fn count(self) -> &'static str {
        match self {
            Self::Source => "sourcePayloadChunkCount",
            Self::Evidence => "normalizedEvidenceChunkCount",
        }
    }
    const fn encoded(self) -> &'static str {
        match self {
            Self::Source => "encodedPayload",
            Self::Evidence => "encodedNormalizedEvidence",
        }
    }
    const fn header_sql(self) -> &'static str {
        match self {
            Self::Source => PAYLOAD_HEADER_SQL,
            Self::Evidence => EVIDENCE_HEADER_SQL,
        }
    }
    const fn chunk_sql(self) -> &'static str {
        match self {
            Self::Source => PAYLOAD_CHUNK_SQL,
            Self::Evidence => EVIDENCE_CHUNK_SQL,
        }
    }
    pub const fn read_sql(self) -> &'static str {
        match self {
            Self::Source => PAYLOAD_READ_SQL,
            Self::Evidence => EVIDENCE_READ_SQL,
        }
    }
    pub const fn delete_sql(self) -> &'static str {
        match self {
            Self::Source => PAYLOAD_DELETE_SQL,
            Self::Evidence => EVIDENCE_DELETE_SQL,
        }
    }
    /// Whether the header announces this half in chunks.
    pub fn chunked(self, data: &Map<String, Value>) -> bool {
        data.get(self.encoding()).and_then(Value::as_str) == Some(ENCODING)
    }
}

/// A write that may move an observation between integration scopes
/// (`projectObservationScopeChange`).
#[derive(Clone, Debug, PartialEq)]
pub struct Scoped {
    pub observation: Option<String>,
    pub write: Statement,
}

/// One appended chunk.
#[derive(Clone, Debug, PartialEq)]
pub struct Chunk {
    pub half: Half,
    pub observation: Option<String>,
    pub append: Statement,
    /// `chunkCount` when this is the last chunk of its half.
    pub completes: Option<f64>,
}

/// `action` is the fact's type after `catalog.source-observation.`.
pub fn plan(action: &str, data: &Map<String, Value>, row: &Fact) -> Result<Option<Action>, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Ok(Some(row.recorded_at.clone()));
    // extractIdFromStreamId throws on another prefix.
    let id = || {
        row.stream
            .strip_prefix(OBSERVATION_STREAM_PREFIX)
            .map(|id| Some(id.to_owned()))
            .ok_or(Stop::Poison)
    };
    let scoped = |write: Statement| {
        Action::Scoped(Scoped {
            observation: write.values[0].clone(),
            write,
        })
    };
    let promoted = |sql, target| {
        Statement::new(
            sql,
            [
                id(),
                member(target),
                member("promotedAt"),
                lowercase_marker(data, "promotionProfileKey"),
                marker(data, "promotionProfileVersion"),
                marker(data, "promotionPlanFingerprint"),
                recorded(),
            ],
        )
        .map(scoped)
    };
    let planned = |sql, target| {
        Statement::new(
            sql,
            [
                id(),
                member(target),
                member("promotionProfileKey"),
                member("promotionProfileVersion"),
                member("promotionPlanFingerprint"),
                recorded(),
            ],
        )
        .map(|statement| Action::Statements(vec![statement]))
    };
    Ok(Some(match action {
        "recorded" | "changed" | "refreshed" => record(&row.kind, data, &row.recorded_at)?,
        "source-payload-chunk-recorded" => chunk(Half::Source, data, &row.recorded_at)?,
        "normalized-evidence-chunk-recorded" => chunk(Half::Evidence, data, &row.recorded_at)?,
        "promoted" => promoted(PROMOTED_SQL, "catalogItemId")?,
        "reference-promoted" => promoted(REFERENCE_PROMOTED_SQL, "referenceRecordId")?,
        "promotion-plan-recorded" => planned(PLAN_SQL, "catalogItemId")?,
        "reference-promotion-plan-recorded" => planned(REFERENCE_PLAN_SQL, "referenceRecordId")?,
        "rejected" => scoped(Statement::new(
            REJECTED_SQL,
            [id(), member("reason"), recorded()],
        )?),
        "deferred" => scoped(Statement::new(
            DEFERRED_SQL,
            [id(), member("reviewStatus"), member("reason"), recorded()],
        )?),
        _ => return Ok(None),
    }))
}

/// `projectObservationRecordEvent`.
fn record(kind: &str, data: &Map<String, Value>, recorded_at: &str) -> Result<Action, Stop> {
    if HALVES.iter().all(|half| data.contains_key(half.inline())) {
        return materialized(kind, data, recorded_at).map(Action::Scoped);
    }
    let headers = settle(HALVES.iter().filter(|half| half.chunked(data)).map(|half| {
        let count = data.get(half.count());
        if integer(count).is_none_or(|count| count < 1.0) {
            return Err(Stop::Poison);
        }
        Statement::new(
            half.header_sql(),
            [
                bind(data.get("observationId"), "observationId"),
                bind(data.get("sourceRecordHash"), "sourceRecordHash"),
                Ok(Some(kind.to_owned())),
                Ok(Some(js::stringify(&Value::Object(data.clone())))),
                bind(count, half.count()),
                Ok(Some(recorded_at.to_owned())),
            ],
        )
    }))?;
    // A header that carries neither both halves nor a known encoding.
    if headers.is_empty() {
        return Err(Stop::Poison);
    }
    Ok(Action::Statements(headers))
}

/// `projectSourcePayloadChunk` and `projectNormalizedEvidenceChunk`.
fn chunk(half: Half, data: &Map<String, Value>, recorded_at: &str) -> Result<Action, Stop> {
    let index = integer(data.get("chunkIndex")).filter(|index| *index >= 0.0);
    let (Some(index), Some(count)) = (index, integer(data.get("chunkCount"))) else {
        return Err(Stop::Poison);
    };
    let member = |name: &'static str| bind(data.get(name), name);
    let append = Statement::new(
        half.chunk_sql(),
        [
            member("observationId"),
            member("sourceRecordHash"),
            member("chunkIndex"),
            member("chunkCount"),
            member(half.encoded()),
            Ok(Some(recorded_at.to_owned())),
        ],
    )?;
    Ok(Action::Chunk(Chunk {
        half,
        observation: append.values[0].clone(),
        append,
        completes: (index + 1.0 >= count).then_some(count),
    }))
}

/// `Number.isInteger`.
fn integer(value: Option<&Value>) -> Option<f64> {
    let number = value.and_then(Value::as_f64);
    number.filter(|number| number.fract() == 0.0)
}

/// `requireChunkedObservationProjectionData`: the header an assembly holds.
pub fn header(record: Value) -> Result<Map<String, Value>, Stop> {
    match record {
        Value::Object(record) => Ok(record),
        _ => Err(Stop::Poison),
    }
}

/// `requireEncodedChunks` and `decodeSourceObservationPayloadChunks`.
pub fn decode(chunks: &Value, expected: f64) -> Result<Value, Stop> {
    let chunks = chunks.as_array().ok_or(Stop::Poison)?;
    if chunks.is_empty() || chunks.len() as f64 != expected {
        return Err(Stop::Poison);
    }
    let chunks: Option<Vec<&str>> = chunks.iter().map(Value::as_str).collect();
    let mut bytes = Vec::new();
    for chunk in chunks.ok_or(Stop::Poison)? {
        base64(chunk, &mut bytes).ok_or(Stop::Unported("base64"))?;
    }
    parse(&String::from_utf8_lossy(&bytes))
}

/// `readCompletedAssemblyPayload` over the chunks its row holds, if any:
/// `None` until they are all there.
pub fn completed(
    record: &Map<String, Value>,
    half: Half,
    chunks: Option<&Value>,
) -> Result<Option<Value>, Stop> {
    let (Some(chunks), Some(expected)) = (chunks, integer(record.get(half.count()))) else {
        return Ok(None);
    };
    match chunks.as_array() {
        Some(held) if held.len() as f64 == expected => decode(chunks, expected).map(Some),
        _ => Ok(None),
    }
}

/// The half the header carries itself, when it does.
pub fn inline(record: &Map<String, Value>, half: Half) -> Option<&Value> {
    record.get(half.inline())
}

/// The rest of `maybeMaterializeObservation` once both halves are read: the
/// observation's write, or nothing while a half is missing or null.
pub fn assembled(
    kind: &str,
    record: &Map<String, Value>,
    source: Option<Value>,
    evidence: Option<Value>,
    recorded_at: &str,
) -> Result<Option<Scoped>, Stop> {
    let present = |half: Option<Value>| half.filter(|value| !value.is_null());
    let (Some(source), Some(evidence)) = (present(source), present(evidence)) else {
        return Ok(None);
    };
    if ![RECORDED, CHANGED, REFRESHED].contains(&kind) {
        return Err(Stop::Poison);
    }
    let mut data = record.clone();
    data.insert(Half::Source.inline().to_owned(), source);
    data.insert(Half::Evidence.inline().to_owned(), evidence);
    materialized(kind, &data, recorded_at).map(Some)
}

/// `projectMaterializedObservation` and `upsertObservation`.
fn materialized(kind: &str, data: &Map<String, Value>, recorded_at: &str) -> Result<Scoped, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    // A refreshed fact carries its review state. The others start it again.
    let refreshed = |name: &'static str| match kind {
        REFRESHED => member(name),
        _ => Ok(None),
    };
    let status = match kind {
        REFRESHED => member("status"),
        RECORDED => Ok(Some("observed".to_owned())),
        _ => Ok(Some("changed".to_owned())),
    };
    let provider = data.get("providerKey").and_then(Value::as_str);
    let write = Statement::new(
        if kind == CHANGED {
            OBSERVATION_SQL
        } else {
            OBSERVATION_AND_PROMOTION_SQL
        },
        [
            member("observationId"),
            sync_run(data.get("syncRunId")),
            member("providerKey"),
            member("externalKey"),
            member("sourceUrl"),
            member("languageCode"),
            member("sourceRecordHash"),
            member("sourceUpdatedAt"),
            member("observedAt"),
            lowercase_marker(data, "sourceProfileKey"),
            marker(data, "sourceProfileVersion"),
            marker(data, "sourceMappingFingerprint"),
            repaired(provider, data.get("normalized")),
            Ok(trimmed(provider, data.get("sourcePayload"))),
            status,
            refreshed("statusReason"),
            refreshed("promotedCatalogItemId"),
            refreshed("promotedReferenceRecordId"),
            refreshed("promotedAt"),
            member("promotionProfileKey"),
            member("promotionProfileVersion"),
            member("promotionPlanFingerprint"),
            Ok(Some(recorded_at.to_owned())),
        ],
    )?;
    Ok(Scoped {
        observation: write.values[0].clone(),
        write,
    })
}

/// `syncRunId?.trim() || null`.
fn sync_run(value: Option<&Value>) -> Bind {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) => Ok(Some(js::trim(id).to_owned()).filter(|id| !id.is_empty())),
        Some(_) => Err(Stop::Poison),
    }
}

/// `requireProjectionProfileMarker`.
fn marker(data: &Map<String, Value>, name: &str) -> Bind {
    let marker = data.get(name).and_then(Value::as_str).ok_or(Stop::Poison)?;
    let marker = js::trim(marker);
    if marker.is_empty() || marker.to_lowercase() == "legacy" {
        return Err(Stop::Poison);
    }
    Ok(Some(marker.to_owned()))
}

/// The same, with `toLowerCase`.
fn lowercase_marker(data: &Map<String, Value>, name: &str) -> Bind {
    marker(data, name).map(|marker| marker.map(|marker| marker.to_lowercase()))
}

/// `repairLegacyYgojsonSetNormalizedObservation`, as its JSON text.
fn repaired(provider: Option<&str>, normalized: Option<&Value>) -> Bind {
    if provider != Some("ygojson") {
        return Ok(json_bind(normalized));
    }
    let set = match normalized {
        // `normalized.kind` throws.
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(Value::Object(set)) => set,
        other => return Ok(json_bind(other)),
    };
    let id = set.get("ygojsonId").and_then(Value::as_str);
    match id.filter(|id| !js::trim(id).is_empty()) {
        Some(id)
            if set.get("kind").and_then(Value::as_str) == Some("yugioh-set-reference")
                && !truthy(set.get("setId")) =>
        {
            let mut set = set.clone();
            set.insert("setId".to_owned(), Value::String(id.to_owned()));
            Ok(Some(js::stringify(&Value::Object(set))))
        }
        _ => Ok(json_bind(normalized)),
    }
}

fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `MTGJSON_SET_SUMMARY_FIELDS`.
pub const SET_SUMMARY_FIELDS: [&str; 18] = [
    "code",
    "name",
    "type",
    "block",
    "parentCode",
    "releaseDate",
    "baseSetSize",
    "totalSetSize",
    "keyruneCode",
    "mtgoCode",
    "tcgplayerGroupId",
    "mcmId",
    "mcmName",
    "isFoilOnly",
    "isNonFoilOnly",
    "isOnlineOnly",
    "isPartialPreview",
    "languages",
];

/// `trimLegacyMtgjsonSourcePayload`, as its JSON text.
fn trimmed(provider: Option<&str>, payload: Option<&Value>) -> Option<String> {
    let kept = |field: &str| SET_SUMMARY_FIELDS.contains(&field);
    if provider == Some("mtgjson")
        && let Some(Value::Object(payload)) = payload
        && let Some(Value::Object(set)) = payload.get("set")
        && !set.keys().all(|field| kept(field))
    {
        let mut set = set.clone();
        set.retain(|field, _| kept(field));
        let mut payload = payload.clone();
        payload.insert("set".to_owned(), Value::Object(set));
        return Some(js::stringify(&Value::Object(payload)));
    }
    json_bind(payload)
}

/// `Buffer.from(text, "base64")` for the padded standard alphabet its
/// `toString("base64")` writes. Node reads other texts too; this port stalls.
fn base64(text: &str, out: &mut Vec<u8>) -> Option<()> {
    if !text.len().is_multiple_of(4) {
        return None;
    }
    let text = text.as_bytes();
    let data = text
        .strip_suffix(b"==")
        .or_else(|| text.strip_suffix(b"="))
        .unwrap_or(text);
    for group in data.chunks(4) {
        let mut bits = 0u32;
        for byte in group {
            let six = match byte {
                b'A'..=b'Z' => byte - b'A',
                b'a'..=b'z' => byte - b'a' + 26,
                b'0'..=b'9' => byte - b'0' + 52,
                b'+' => 62,
                b'/' => 63,
                _ => return None,
            };
            bits = bits << 6 | u32::from(six);
        }
        bits <<= 6 * (4 - group.len());
        out.extend_from_slice(&bits.to_be_bytes()[1..group.len()]);
    }
    Some(())
}

/// `JSON.parse`. It reads a few texts serde_json refuses: deeper nesting, a
/// number past a double's range and a lone surrogate. This port stalls on
/// those rather than quarantine the stream.
fn parse(text: &str) -> Result<Value, Stop> {
    serde_json::from_str(text).map_err(|error| {
        let refused = error.to_string();
        let read_there = ["recursion limit", "out of range", "surrogate", "hex escape"];
        if read_there.iter().any(|reason| refused.contains(reason)) {
            Stop::Unported("json")
        } else {
            Stop::Poison
        }
    })
}

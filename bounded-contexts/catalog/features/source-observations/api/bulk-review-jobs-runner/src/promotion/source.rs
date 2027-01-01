//! A Source Observation's stream as a promotion reads it: each revision of it, but for the
//! provider's own record. `foldPromotionTargetSource`.
use super::{Entry, Refusal, keys, text};
use chase_sets_catalog_source_observation_runner::observations::decode;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::sync::Arc;

pub const STREAM: &str = "catalog.source-observation-";
const RECORD: &str = "catalog.source-observation.";
/// The events that say what the provider sent, or a part of it, whole.
const PROVIDER_PART: &str = "source-payload-chunk-recorded";
const EVIDENCE_PART: &str = "normalized-evidence-chunk-recorded";
/// What a promotion ends with when an import recorded something else since.
pub const CHANGED_SINCE: &str =
    "An import changed this source observation while it was being applied. Apply it again.";

/// `SourceObservationState`, as far as a promotion asks for it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Revision {
    pub id: String,
    /// The sync run that recorded it.
    pub run: Option<String>,
    pub provider: String,
    pub external: String,
    pub language: String,
    pub hash: String,
    pub observed_at: Option<String>,
    pub profile: String,
    pub profile_version: String,
    pub mapping_fingerprint: String,
    pub normalized: Option<Arc<Value>>,
    /// What the provider sent. A promotion reads it of some kinds only.
    pub payload: Value,
    pub status: String,
    pub item: Option<String>,
    pub promotion: Promotion,
}

/// The profile a record was last promoted under, and the plan that did.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Promotion {
    pub profile: Option<String>,
    pub version: Option<String>,
    pub fingerprint: Option<String>,
}

impl Promotion {
    fn stored(of: &Value) -> Self {
        let said = |member| text(of, member).map(str::to_owned);
        Self {
            profile: said("promotionProfileKey"),
            version: said("promotionProfileVersion"),
            fingerprint: said("promotionPlanFingerprint"),
        }
    }
}

impl Revision {
    pub fn facts(&self) -> &Value {
        self.normalized.as_deref().unwrap_or(&Value::Null)
    }

    pub fn kind(&self) -> &str {
        text(self.facts(), "kind").unwrap_or_default()
    }

    /// What tells one revision from another. A provider's newer date for the same does not.
    fn marks(&self) -> [&str; 4] {
        [
            &self.hash,
            &self.profile,
            &self.profile_version,
            &self.mapping_fingerprint,
        ]
    }

    /// `isSameSourceObservationRevision`
    pub fn is_same(&self, other: &Self) -> bool {
        self.marks() == other.marks()
    }

    /// `requireAppliedRevision`: whether this is still what its provider said last.
    pub fn is_last_of(&self, history: &[Entry]) -> bool {
        let is_record = |entry: &&Entry| {
            let kind = entry.kind.strip_prefix(RECORD);
            matches!(kind, Some("recorded" | "changed" | "refreshed"))
        };
        history.iter().rfind(is_record).is_some_and(|last| {
            let said = |member| text(&last.payload, member).unwrap_or_default();
            self.marks()
                == [
                    said("sourceRecordHash"),
                    &js::trim(said("sourceProfileKey")).to_lowercase(),
                    js::trim(said("sourceProfileVersion")),
                    js::trim(said("sourceMappingFingerprint")),
                ]
        })
    }
}

/// `PromotionTargetSource`
#[derive(Debug, Clone, PartialEq)]
pub struct Source {
    pub revisions: Vec<Revision>,
    /// The version that completed the revision at the same place.
    pub versions: Vec<usize>,
}

impl Source {
    pub fn latest(&self) -> &Revision {
        self.revisions.last().expect("a source has a revision")
    }
}

/// Parts that are still to come: how many there are, and those that came.
#[derive(Default)]
struct Parts {
    count: Option<u64>,
    seen: Vec<Value>,
}

impl Parts {
    fn announced(record: &Value, member: &str, named: &str) -> Option<Self> {
        let is_whole = record.get(member).is_some();
        let is_announced = record.get(format!("{named}Encoding")).is_some();
        (!is_whole && is_announced).then(|| Self {
            count: record
                .get(format!("{named}ChunkCount"))
                .and_then(Value::as_u64),
            seen: Vec::new(),
        })
    }

    fn is_open(parts: Option<&mut Self>, words: &str) -> Result<(), Refusal> {
        let is_open = parts.is_some_and(|parts| parts.count.is_some());
        is_open.then_some(()).ok_or(Refusal::plain(format!(
            "{words} requires an active assembly."
        )))
    }

    /// The parts, once this one was the last.
    fn take(held: &mut Option<Self>, part: Value) -> Option<Vec<Value>> {
        let parts = held.as_mut()?;
        parts.seen.push(part);
        if (parts.seen.len() as u64) < parts.count? {
            return None;
        }
        held.take().map(|parts| parts.seen)
    }
}

struct Fold {
    now: Revision,
    provider: Option<Parts>,
    evidence: Option<Parts>,
}

/// `foldPromotionTargetSource`
pub fn fold(id: &str, history: &[Entry]) -> Result<Source, Refusal> {
    let mut fold = Fold {
        now: Revision::default(),
        provider: None,
        evidence: None,
    };
    let mut target: Option<String> = None;
    let mut source = Source {
        revisions: Vec::new(),
        versions: Vec::new(),
    };
    for (at, entry) in history.iter().enumerate() {
        let kind = entry.kind.strip_prefix(RECORD).unwrap_or_default();
        if at == 0 && kind != "recorded" {
            return Err("promotion-target-invalid-source-history".into());
        }
        let is_part = [PROVIDER_PART, EVIDENCE_PART].contains(&kind);
        if fold.is_open() && !is_part {
            return Err("promotion-target-incomplete-source".into());
        }
        let before = (at > 0).then(|| (fold.now.provider.clone(), fold.now.external.clone()));
        fold.follow(kind, &entry.payload)?;
        let now = &fold.now;
        if let Some(item) = now.item.as_ref().filter(|item| !item.is_empty()) {
            if target.as_ref().is_some_and(|target| target != item) {
                return Err("promotion-target-conflicting-source-terminal".into());
            }
            target = Some(item.clone());
        }
        let moved =
            before.is_some_and(|before| before != (now.provider.clone(), now.external.clone()));
        if now.id != id || moved {
            return Err("promotion-target-conflicting-source-identity".into());
        }
        if !fold.is_open() {
            keys::source_keys(&fold.now)?;
            source.revisions.push(fold.now.clone());
            source.versions.push(at + 1);
        }
    }
    if fold.now.id.is_empty() || fold.now.normalized.is_none() || fold.is_open() {
        return Err("promotion-target-incomplete-source".into());
    }
    Ok(source)
}

impl Fold {
    fn is_open(&self) -> bool {
        self.provider.is_some() || self.evidence.is_some()
    }

    /// `evolveSourceObservationWithoutSourcePayload`
    fn follow(&mut self, kind: &str, payload: &Value) -> Result<(), Refusal> {
        let said = |member| text(payload, member).map(str::to_owned);
        match kind {
            "recorded" => self.record(payload, "observed")?,
            "changed" => self.record(payload, "changed")?,
            "refreshed" => {
                self.record(payload, text(payload, "status").unwrap_or_default())?;
                self.now.item = said("promotedCatalogItemId");
                self.now.promotion = Promotion::stored(payload);
            }
            PROVIDER_PART => {
                Parts::is_open(self.provider.as_mut(), "Source Observation payload chunk")?;
                Parts::take(&mut self.provider, Value::Null);
            }
            EVIDENCE_PART => self.evidence(payload)?,
            "promoted" | "reference-promoted" => {
                let own = |member, label| marker(payload, member, label);
                let profile = own("promotionProfileKey", "Promotion profile key")?;
                let version = own("promotionProfileVersion", "Promotion profile version")?;
                let fingerprint = own("promotionPlanFingerprint", "Promotion plan fingerprint")?;
                self.now.promotion = Promotion {
                    profile: Some(profile.to_lowercase()),
                    version: Some(version),
                    fingerprint: Some(fingerprint),
                };
                self.now.status = "promoted".into();
                self.now.item = said("catalogItemId").filter(|_| kind == "promoted");
            }
            "promotion-plan-recorded" | "reference-promotion-plan-recorded" => {
                self.now.item = said("catalogItemId").filter(|_| kind == "promotion-plan-recorded");
                self.now.promotion = Promotion::stored(payload);
            }
            "rejected" => self.now.status = "rejected".into(),
            "deferred" => self.now.status = said("reviewStatus").unwrap_or_default(),
            _ => return Err("promotion-target-invalid-source-history".into()),
        }
        Ok(())
    }

    /// `evolveSourceObservationRecord`
    fn record(&mut self, record: &Value, status: &str) -> Result<(), Refusal> {
        let said = |member| text(record, member).unwrap_or_default().to_owned();
        let label = |of| format!("Source observation source {of}");
        self.now = Revision {
            id: said("observationId"),
            run: text(record, "syncRunId").map(str::to_owned),
            provider: said("providerKey"),
            external: said("externalKey"),
            language: said("languageCode"),
            hash: said("sourceRecordHash"),
            observed_at: text(record, "observedAt").map(str::to_owned),
            profile: marker(record, "sourceProfileKey", &label("profile key"))?.to_lowercase(),
            profile_version: marker(record, "sourceProfileVersion", &label("profile version"))?,
            mapping_fingerprint: marker(
                record,
                "sourceMappingFingerprint",
                &label("mapping fingerprint"),
            )?,
            normalized: record
                .get("normalized")
                .filter(|facts| !facts.is_null())
                .map(|facts| Arc::new(facts.clone())),
            payload: Value::Null,
            status: status.to_owned(),
            item: self.now.item.take(),
            promotion: std::mem::take(&mut self.now.promotion),
        };
        self.provider = Parts::announced(record, "sourcePayload", "sourcePayload");
        self.evidence = Parts::announced(record, "normalized", "normalizedEvidence");
        Ok(())
    }

    fn evidence(&mut self, part: &Value) -> Result<(), Refusal> {
        const CHUNK: &str = "Source Observation normalized evidence chunk";
        let must = |holds: bool, words: &str| {
            let told = || Refusal::plain(format!("{CHUNK}{words}"));
            holds.then_some(()).ok_or_else(told)
        };
        let of = |member| text(part, member).unwrap_or_default();
        must(
            self.now.id == of("observationId"),
            " targets the active observation.",
        )?;
        must(
            self.now.hash == of("sourceRecordHash"),
            " targets the active source revision.",
        )?;
        Parts::is_open(self.evidence.as_mut(), CHUNK)?;
        let held = self.evidence.as_ref();
        let (count, seen) = held.map_or((None, 0), |parts| (parts.count, parts.seen.len()));
        let is = |member, value| part.get(member).and_then(Value::as_u64) == value;
        must(is("chunkCount", count), " count must match its header.")?;
        must(
            is("chunkIndex", Some(seen as u64)),
            "s must replay in order.",
        )?;
        let part = part["encodedNormalizedEvidence"].clone();
        if let Some(parts) = Parts::take(&mut self.evidence, part) {
            let facts = decoded(parts)?;
            self.now.normalized = Some(facts).filter(|facts| !facts.is_null()).map(Arc::new);
        }
        Ok(())
    }
}

/// `decodeSourceObservationPayloadChunks`
fn decoded(parts: Vec<Value>) -> Result<Value, Refusal> {
    let count = parts.len() as f64;
    let read = decode(&json!(parts), count);
    read.map_err(|_| "Source Observation payload chunks cannot be read.".into())
}

/// `requireLaunchProfileMarker`
fn marker(of: &Value, member: &str, label: &str) -> Result<String, Refusal> {
    let marker = js::trim(text(of, member).unwrap_or_default());
    if marker.is_empty() {
        return Err(Refusal::plain(format!("{label} is required.")));
    }
    if marker.to_lowercase() == "legacy" {
        let words = format!("{label} cannot use the retired legacy marker.");
        return Err(Refusal::plain(words));
    }
    Ok(marker.to_owned())
}

/// Where what the provider sent for a revision is: `readPromotionTargetSourcePayload`.
#[derive(Debug, Clone, PartialEq)]
pub enum Payload {
    Inline(Value),
    /// In the parts between these two versions, the last one included.
    Parts {
        from: usize,
        count: usize,
    },
}

pub fn payload_of(history: &[Entry], version: usize) -> Result<Payload, Refusal> {
    let is_record = |entry: &Entry| {
        let kind = entry.kind.strip_prefix(RECORD);
        kind.is_some_and(|kind| ["recorded", "changed", "refreshed"].contains(&kind))
    };
    let told = "promotion-target-invalid-source-history";
    let at = history[..version.min(history.len())]
        .iter()
        .rposition(is_record);
    let at = at.ok_or(told)?;
    let record = &history[at].payload;
    if let Some(payload) = record.get("sourcePayload") {
        return Ok(Payload::Inline(payload.clone()));
    }
    if record.get("sourcePayloadEncoding").is_none() {
        return Ok(Payload::Inline(Value::Null));
    }
    let count = |member| record.get(member).and_then(Value::as_u64).unwrap_or(0) as usize;
    let evidence = match record.get("normalized") {
        Some(_) => 0,
        None => count("normalizedEvidenceChunkCount"),
    };
    match count("sourcePayloadChunkCount") {
        0 => Err("promotion-target-incomplete-source".into()),
        count => Ok(Payload::Parts {
            from: at + 2 + evidence,
            count,
        }),
    }
}

/// The parts of a `Payload` as they were read, in their order.
pub fn assembled(parts: Vec<Value>, count: usize) -> Result<Value, Refusal> {
    if parts.len() != count {
        return Err("promotion-target-incomplete-source".into());
    }
    decoded(parts)
}

//! What a Source Observation's stream says of it, and what recording it once more adds:
//! `RecordSourceObservation` of `domain/domain.ts`.
use crate::normalize::{Contract, Observation};
use base64::{Engine, engine::general_purpose::STANDARD};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{alike, text};
use chase_sets_catalog_source_observation_runner::observations::decode;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

#[cfg(test)]
mod tests;

pub const STREAM: &str = "catalog.source-observation-";
const RECORDED: &str = "catalog.source-observation.recorded";
const CHANGED: &str = "catalog.source-observation.changed";
const REFRESHED: &str = "catalog.source-observation.refreshed";
const PAYLOAD_PART: &str = "catalog.source-observation.source-payload-chunk-recorded";
const FACTS_PART: &str = "catalog.source-observation.normalized-evidence-chunk-recorded";
/// The most bytes of an event, and of what one part holds of a value that is cut into parts.
const LONGEST: usize = 48 * 1024;
const PART: usize = 24 * 1024;
const ENCODING: &str = "json-utf8-base64-v1";
/// What a refresh says again, in its order.
const KEPT: [&str; 8] = [
    "status",
    "statusReason",
    "promotedCatalogItemId",
    "promotedReferenceRecordId",
    "promotedAt",
    "promotionProfileKey",
    "promotionProfileVersion",
    "promotionPlanFingerprint",
];

/// An event to append: its type and what it says.
pub type Event = (&'static str, Value);

/// `SourceObservationState`, without what the provider sent.
#[derive(Debug, Clone, PartialEq)]
pub struct State {
    id: Option<String>,
    pub external: String,
    pub language: String,
    pub run: Option<String>,
    pub observed_at: Option<String>,
    pub hash: String,
    updated_at: Option<String>,
    profile: String,
    version: String,
    fingerprint: String,
    pub normalized: Value,
    kept: Map<String, Value>,
    payload_parts: Option<Parts>,
    facts_parts: Option<Parts>,
}

/// The parts of a value that are still to come: how many there are, and those that came.
#[derive(Debug, Clone, PartialEq)]
struct Parts {
    count: Option<u64>,
    seen: Vec<Value>,
}

impl Default for State {
    fn default() -> Self {
        let mut kept: Map<_, _> = KEPT
            .map(|member| (member.to_owned(), Value::Null))
            .into_iter()
            .collect();
        kept["status"] = "observed".into();
        Self {
            id: None,
            external: String::new(),
            language: String::new(),
            run: None,
            observed_at: None,
            hash: String::new(),
            updated_at: None,
            profile: String::new(),
            version: String::new(),
            fingerprint: String::new(),
            normalized: Value::Null,
            kept,
            payload_parts: None,
            facts_parts: None,
        }
    }
}

impl State {
    /// `evolveSourceObservationWithoutSourcePayload` of one more event. The parts of what the
    /// provider sent need not hold it.
    pub fn follow(&mut self, kind: &str, event: &Value) -> Result<(), String> {
        let of = |member: &str| event.get(member).cloned().unwrap_or_default();
        match kind {
            RECORDED => self.record(event, "observed")?,
            CHANGED => self.record(event, "changed")?,
            REFRESHED => {
                self.record(event, "")?;
                for member in KEPT {
                    self.keep(member, of(member));
                }
            }
            PAYLOAD_PART => {
                let label = "Source Observation payload chunk";
                let target = (self.id.as_deref(), self.hash.as_str());
                part(
                    &mut self.payload_parts,
                    target,
                    event,
                    label,
                    "encodedPayload",
                )?;
            }
            FACTS_PART => {
                let label = "Source Observation normalized evidence chunk";
                let target = (self.id.as_deref(), self.hash.as_str());
                let member = "encodedNormalizedEvidence";
                if let Some(parts) = part(&mut self.facts_parts, target, event, label, member)? {
                    let count = parts.len() as f64;
                    let told = |_| "Source Observation payload chunks cannot be read.".to_owned();
                    self.normalized = decode(&parts.into(), count).map_err(told)?;
                }
            }
            promoted @ ("catalog.source-observation.promoted"
            | "catalog.source-observation.reference-promoted") => {
                let is_item = promoted == "catalog.source-observation.promoted";
                let own = |member, label| marker(text(event, member), label);
                let profile = own("promotionProfileKey", "Promotion profile key")?;
                let version = own("promotionProfileVersion", "Promotion profile version")?;
                let plan = own("promotionPlanFingerprint", "Promotion plan fingerprint")?;
                self.keep("status", "promoted".into());
                self.target(event, is_item);
                self.keep("promotedAt", of("promotedAt"));
                self.keep("promotionProfileKey", profile.to_lowercase().into());
                self.keep("promotionProfileVersion", version.into());
                self.keep("promotionPlanFingerprint", plan.into());
            }
            planned @ ("catalog.source-observation.promotion-plan-recorded"
            | "catalog.source-observation.reference-promotion-plan-recorded") => {
                self.target(
                    event,
                    planned == "catalog.source-observation.promotion-plan-recorded",
                );
                for member in &KEPT[5..] {
                    self.keep(member, of(member));
                }
            }
            "catalog.source-observation.rejected" => {
                self.keep("status", "rejected".into());
                self.keep("statusReason", of("reason"));
            }
            "catalog.source-observation.deferred" => {
                self.keep("status", of("reviewStatus"));
                self.keep("statusReason", of("reason"));
            }
            _ => return Err(format!("Source Observation event '{kind}' cannot be read.")),
        }
        Ok(())
    }

    fn keep(&mut self, member: &str, value: Value) {
        self.kept[member] = value;
    }

    fn target(&mut self, event: &Value, is_item: bool) {
        let of = |member: &str, is: bool| event.get(member).filter(|_| is).cloned();
        let item = of("catalogItemId", is_item).unwrap_or_default();
        let reference = of("referenceRecordId", !is_item).unwrap_or_default();
        self.keep("promotedCatalogItemId", item);
        self.keep("promotedReferenceRecordId", reference);
    }

    /// `evolveSourceObservationRecord`
    fn record(&mut self, event: &Value, status: &str) -> Result<(), String> {
        let said = |member| text(event, member).map(str::to_owned);
        let own = |member, of: &str| {
            marker(
                text(event, member),
                &format!("Source observation source {of}"),
            )
        };
        self.profile = own("sourceProfileKey", "profile key")?.to_lowercase();
        self.version = own("sourceProfileVersion", "profile version")?;
        self.fingerprint = own("sourceMappingFingerprint", "mapping fingerprint")?;
        self.id = said("observationId");
        self.external = said("externalKey").unwrap_or_default();
        self.language = said("languageCode").unwrap_or_default();
        self.run = said("syncRunId");
        self.observed_at = said("observedAt");
        self.hash = said("sourceRecordHash").unwrap_or_default();
        self.updated_at = said("sourceUpdatedAt");
        self.normalized = event.get("normalized").cloned().unwrap_or_default();
        self.keep("status", status.into());
        self.keep("statusReason", Value::Null);
        let announced = |whole: &str, named: &str| {
            let is_cut =
                event.get(whole).is_none() && event.get(format!("{named}Encoding")).is_some();
            is_cut.then(|| Parts {
                count: event
                    .get(format!("{named}ChunkCount"))
                    .and_then(Value::as_u64),
                seen: Vec::new(),
            })
        };
        self.payload_parts = announced("sourcePayload", "sourcePayload");
        self.facts_parts = announced("normalized", "normalizedEvidence");
        Ok(())
    }

    /// Whether it is this revision of the record already: `isSameSourceRevision`.
    pub fn is_same(&self, contract: &Contract, of: &Observation) -> bool {
        self.is_revision(contract, of) && alike(&self.normalized, &of.normalized)
    }

    /// Whether an import of this sync run recorded it with this version of the profile, or without
    /// a run the job that `started` then.
    pub fn is_of(&self, contract: &Contract, run: Option<&str>, started: &str) -> bool {
        let is_of_job =
            run.is_some() || self.observed_at.as_deref().is_some_and(|at| at >= started);
        self.id.is_some() && is_of_job && self.run.as_deref() == run && self.is_made_with(contract)
    }

    fn is_revision(&self, contract: &Contract, of: &Observation) -> bool {
        self.id.is_some()
            && (&self.hash, &self.updated_at) == (&of.hash, &of.updated_at)
            && self.is_made_with(contract)
    }

    /// Whether its facts were made with this version of the profile.
    fn is_made_with(&self, contract: &Contract) -> bool {
        self.profile == small(&contract.profile)
            && self.version == js::trim(&contract.version)
            && self.fingerprint == contract.fingerprint
    }

    /// The events that record it once more, or why it cannot be.
    pub fn recorded(
        &self,
        contract: &Contract,
        of: &Observation,
        run: Option<&str>,
        observed_at: &str,
    ) -> Result<Vec<Event>, String> {
        if run.is_some_and(|run| run.to_lowercase() == "legacy") {
            return Err("Catalog sync run ID cannot use the retired legacy marker.".into());
        }
        for (value, label) in [
            (&contract.profile, "profile key"),
            (&contract.version, "profile version"),
        ] {
            if js::trim(value).is_empty() {
                return Err(format!("Source observations require a source {label}."));
            }
            marker(Some(value), &format!("Source observation source {label}"))?;
        }
        let is_refresh = self.is_revision(contract, of);
        let status = text_of(&self.kept["status"]);
        if !is_refresh && !["observed", "changed", "promoted"].contains(&status) {
            let words = "Only observed, changed, or promoted source observations can be refreshed.";
            return Err(words.into());
        }
        let kind = match status {
            _ if is_refresh => REFRESHED,
            "changed" | "promoted" => CHANGED,
            _ => RECORDED,
        };
        let Value::Object(mut event) = json!({
            "observationId": of.id,
            "syncRunId": run,
            "providerKey": small(&contract.provider),
            "externalKey": of.external,
            "sourceUrl": js::trim(&of.url),
            "languageCode": of.language,
            "sourceRecordHash": of.hash,
            "sourceUpdatedAt": of.updated_at,
            "observedAt": observed_at,
            "sourceProfileKey": small(&contract.profile),
            "sourceProfileVersion": js::trim(&contract.version),
            "sourceMappingFingerprint": contract.fingerprint,
            "normalized": of.normalized,
            "sourcePayload": of.payload,
        }) else {
            unreachable!("an object is written")
        };
        if is_refresh {
            event.extend(self.kept.clone());
        }
        let events = bounded(kind, event)?;
        if events.iter().any(|(_, event)| has_nul(event)) {
            return Err("Source Observation facts hold a character that cannot be stored.".into());
        }
        Ok(events)
    }
}

/// `recordSourceObservationEvents`: the event, or its header and the parts of what it lacks.
fn bounded(kind: &'static str, mut event: Map<String, Value>) -> Result<Vec<Event>, String> {
    let length = |event: &Map<String, Value>| js::stringify(&event.clone().into()).len();
    if length(&event) <= LONGEST {
        return Ok(vec![(kind, event.into())]);
    }
    let payload = cut(&event.shift_remove("sourcePayload").unwrap_or_default());
    let announce = |event: &mut Map<String, Value>, named: &str, parts: &[String]| {
        event.insert(format!("{named}Encoding"), ENCODING.into());
        event.insert(format!("{named}ChunkCount"), parts.len().into());
    };
    let mut header = event.clone();
    announce(&mut header, "sourcePayload", &payload);
    let mut facts = Vec::new();
    if length(&header) > LONGEST {
        facts = cut(&event.shift_remove("normalized").unwrap_or_default());
        announce(&mut event, "normalizedEvidence", &facts);
        announce(&mut event, "sourcePayload", &payload);
        header = event;
    }
    if length(&header) > LONGEST {
        return Err("Source Observation normalized facts exceed the bounded event target.".into());
    }
    let (id, hash) = (
        header["observationId"].clone(),
        header["sourceRecordHash"].clone(),
    );
    let mut events = vec![(kind, header.into())];
    for (kind, member, parts) in [
        (FACTS_PART, "encodedNormalizedEvidence", facts),
        (PAYLOAD_PART, "encodedPayload", payload),
    ] {
        let count = parts.len();
        for (at, part) in parts.into_iter().enumerate() {
            let event = Map::from_iter([
                ("observationId".to_owned(), id.clone()),
                ("sourceRecordHash".to_owned(), hash.clone()),
                ("chunkIndex".to_owned(), at.into()),
                ("chunkCount".to_owned(), count.into()),
                (member.to_owned(), part.into()),
            ]);
            if length(&event) > LONGEST {
                let words =
                    "Source Observation identifiers exceed the bounded payload-chunk event target.";
                return Err(words.into());
            }
            events.push((kind, event.into()));
        }
    }
    Ok(events)
}

/// `encodeSourceObservationPayloadChunks`
fn cut(value: &Value) -> Vec<String> {
    let text = js::stringify(value);
    let parts = text.as_bytes().chunks(PART);
    parts.map(|part| STANDARD.encode(part)).collect()
}

/// The next part of a value. All of them, once this one was the last.
fn part(
    held: &mut Option<Parts>,
    (id, hash): (Option<&str>, &str),
    event: &Value,
    label: &str,
    member: &str,
) -> Result<Option<Vec<Value>>, String> {
    let must = |holds: bool, words: &str| holds.then_some(()).ok_or(format!("{label}{words}"));
    must(
        id == text(event, "observationId"),
        " targets the active observation.",
    )?;
    must(
        Some(hash) == text(event, "sourceRecordHash"),
        " targets the active source revision.",
    )?;
    let open = held
        .as_mut()
        .and_then(|parts| Some((parts.count?, &mut parts.seen)));
    let (count, seen) = open.ok_or(format!("{label} requires an active assembly."))?;
    let is = |member, number| event.get(member).and_then(Value::as_u64) == Some(number);
    must(is("chunkCount", count), " count must match its header.")?;
    must(
        is("chunkIndex", seen.len() as u64),
        "s must replay in order.",
    )?;
    seen.push(event.get(member).cloned().unwrap_or_default());
    if (seen.len() as u64) < count {
        return Ok(None);
    }
    Ok(held.take().map(|parts| parts.seen))
}

/// `requireLaunchProfileMarker`
fn marker(value: Option<&str>, label: &str) -> Result<String, String> {
    let marker = js::trim(value.unwrap_or_default());
    if marker.is_empty() {
        return Err(format!("{label} is required."));
    }
    if marker.to_lowercase() == "legacy" {
        return Err(format!("{label} cannot use the retired legacy marker."));
    }
    Ok(marker.to_owned())
}

/// `normalizeKey`
fn small(key: &str) -> String {
    js::trim(key).to_lowercase()
}

fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// Whether a text of it holds a character that `jsonb` has no place for.
fn has_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(items) => items.iter().any(has_nul),
        Value::Object(members) => members
            .iter()
            .any(|(name, value)| name.contains('\0') || has_nul(value)),
        _ => false,
    }
}

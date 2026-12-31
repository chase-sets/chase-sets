//! Other names of items and of reference records, as an operator reviews them before anything uses
//! them. `alias-equivalence/api/route.ts`, `alias-review-admin-contracts.ts` and `read-model/queries.ts`.

use crate::{
    dates, order,
    table::{Filter, held, iso_utc},
};
use chase_sets_api_mounts::{
    Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{js, time};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const REVIEW: &str = "/api/catalog/alias-review";

pub const SCHEMA: &str = "catalog-alias-review-v1";
pub const POLICY: &str = "alias-source-governance-v1";

const ITEM: &str = "catalog-item";
const RECORD: &str = "reference-record";

/// Each candidate with what was decided about it. What is taken in from a provider decides nothing.
pub const CANDIDATES: &str = "(SELECT candidate.alias_hash, candidate.target_kind, candidate.target_id, candidate.target_key, candidate.alias_text, candidate.normalized_alias_text, candidate.alias_language_code, candidate.source_language_code, candidate.alias_type, candidate.confidence, COALESCE(item.review_status, reference.review_status, 'pending') AS review_status, candidate.provider_key, candidate.observation_id, candidate.source_category, candidate.source_profile_key, candidate.source_profile_version, candidate.mapping_fingerprint, candidate.evidence, candidate.first_observed_at, GREATEST(candidate.updated_at, item.updated_at, reference.updated_at) AS updated_at FROM catalog_source_observation_alias_candidates candidate LEFT JOIN catalog_item_aliases item ON item.alias_hash = candidate.alias_hash LEFT JOIN catalog_reference_record_aliases reference ON reference.alias_hash = candidate.alias_hash)";

/// What a name is worth, by how its source came to it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Trust {
    /// Taken as official without a review.
    Taken,
    /// It would be, once somebody approved the source. No approval is on record.
    Unapproved,
    Reviewed,
    /// Reviewed, and never official.
    Evidence,
}

/// `catalogAliasSourceGovernancePolicies`
pub const SOURCES: [(&str, &str, Trust); 8] = [
    (
        "official-english-source",
        "Official English source",
        Trust::Unapproved,
    ),
    (
        "curated-operator-mapping",
        "Curated operator mapping",
        Trust::Taken,
    ),
    (
        "provider-same-id-localized-endpoint",
        "Provider same-id localized endpoint",
        Trust::Reviewed,
    ),
    (
        "provider-localized-name",
        "Provider localized name",
        Trust::Reviewed,
    ),
    ("species-reference", "Species reference", Trust::Reviewed),
    ("species-card-name", "Species card name", Trust::Taken),
    (
        "machine-translation",
        "Machine translation",
        Trust::Evidence,
    ),
    ("romanization", "Romanization", Trust::Evidence),
];

/// What the evidence of a candidate is called.
pub const LABELS: [(&str, &str); 7] = [
    ("sourceCategory", "Source category"),
    ("provider", "Provider"),
    ("sourceProfileVersion", "Profile version"),
    ("providerId", "Shared provider id"),
    ("evidenceKind", "Evidence kind"),
    ("observationId", "Source Observation"),
    ("sourceLanguageCode", "Native language"),
];

/// A candidate as its read model has it.
#[derive(Clone, Debug, Deserialize)]
pub struct Found {
    alias_hash: String,
    target_kind: String,
    target_id: Option<String>,
    target_key: String,
    alias_text: String,
    alias_language_code: String,
    source_language_code: Option<String>,
    alias_type: String,
    confidence: String,
    review_status: String,
    provider_key: String,
    observation_id: Option<String>,
    source_category: String,
    source_profile_key: String,
    source_profile_version: String,
    evidence: Value,
    first_observed_at: String,
    updated_at: String,
}

/// Whether a candidate needs a review, and why.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Governed {
    eligible: bool,
    governed_review_state: &'static str,
    official: bool,
    policy_version: &'static str,
    reasons: [String; 1],
}

impl Found {
    pub fn hash(&self) -> &str {
        &self.alias_hash
    }

    /// Whether what it is a name of is known. Nothing can be decided about one that is of nothing.
    pub fn is_known(&self) -> bool {
        self.target_id.as_ref().is_some_and(|id| !id.is_empty())
    }

    /// Whether it needs no more than somebody's word.
    pub fn is_eligible(&self) -> Result<bool, Failed> {
        let governed = self.governed().ok_or_else(ungoverned)?;
        Ok(governed.eligible)
    }

    /// `decideCatalogAliasAcceptance`. None for a source there is no policy for.
    fn governed(&self) -> Option<Governed> {
        let mut sources = SOURCES.iter();
        let (_, name, trust) = sources.find(|(key, ..)| *key == self.source_category)?;
        let language = self.source_language_code.as_ref();
        let language = language.unwrap_or(&self.alias_language_code);
        let is_indonesian = js::trim(language).to_lowercase() == "id";
        let reason = if is_indonesian {
            format!("Language code '{language}' is Indonesian and is never English evidence.")
        } else {
            match trust {
                Trust::Taken => format!("{name} is auto-accepted under {POLICY}."),
                Trust::Unapproved => {
                    format!("{name} requires recorded legal/source approval before auto-accept.")
                }
                Trust::Reviewed => format!("{name} is held for pending review."),
                Trust::Evidence => format!(
                    "{name} is evidence-only and is held for review; it can never become official."
                ),
            }
        };
        let is_taken = *trust == Trust::Taken && !is_indonesian;
        Some(Governed {
            eligible: is_taken && self.review_status == "pending",
            governed_review_state: if is_taken { "auto-accepted" } else { "pending" },
            official: is_taken,
            policy_version: POLICY,
            reasons: [reason],
        })
    }

    fn warnings(&self, governed: &Governed) -> Vec<&'static str> {
        let is_never_official =
            ["machine-translation", "romanization"].contains(&self.source_category.as_str());
        let language = self.source_language_code.as_deref().unwrap_or_default();
        let warnings = [
            (
                self.alias_type == "generated-translation",
                "generated-translation",
            ),
            (
                ["generated", "candidate"].contains(&self.confidence.as_str()),
                "low-confidence-evidence",
            ),
            (
                governed.governed_review_state == "pending" && is_never_official,
                "never-official-source",
            ),
            (language.to_lowercase() == "id", "indonesian-id-not-english"),
        ];
        let warnings = warnings.into_iter().filter(|(applies, _)| *applies);
        warnings.map(|(_, warning)| warning).collect()
    }

    /// `stringEvidence`
    fn said(&self, name: &str) -> Option<String> {
        match self.evidence.as_object()?.get(name)? {
            Value::String(text) => (!js::trim(text).is_empty()).then(|| text.clone()),
            value @ (Value::Number(_) | Value::Bool(_)) => Some(js::stringify(value)),
            _ => None,
        }
    }

    /// The name the card or the set has in its own language.
    fn native_name(&self) -> String {
        let named = if self.alias_type == "provider-localized-name" {
            None
        } else {
            self.said("nativeName").or_else(|| self.said("sourceName"))
        };
        named.unwrap_or_else(|| self.alias_text.clone())
    }

    fn evidence(&self) -> Vec<Value> {
        let filled = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
        let values = [
            Some(self.source_category.clone()),
            Some(self.provider_key.clone()),
            Some(self.source_profile_version.clone()),
            self.said("providerId"),
            self.said("evidenceKind"),
            filled(&self.observation_id),
            filled(&self.source_language_code),
        ];
        let lines = LABELS.iter().zip(values);
        lines
            .filter_map(|((key, label), value)| {
                Some(json!({ "key": key, "label": label, "value": value? }))
            })
            .collect()
    }
}

/// A candidate as an operator sees it. `mapCatalogAliasReviewCandidate`
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    alias_hash: String,
    target_kind: String,
    target_id: Option<String>,
    target_key: String,
    native_printed_name: String,
    native_language_code: Option<String>,
    proposed_alias: String,
    pub alias_language_code: String,
    alias_type: String,
    confidence: String,
    pub review_status: String,
    source_category: String,
    provider_key: String,
    observation_id: Option<String>,
    source_profile_key: String,
    source_profile_version: String,
    evidence: Vec<Value>,
    warnings: Vec<&'static str>,
    auto_accept: Governed,
    reviewable: bool,
    available_actions: &'static [&'static str],
    first_observed_at: String,
    updated_at: String,
}

impl Candidate {
    fn new(found: Found) -> Option<Self> {
        let governed = found.governed()?;
        let is_known = found.is_known();
        let status = found.review_status.as_str();
        let available_actions: &[&str] = match status {
            _ if !is_known => &[],
            "accepted" | "auto-accepted" => &["alias.revoke"],
            "pending" => &["alias.accept", "alias.reject", "alias.defer"],
            _ => &["alias.accept"],
        };
        let native_language_code = if found.alias_type == "provider-localized-name" {
            Some(found.alias_language_code.clone())
        } else {
            found.source_language_code.clone()
        };
        Some(Self {
            native_printed_name: found.native_name(),
            native_language_code,
            evidence: found.evidence(),
            warnings: found.warnings(&governed),
            auto_accept: governed,
            reviewable: is_known && status == "pending",
            available_actions,
            alias_hash: found.alias_hash,
            target_kind: found.target_kind,
            target_id: found.target_id,
            target_key: found.target_key,
            proposed_alias: found.alias_text,
            alias_language_code: found.alias_language_code,
            alias_type: found.alias_type,
            confidence: found.confidence,
            review_status: found.review_status,
            source_category: found.source_category,
            provider_key: found.provider_key,
            observation_id: found.observation_id,
            source_profile_key: found.source_profile_key,
            source_profile_version: found.source_profile_version,
            first_observed_at: found.first_observed_at,
            updated_at: found.updated_at,
        })
    }

    pub fn is_of_record(&self, record: &str) -> bool {
        self.target_kind == RECORD && self.target_id.as_deref() == Some(record)
    }

    /// What it is of, when that is known.
    fn target(&self, kind: &str) -> Option<&str> {
        let id = self.target_id.as_deref()?;
        (self.target_kind == kind && !id.is_empty()).then_some(id)
    }
}

#[derive(Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counts {
    total: usize,
    pending: usize,
    accepted: usize,
    auto_accepted: usize,
    rejected: usize,
    revoked: usize,
    needs_review: usize,
    auto_accept_eligible: usize,
    warned: usize,
}

impl Counts {
    /// `summarizeCatalogAliasReviewCounts`
    fn of<'a>(candidates: impl IntoIterator<Item = &'a Candidate>) -> Self {
        let mut counts = Self::default();
        for candidate in candidates {
            counts.total += 1;
            match candidate.review_status.as_str() {
                "pending" => {
                    counts.pending += 1;
                    counts.needs_review += 1;
                }
                "accepted" => counts.accepted += 1,
                "auto-accepted" => counts.auto_accepted += 1,
                "rejected" => counts.rejected += 1,
                "revoked" => counts.revoked += 1,
                _ => {}
            }
            counts.auto_accept_eligible += usize::from(candidate.auto_accept.eligible);
            counts.warned += usize::from(!candidate.warnings.is_empty());
        }
        counts
    }
}

/// Values by a key, in the order the keys were first seen in.
struct Seen<'a, T> {
    at: HashMap<&'a str, usize>,
    values: Vec<(&'a str, T)>,
}

impl<'a, T: Default> Seen<'a, T> {
    fn new() -> Self {
        Self {
            at: HashMap::new(),
            values: Vec::new(),
        }
    }

    fn of(&mut self, key: &'a str) -> &mut T {
        let at = *self.at.entry(key).or_insert_with(|| {
            self.values.push((key, T::default()));
            self.values.len() - 1
        });
        &mut self.values[at].1
    }

    /// By key, as people read them.
    fn sorted(mut self) -> Vec<(&'a str, T)> {
        self.values
            .sort_by(|(left, _), (right, _)| order::compare(left, right));
        self.values
    }
}

/// Which candidates belong together, by what an operator knows them by.
type Scope = (&'static str, fn(&Candidate) -> Option<&str>);

/// The id of a reference record of one type, or its type while the record is not known.
fn record_of<'a>(candidate: &'a Candidate, key: &str) -> Option<&'a str> {
    let is_one = candidate.target_kind == RECORD && candidate.target_key == key;
    is_one.then(|| candidate.record_or_type())
}

fn filled(text: &str) -> Option<&str> {
    (!text.is_empty()).then_some(text)
}

const SCOPES: [Scope; 8] = [
    ("provider", |one| filled(&one.provider_key)),
    ("unit", |one| filled(&one.source_profile_key)),
    ("language", |one| filled(&one.alias_language_code)),
    ("series", |one| record_of(one, "series")),
    ("expansion", |one| record_of(one, "expansion")),
    ("source-observation", |one| one.observation_id.as_deref()),
    (ITEM, |one| {
        one.target_id.as_deref().filter(|_| one.target_kind == ITEM)
    }),
    (RECORD, |one| {
        one.target_id
            .as_deref()
            .filter(|_| one.target_kind == RECORD)
    }),
];

/// `buildGroups`
fn groups(candidates: &[Candidate]) -> Vec<Value> {
    let mut groups = Vec::new();
    for (scope, value) in SCOPES {
        let mut seen: Seen<'_, Vec<&Candidate>> = Seen::new();
        for candidate in candidates {
            if let Some(value) = value(candidate) {
                seen.of(value).push(candidate);
            }
        }
        for (value, held) in seen.sorted() {
            groups.push(json!({
                "scope": scope,
                "value": value,
                "label": value,
                "counts": Counts::of(held),
            }));
        }
    }
    groups
}

/// A name that something was decided about: of an item, or of a reference record.
#[derive(Debug, Deserialize)]
struct Alias {
    target: String,
    #[serde(default)]
    type_key: String,
    alias_text: String,
    alias_language_code: String,
    alias_type: String,
    review_status: String,
}

impl Alias {
    fn is_published(&self) -> bool {
        ["accepted", "auto-accepted"].contains(&self.review_status.as_str())
    }
}

/// How far the names of one item are.
#[derive(Debug, Default)]
struct Card<'a> {
    name: &'a str,
    in_english: bool,
    species: usize,
    pending: usize,
}

impl Card<'_> {
    fn state(&self) -> &'static str {
        if self.in_english {
            "accepted-english-alias"
        } else if self.pending > 0 {
            "needs-review"
        } else if self.species > 0 {
            "species-aliases-only"
        } else {
            "no-aliases"
        }
    }
}

/// How far the names of one set or series are.
#[derive(Debug, Default)]
struct Named<'a> {
    id: Option<&'a str>,
    type_key: &'a str,
    name: &'a str,
    pending: usize,
    accepted: usize,
}

/// The first name there is stays.
fn name<'a>(kept: &mut &'a str, given: &'a str) {
    if kept.is_empty() {
        *kept = given;
    }
}

impl Candidate {
    fn record_or_type(&self) -> &str {
        self.target_id.as_deref().unwrap_or(&self.target_key)
    }
}

/// `buildCatalogAliasCoverage`
fn coverage(candidates: &[Candidate], items: &[Alias], records: &[Alias]) -> Value {
    let mut cards: Seen<'_, Card<'_>> = Seen::new();
    let mut named: Seen<'_, Named<'_>> = Seen::new();
    for candidate in candidates {
        if candidate.review_status != "pending" {
            continue;
        }
        if let Some(id) = candidate.target(ITEM) {
            let card = cards.of(id);
            card.pending += 1;
            name(&mut card.name, &candidate.native_printed_name);
            name(&mut card.name, &candidate.proposed_alias);
        } else if candidate.target_kind == RECORD {
            let one = named.of(candidate.record_or_type());
            if one.pending == 0 {
                one.id = candidate.target_id.as_deref();
                one.type_key = &candidate.target_key;
            }
            one.pending += 1;
            name(&mut one.name, &candidate.proposed_alias);
        }
    }
    for alias in items.iter().filter(|alias| alias.is_published()) {
        let card = cards.of(&alias.target);
        name(&mut card.name, &alias.alias_text);
        let is_species = alias.alias_type == "species-name";
        card.in_english |= !is_species && alias.alias_language_code.to_lowercase() == "en";
        card.species += usize::from(is_species);
    }
    for alias in records {
        let one = named.of(&alias.target);
        if one.id.is_none() {
            one.id = Some(&alias.target);
            one.type_key = &alias.type_key;
        }
        name(&mut one.name, &alias.alias_text);
        one.accepted += usize::from(alias.is_published());
    }
    let (cards, named) = (cards.sorted(), named.sorted());
    let in_state = |state| {
        cards
            .iter()
            .filter(|(_, card)| card.state() == state)
            .count()
    };
    let told: Vec<Value> = cards
        .iter()
        .map(|(id, card)| {
            json!({
                "catalogItemId": id,
                "displayName": card.name,
                "state": card.state(),
                "hasAcceptedEnglishAlias": card.in_english,
                "acceptedSpeciesAliasCount": card.species,
                "pendingCandidateCount": card.pending,
            })
        })
        .collect();
    let scopes: Vec<Value> = named
        .iter()
        .map(|(_, one)| {
            json!({
                "referenceRecordId": one.id,
                "typeKey": one.type_key,
                "displayName": one.name,
                "pendingCandidateCount": one.pending,
                "acceptedAliasCount": one.accepted,
            })
        })
        .collect();
    json!({
        "cardsWithAcceptedEnglishAlias": in_state("accepted-english-alias"),
        "cardsWithOnlySpeciesAliases": in_state("species-aliases-only"),
        "cardsNeedingReview": in_state("needs-review"),
        "expansionsAndSeriesNeedingReview": named.iter().filter(|(_, one)| one.pending > 0).count(),
        "cards": told,
        "referenceScopes": scopes,
    })
}

/// What the review is held to.
#[derive(Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Asked<'a> {
    provider_key: Option<&'a str>,
    source_profile_version: Option<&'a str>,
    alias_type: Option<&'a str>,
    review_statuses: Vec<&'a str>,
    observation_id: Option<&'a str>,
    target_kind: Option<&'a str>,
    target_id: Option<&'a str>,
}

impl<'a> Asked<'a> {
    /// `reviewFilterFromQuery`
    fn new(query: &'a Query) -> Self {
        let asked = |name| query.decoded(name).map(js::trim).and_then(filled);
        // A kind without an id would hold it to every candidate of the kind.
        let target = asked("targetKind").zip(asked("targetId"));
        let statuses = query.decoded("reviewStatuses").unwrap_or_default();
        let statuses = statuses.split(',').map(js::trim);
        Self {
            provider_key: asked("providerKey"),
            source_profile_version: asked("sourceProfileVersion"),
            alias_type: asked("aliasType"),
            review_statuses: statuses.filter_map(filled).collect(),
            observation_id: asked("observationId"),
            target_kind: target.map(|(kind, _)| kind),
            target_id: target.map(|(_, id)| id),
        }
    }

    fn filter(&self) -> Filter {
        let mut filter = Filter::default();
        let mut equal = |column: &str, value: Option<&str>| {
            if let Some(value) = value {
                filter.with(value, |at| format!("{column} = ${at}"));
            }
        };
        equal("target_kind", self.target_kind);
        equal("target_id", self.target_id);
        equal("alias_type", self.alias_type);
        equal("provider_key", self.provider_key);
        equal("source_profile_version", self.source_profile_version);
        equal("observation_id", self.observation_id);
        if !self.review_statuses.is_empty() {
            // No status has a comma in it: they are what was between the commas.
            filter.with(self.review_statuses.join(","), |at| {
                format!("review_status = ANY(string_to_array(${at}, ','))")
            });
        }
        filter
    }
}

async fn candidates(db: &Pool, asked: &Asked<'_>, limit: i64) -> Result<Vec<Candidate>, Failed> {
    let filter = asked.filter();
    let mut binds = filter.binds();
    binds.push(Bind::Whole(limit));
    let rest = format!(
        "{} ORDER BY candidate.first_observed_at DESC, alias_hash ASC LIMIT ${}",
        filter.sql(),
        binds.len()
    );
    let found = found(db, &rest, &binds).await?;
    let candidates = found.into_iter();
    candidates
        .map(|found| Candidate::new(found).ok_or_else(ungoverned))
        .collect()
}

fn ungoverned() -> Failed {
    Failed("an alias has a source without a policy".into())
}

async fn found(db: &Pool, rest: &str, binds: &[Bind<'_>]) -> Result<Vec<Found>, Failed> {
    let sql = format!(
        "SELECT *, {}, {} FROM {CANDIDATES} AS candidate{rest}",
        iso_utc("first_observed_at", "first_observed_at"),
        iso_utc("updated_at", "updated_at"),
    );
    let rows = rows::all(db, &sql, binds).await?;
    let rows = rows.into_iter().map(Value::Object);
    rows.map(rows::read).collect()
}

/// Those of some candidates that there are, in any order. `getSourceObservationAliasCandidate`
pub async fn chosen(db: &Pool, hashes: &[&str]) -> Result<Vec<Found>, Failed> {
    let chosen = " WHERE alias_hash = ANY($1::text[])";
    found(db, chosen, &[Bind::Texts(hashes)]).await
}

/// What was decided about the names of what the candidates are of.
async fn decided(
    db: &Pool,
    candidates: &[Candidate],
    kind: &str,
    select: &str,
) -> Result<Vec<Alias>, Failed> {
    let mut seen = HashSet::new();
    let targets = candidates.iter().filter_map(|one| one.target(kind));
    let ids: Vec<&str> = targets.filter(|id| seen.insert(*id)).collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = rows::all(db, select, &[Bind::Texts(&ids)]).await?;
    let rows = rows.into_iter().map(Value::Object);
    rows.map(rows::read).collect()
}

const ITEM_ALIASES: &str = "SELECT catalog_item_id AS target, alias_text, alias_language_code, alias_type, review_status FROM catalog_item_aliases WHERE catalog_item_id = ANY($1::text[]) ORDER BY catalog_item_id ASC, alias_type ASC, normalized_alias_text ASC";
const RECORD_ALIASES: &str = "SELECT reference_record_id AS target, type_key, alias_text, alias_language_code, alias_type, review_status FROM catalog_reference_record_aliases WHERE reference_record_id = ANY($1::text[]) ORDER BY reference_record_id ASC, alias_type ASC, normalized_alias_text ASC";

pub async fn review(db: &Pool, query: &Query) -> Result<Value, Failed> {
    let now = dates::now();
    let asked = Asked::new(query);
    let limit = held(query.decoded("limit"), 200, 1, 1000);
    let candidates = candidates(db, &asked, limit).await?;
    let items = decided(db, &candidates, ITEM, ITEM_ALIASES).await?;
    let records = decided(db, &candidates, RECORD, RECORD_ALIASES).await?;
    Ok(json!({
        "schemaVersion": SCHEMA,
        "generatedAt": time::iso(now),
        "filter": asked,
        "counts": Counts::of(&candidates),
        "candidates": candidates,
        "groups": groups(&candidates),
        "coverage": coverage(&candidates, &items, &records),
    }))
}

/// The names a record could have in other languages.
pub async fn of_record(db: &Pool, record: &str) -> Result<Vec<Candidate>, Failed> {
    let asked = Asked {
        target_kind: Some(RECORD),
        target_id: Some(record),
        ..Asked::default()
    };
    candidates(db, &asked, 200).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(values: Value) -> Found {
        let mut row = json!({
            "alias_hash": "a", "target_kind": "catalog-item", "target_id": "cat_1",
            "target_key": "name", "alias_text": "Pikachu", "alias_language_code": "en",
            "source_language_code": "ja", "alias_type": "official-equivalent", "confidence": "exact",
            "review_status": "pending", "provider_key": "tcgdex", "observation_id": "obs_1",
            "source_category": "curated-operator-mapping", "source_profile_key": "cards",
            "source_profile_version": "v1", "evidence": {}, "first_observed_at": "a", "updated_at": "b",
        });
        for (name, value) in values.as_object().unwrap() {
            row[name] = value.clone();
        }
        serde_json::from_value(row).unwrap()
    }

    fn of(values: Value) -> Candidate {
        Candidate::new(found(values)).unwrap()
    }

    #[test]
    fn only_a_name_an_operator_mapped_or_a_card_settles_needs_no_review() {
        for (source, name, _) in SOURCES {
            let governed = found(json!({ "source_category": source }))
                .governed()
                .unwrap();
            let is_taken = ["curated-operator-mapping", "species-card-name"].contains(&source);
            assert_eq!((governed.eligible, governed.official), (is_taken, is_taken));
            assert!(governed.reasons[0].starts_with(name), "{source}");
        }
        assert!(
            found(json!({ "source_category": "guess" }))
                .governed()
                .is_none()
        );
        let settled = found(json!({ "review_status": "accepted" }))
            .governed()
            .unwrap();
        assert!(settled.official && !settled.eligible);
    }

    #[test]
    fn indonesian_is_not_english_whatever_the_source() {
        let governed = |values| found(values).governed().unwrap();
        for values in [
            json!({ "source_language_code": " ID " }),
            json!({ "source_language_code": null, "alias_language_code": "id" }),
        ] {
            assert!(!governed(values).official);
        }
        let told = governed(json!({ "source_language_code": " ID " }));
        assert_eq!(
            told.reasons[0],
            "Language code ' ID ' is Indonesian and is never English evidence."
        );
        assert!(
            governed(json!({ "source_language_code": "", "alias_language_code": "id" })).official
        );
    }

    #[test]
    fn a_candidate_says_what_to_look_at_and_what_can_be_done() {
        let generated = of(json!({
            "alias_type": "generated-translation", "confidence": "generated",
            "source_category": "machine-translation", "source_language_code": "Id",
        }));
        assert_eq!(
            generated.warnings,
            [
                "generated-translation",
                "low-confidence-evidence",
                "never-official-source",
                "indonesian-id-not-english"
            ]
        );
        let actions = |status, target: Value| {
            let one = of(json!({ "review_status": status, "target_id": target }));
            (one.available_actions.join(" "), one.reviewable)
        };
        let id = json!("cat_1");
        let all = "alias.accept alias.reject alias.defer";
        assert_eq!(actions("pending", id.clone()), (all.into(), true));
        assert_eq!(
            actions("accepted", id.clone()),
            ("alias.revoke".into(), false)
        );
        assert_eq!(actions("revoked", id), ("alias.accept".into(), false));
        assert_eq!(actions("pending", Value::Null), (String::new(), false));
        assert_eq!(actions("pending", json!("")), (String::new(), false));
    }

    #[test]
    fn a_native_name_is_the_name_itself_or_what_the_evidence_says() {
        let name = |values| found(values).native_name();
        let evidence = json!({ "nativeName": " ", "sourceName": 25.0 });
        assert_eq!(name(json!({ "evidence": evidence })), "25");
        assert_eq!(name(json!({ "evidence": ["nativeName"] })), "Pikachu");
        let own =
            json!({ "alias_type": "provider-localized-name", "evidence": { "nativeName": "x" } });
        assert_eq!(name(own.clone()), "Pikachu");
        assert_eq!(of(own).native_language_code.as_deref(), Some("en"));
        let lines = found(json!({
            "observation_id": "", "source_language_code": null,
            "evidence": { "evidenceKind": true, "providerId": {} },
        }));
        let lines = lines.evidence();
        let keys: Vec<&str> = lines
            .iter()
            .map(|line| line["key"].as_str().unwrap())
            .collect();
        assert_eq!(
            keys,
            [
                "sourceCategory",
                "provider",
                "sourceProfileVersion",
                "evidenceKind"
            ]
        );
        assert_eq!(lines[3]["value"], "true");
    }

    #[test]
    fn candidates_are_grouped_by_each_thing_they_have() {
        let candidates = [
            of(json!({ "observation_id": "" })),
            of(
                json!({ "target_kind": RECORD, "target_key": "expansion", "target_id": null, "observation_id": "B" }),
            ),
            of(
                json!({ "target_kind": RECORD, "target_key": "expansion", "target_id": "ref_1", "observation_id": "a" }),
            ),
        ];
        let told: Vec<String> = groups(&candidates)
            .iter()
            .map(|group| {
                format!(
                    "{}={}",
                    group["scope"].as_str().unwrap(),
                    group["value"].as_str().unwrap()
                )
            })
            .collect();
        assert_eq!(
            told,
            [
                "provider=tcgdex",
                "unit=cards",
                "language=en",
                "expansion=expansion",
                "expansion=ref_1",
                "source-observation=",
                "source-observation=a",
                "source-observation=B",
                "catalog-item=cat_1",
                "reference-record=ref_1"
            ]
        );
    }

    #[test]
    fn coverage_counts_what_is_published_and_what_waits() {
        let alias = |target: &str, kind: &str, language: &str, status: &str| Alias {
            target: target.into(),
            type_key: "expansion".into(),
            alias_text: "Told".into(),
            alias_language_code: language.into(),
            alias_type: kind.into(),
            review_status: status.into(),
        };
        let candidates = [
            of(json!({ "target_id": "cat_b" })),
            of(json!({ "target_id": "cat_a", "alias_text": "" })),
            of(json!({ "target_id": "cat_c", "review_status": "accepted" })),
            of(json!({ "target_id": "" })),
            of(json!({ "target_kind": RECORD, "target_key": "series", "target_id": null })),
        ];
        let items = [
            alias("cat_a", "official-equivalent", "EN", "accepted"),
            alias("cat_c", "species-name", "en", "auto-accepted"),
            alias("cat_c", "official-equivalent", "en", "rejected"),
            alias("cat_d", "official-equivalent", "de", "accepted"),
        ];
        let records = [alias("ref_1", "set-equivalent", "ja", "revoked")];
        let told = coverage(&candidates, &items, &records);
        let states: Vec<String> = told["cards"]
            .as_array()
            .unwrap()
            .iter()
            .map(|card| {
                format!(
                    "{} {} {}",
                    card["catalogItemId"], card["displayName"], card["state"]
                )
            })
            .collect();
        assert_eq!(
            states.join(", ").replace('"', ""),
            "cat_a Told accepted-english-alias, cat_b Pikachu needs-review, cat_c Told species-aliases-only, cat_d Told no-aliases"
        );
        assert_eq!(told["expansionsAndSeriesNeedingReview"], 1);
        let scopes = &told["referenceScopes"];
        assert_eq!(scopes[0]["referenceRecordId"], "ref_1");
        assert_eq!(scopes[0]["acceptedAliasCount"], 0);
        assert_eq!(
            (&scopes[1]["referenceRecordId"], &scopes[1]["typeKey"]),
            (&Value::Null, &json!("series"))
        );
    }

    #[test]
    fn a_review_is_held_to_a_target_only_when_it_is_named_in_full() {
        let of = |query: &str| {
            let query = Query::parse(Some(query));
            let asked = Asked::new(&query);
            (asked.filter().sql(), serde_json::to_string(&asked).unwrap())
        };
        let (sql, told) =
            of("targetKind=reference-record&reviewStatuses=+pending+,,accepted&aliasType=+");
        assert_eq!(sql, " WHERE review_status = ANY(string_to_array($1, ','))");
        assert_eq!(
            told,
            r#"{"providerKey":null,"sourceProfileVersion":null,"aliasType":null,"reviewStatuses":["pending","accepted"],"observationId":null,"targetKind":null,"targetId":null}"#
        );
        let (sql, _) =
            of("targetKind=a&targetId=b&observationId=c&sourceProfileVersion=d&providerKey=e");
        assert_eq!(
            sql,
            " WHERE target_kind = $1 AND target_id = $2 AND provider_key = $3 AND source_profile_version = $4 AND observation_id = $5"
        );
    }
}

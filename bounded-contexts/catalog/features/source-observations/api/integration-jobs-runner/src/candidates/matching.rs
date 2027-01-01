//! Which observations are one card: `promotion/catalog-merge-candidate-matcher.ts`.
use super::{Proposed, Row};
use chase_sets_catalog_api::decisions::compare;
pub use chase_sets_catalog_bulk_review_jobs_runner::promotion::facts::{fingerprint, id_for};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{facts::UNKNOWN_FINISH, list, text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

/// An accepted row of `catalog_provider_scope_mappings`.
#[derive(Debug, Clone, PartialEq)]
pub struct Mapping {
    pub provider: String,
    pub unit: String,
    /// The record of the scope it places a provider's set in.
    pub scope: String,
    pub line: Option<String>,
    pub series: Option<String>,
    pub set: Option<String>,
    pub name: Option<String>,
    pub language: Option<String>,
}

/// The ingestion unit of each version of a profile, by its provider, key and version.
#[derive(Debug, Clone, Default)]
pub struct Units(HashMap<[String; 3], String>);

impl Units {
    pub fn add(&mut self, provider: &str, profile: &str, version: &str, unit: &str) {
        self.0
            .insert(named(provider, profile, version), unit.into());
    }

    fn of(&self, row: &Row) -> Option<&str> {
        let unit = self
            .0
            .get(&named(&row.provider, &row.profile, &row.version));
        unit.map(String::as_str).filter(|unit| !unit.is_empty())
    }
}

/// `catalogProviderProfileVersionLookupKey`
fn named(provider: &str, profile: &str, version: &str) -> [String; 3] {
    [
        small(provider),
        small(profile),
        js::trim(version).to_owned(),
    ]
}

/// What of a mapping is compared, each once.
struct Placed<'a> {
    of: &'a Mapping,
    provider: String,
    unit: Option<String>,
    language: Option<String>,
    set: Option<String>,
    name: Option<String>,
    series: Option<String>,
    line: Option<String>,
}

impl<'a> Placed<'a> {
    fn new(of: &'a Mapping) -> Self {
        Self {
            provider: of.provider.to_lowercase(),
            unit: canonical(Some(&of.unit)),
            language: canonical(of.language.as_deref()),
            set: canonical(of.set.as_deref()),
            name: canonical(of.name.as_deref()),
            series: canonical(of.series.as_deref()),
            line: canonical(of.line.as_deref()),
            of,
        }
    }
}

/// Where a provider says its record belongs.
struct Observed {
    provider: String,
    language: Option<String>,
    sets: Vec<String>,
    names: Vec<String>,
    /// What the mappings without an id of a set may call the set by too.
    options: Vec<String>,
    series: Vec<String>,
    lines: Vec<String>,
}

impl Observed {
    fn new(row: &Row) -> Self {
        let facts = &*row.normalized;
        let told = |values: &[Option<&Value>]| -> Vec<String> {
            let told = values
                .iter()
                .filter_map(|value| canonical(value.as_ref()?.as_str()));
            told.collect()
        };
        let provider = row.provider.to_lowercase();
        let code = told(&[facts.get("setCode")]);
        let sets = match provider.as_str() {
            "scryfall" => code.clone(),
            _ => {
                let boxed = list(facts, "boxOfSetEvidence").iter();
                let boxed: HashSet<&str> = boxed.filter_map(|id| fact(Some(id))).collect();
                // A boxed product names its set only by the sets it boxes.
                let boxed = boxed.into_iter().filter_map(|id| canonical(Some(id)));
                let boxed: Vec<String> = boxed.collect();
                let mut sets = told(&[facts.get("setId"), facts.get("expansionId")]);
                if boxed.len() == 1 {
                    sets.extend(boxed);
                }
                sets
            }
        };
        // `providerSetOptionCoordinates`
        let options = match provider.as_str() {
            "lorcanajson" | "lorcast" | "mtgjson" | "scryfall" => code,
            "scrydex" | "ygojson" => sets.clone(),
            _ => Vec::new(),
        };
        let declared = facts.get("mergeIdentity").and_then(|of| of.get("setName"));
        Self {
            language: canonical(Some(&row.language)),
            names: told(&[facts.get("setName"), facts.get("expansionName"), declared]),
            series: told(&[facts.get("seriesId")]),
            lines: told(&[facts.get("productLineId")]),
            provider,
            sets,
            options,
        }
    }

    /// `providerScopeMappingNamesSetOf`: a series or product line has many sets, so it can rule a
    /// mapping out but places nothing by itself.
    fn is_of_the_set(&self, placed: &Placed<'_>) -> bool {
        let options = match placed.set {
            Some(_) => &[][..],
            None => &self.options,
        };
        let checks = [
            (true, &placed.set, &self.sets[..], &[][..]),
            (true, &placed.name, &self.names, options),
            (false, &placed.series, &self.series, &[]),
            (false, &placed.line, &self.lines, &[]),
        ];
        let mut has_set = false;
        for (is_set, expected, observed, more) in checks {
            let Some(expected) = expected else { continue };
            if observed.is_empty() && more.is_empty() {
                continue;
            }
            if !observed.contains(expected) && !more.contains(expected) {
                return false;
            }
            has_set |= is_set;
        }
        has_set && (placed.language.is_none() || placed.language == self.language)
    }
}

/// Why an observation is in no candidate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unplaced {
    Unmapped,
    Ambiguous,
    Nameless,
    /// A reviewed candidate has its finish.
    Held,
}

/// `HeldFinish`: the finish a reviewed candidate was decided under, for a member whose provider
/// states another one now.
#[derive(Debug, Clone, PartialEq)]
pub struct Finish {
    pub candidate: String,
    pub variant: Value,
    /// Every member of that candidate, so its own are told from another print of this finish.
    pub members: Arc<HashSet<String>>,
}

/// Those finishes, by the observation.
pub type Finishes = HashMap<String, Finish>;

/// A key a provider has for a card.
type Key = (String, String);

/// An observation whose scope and card are known.
struct Matched<'a> {
    row: &'a Row,
    identity: Value,
    fingerprint: String,
    items: Vec<Key>,
    /// Keys a provider gives to different cards. They only warn.
    shared: Vec<Key>,
    products: Vec<Value>,
}

/// `buildCatalogMergeCandidatesFromObservations`: the candidates, and the ids of the observations that
/// are in none.
pub fn candidates(
    rows: &[&Row],
    units: &Units,
    mappings: &[Mapping],
    held: &Finishes,
    added_at: &str,
) -> (Vec<Proposed>, HashMap<String, Unplaced>) {
    let placed: Vec<Placed<'_>> = mappings.iter().map(Placed::new).collect();
    let (mut matched, mut unplaced) = (Vec::with_capacity(rows.len()), HashMap::new());
    for row in rows {
        match Matched::new(row, units, &placed, held.get(&row.id)) {
            Ok(one) => matched.push(one),
            Err(why) => {
                unplaced.insert(row.id.clone(), why);
            }
        }
    }
    set_held_aside(&mut matched, held, &mut unplaced);
    matched.sort_by(|left, right| compare(&left.row.id, &right.row.id));
    set_shared_aside(&mut matched);
    let groups = groups(&matched).into_iter();
    let mut proposed: Vec<Proposed> = groups.map(|group| candidate(&group, added_at)).collect();
    proposed.sort_by(|left, right| compare(&left.id, &right.id));
    (proposed, unplaced)
}

impl<'a> Matched<'a> {
    /// `toMatchableObservation`
    fn new(
        row: &'a Row,
        units: &Units,
        placed: &[Placed<'_>],
        held: Option<&Finish>,
    ) -> Result<Self, Unplaced> {
        let unit = canonical(units.of(row));
        if unit.is_none() {
            return Err(Unplaced::Unmapped);
        }
        let observed = Observed::new(row);
        let placed = placed.iter().filter(|placed| {
            placed.provider == observed.provider
                && placed.unit == unit
                && observed.is_of_the_set(placed)
        });
        let scopes = sorted_unique(placed.map(|placed| placed.of.scope.as_str()));
        let scope = match scopes.as_slice() {
            [scope] => scope,
            [] => return Err(Unplaced::Unmapped),
            _ => return Err(Unplaced::Ambiguous),
        };
        let facts = &*row.normalized;
        let mut identity = identity(facts, scope).ok_or(Unplaced::Nameless)?;
        if let Some(held) = held {
            identity["variantKey"] = held.variant.clone();
        }
        let name = sealed_name(facts, &identity);
        let mut products = list(facts, "externalProductReferences").to_vec();
        if text(facts, "kind") == Some("provider-product") {
            products.extend_from_slice(list(facts, "skuReferences"));
        }
        Ok(Self {
            row,
            fingerprint: fingerprint(&identity, name),
            identity,
            items: unique(
                list(facts, "externalCatalogItemReferences")
                    .iter()
                    .filter_map(key),
                |(provider, external)| (provider.clone(), external.to_lowercase()),
            ),
            shared: Vec::new(),
            products: unique(products.iter().filter_map(product), |product| {
                let external = text(product, "externalKey").unwrap_or_default();
                (product["providerKey"].to_string(), external.to_lowercase())
            }),
        })
    }
}

fn key(of: &Value) -> Option<Key> {
    let provider = fact(of.get("providerKey"))?.to_lowercase();
    Some((provider, fact(of.get("externalKey"))?.to_owned()))
}

/// The key as it is compared: `catalogItemReferenceKey`.
fn compared((provider, external): &Key) -> String {
    format!("{provider}:{}", external.to_lowercase())
}

/// One of `normalizeExternalProductReferences`.
fn product(of: &Value) -> Option<Value> {
    let (provider, external) = key(of)?;
    let options = list(of, "selectedOptions").iter().filter_map(|option| {
        let dimension = fact(option.get("dimensionId"))?;
        Some((dimension, fact(option.get("optionId"))?))
    });
    let options = unique(options, |option| *option).into_iter();
    let options: Value = options
        .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }))
        .collect();
    Some(json!({
        "providerKey": provider,
        "externalKey": external,
        "selectedOptions": options,
        "reviewEvidence": of.get("reviewEvidence"),
    }))
}

/// `candidateIdentityFor`
fn identity(facts: &Value, scope: &str) -> Option<Value> {
    let declared = facts.get("mergeIdentity");
    let declared = |member: &str| fact(declared.and_then(|of| of.get(member)));
    let own = |member: &str| fact(facts.get(member));
    let language = declared("languageCode").or_else(|| own("languageCode"))?;
    let form = declared("productForm")
        .or_else(|| own("sealedProductForm"))
        .or_else(|| own("productForm"))
        .or_else(|| own("kind"));
    Some(json!({
        "scopeRecordId": scope,
        "collectorNumber": declared("collectorNumber").or_else(|| own("cardNumber")),
        "languageCode": language.to_lowercase(),
        "productForm": form,
        "variantKey": own("cardVariantKey"),
        "barcode": declared("barcode").or_else(|| own("barcode")),
    }))
}

/// `distinguishingSealedProductName`
fn sealed_name<'a>(facts: &'a Value, identity: &Value) -> Option<&'a str> {
    fact(facts.get("sealedProductForm"))?;
    if !identity["collectorNumber"].is_null() || !identity["barcode"].is_null() {
        return None;
    }
    let declared = facts.get("mergeIdentity");
    let printed = declared.and_then(|of| of.get("printedProductName"));
    fact(printed).or_else(|| fact(facts.get("name")))
}

/// `withoutHeldFinishes`: a provider can move a card's own record to another finish and record the old
/// one anew. The reviewed candidate keeps the old finish with the record it was decided on, so the
/// new record waits.
fn set_held_aside(
    matched: &mut Vec<Matched<'_>>,
    held: &Finishes,
    unplaced: &mut HashMap<String, Unplaced>,
) {
    let holders = matched.iter().filter_map(|of| {
        let held = held.get(&of.row.id)?;
        let provider = of.row.provider.clone();
        Some((of.fingerprint.clone(), provider, held.members.clone()))
    });
    let holders: Vec<_> = holders.collect();
    matched.retain(
        |Matched {
             row, fingerprint, ..
         }| {
            let waits = holders.iter().any(|(card, provider, members)| {
                card == fingerprint && *provider == row.provider && !members.contains(&row.id)
            });
            if waits {
                unplaced.insert(row.id.clone(), Unplaced::Held);
            }
            !waits
        },
    );
}

/// `describesDifferentCards`
fn are_different(records: &[&Value]) -> bool {
    let identities = records.iter().filter_map(|facts| identity(facts, ""));
    let identities: Vec<Value> = identities.collect();
    ["collectorNumber", "languageCode", "variantKey"]
        .iter()
        .any(|member| {
            let told = identities
                .iter()
                .filter_map(|of| canonical(text(of, member)));
            told.collect::<HashSet<_>>().len() > 1
        })
}

/// `setAsideSharedReferences`
fn set_shared_aside(matched: &mut [Matched<'_>]) {
    let mut carriers: HashMap<String, HashMap<String, Vec<&Value>>> = HashMap::new();
    for of in matched.iter() {
        for key in &of.items {
            let by_provider = carriers.entry(compared(key)).or_default();
            let records = by_provider.entry(small(&of.row.provider)).or_default();
            records.push(&of.row.normalized);
        }
    }
    let is_shared = |by_provider: &HashMap<String, Vec<&Value>>| {
        let mut records = by_provider.values();
        records.any(|records| records.len() > 1 && are_different(records))
    };
    let shared = carriers.into_iter().filter(|(_, by)| is_shared(by));
    let shared: HashSet<String> = shared.map(|(key, _)| key).collect();
    for of in matched {
        let items = std::mem::take(&mut of.items).into_iter();
        (of.shared, of.items) = items.partition(|key| shared.contains(&compared(key)));
    }
}

/// `connectedGroups`: those of one card, or with a key in common.
fn groups<'a, 'b>(matched: &'b [Matched<'a>]) -> Vec<Vec<&'b Matched<'a>>> {
    fn root(parents: &mut [usize], mut at: usize) -> usize {
        while parents[at] != at {
            parents[at] = parents[parents[at]];
            at = parents[at];
        }
        at
    }
    let mut parents: Vec<usize> = (0..matched.len()).collect();
    let mut first: HashMap<(u8, String), usize> = HashMap::new();
    for (at, of) in matched.iter().enumerate() {
        let keys = of.items.iter().map(|key| (2, compared(key)));
        let own = [(0, of.row.id.clone()), (1, of.fingerprint.clone())];
        for key in own.into_iter().chain(keys) {
            let other = *first.entry(key).or_insert(at);
            let (left, right) = (root(&mut parents, other), root(&mut parents, at));
            parents[right] = left;
        }
    }
    let mut groups: Vec<Vec<&Matched<'_>>> = Vec::new();
    let mut places: HashMap<usize, usize> = HashMap::new();
    for (at, of) in matched.iter().enumerate() {
        let root = root(&mut parents, at);
        let place = *places.entry(root).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[place].push(of);
    }
    groups
}

/// `candidateFromGroup`. The group is in the order of its ids.
fn candidate(group: &[&Matched<'_>], added_at: &str) -> Proposed {
    let first = group[0];
    let ids = |of: &[&Matched<'_>]| sorted_unique(of.iter().map(|of| of.row.id.as_str()));
    let blocking =
        |code: &str, message: &str, at: &str, of: &[&Matched<'_>], old: Value, new: Value| {
            json!({
                "code": code,
                "severity": "blocking",
                "message": message,
                "fieldPath": at,
                "observationIds": ids(of),
                "existingValue": old,
                "proposedValue": new,
            })
        };
    let mut fields = Fields::project(group, &first.identity);

    let mut conflicts = Vec::new();
    let cards = sorted_unique(group.iter().map(|of| of.fingerprint.as_str()));
    if cards.len() > 1 {
        conflicts.push(blocking(
            "merge-identity-mismatch",
            "Exact external reference matched observations with different merge identities.",
            "identity",
            group,
            cards.into(),
            first.fingerprint.as_str().into(),
        ));
    }
    // `unknownFinishes`: a buyer pays for a finish, so a card whose finish nobody knows waits for one.
    let is_unknown = |of: &&&Matched<'_>| {
        of.row.normalized.get("cardVariantKey") == Some(&UNKNOWN_FINISH.into())
    };
    let unknown: Vec<&Matched<'_>> = group.iter().filter(is_unknown).copied().collect();
    if !unknown.is_empty() {
        conflicts.push(blocking(
            "unknown-finish",
            "Nothing tells which finish this card was printed in.",
            "catalogItem.cardVariant",
            &unknown,
            Value::Null,
            Value::Null,
        ));
    }
    conflicts.append(&mut fields.conflicts);
    for key in unique(group.iter().flat_map(|of| &of.items), |key| compared(key)) {
        let key = compared(key);
        let has_key = |of: &&&Matched<'_>| of.items.iter().any(|own| compared(own) == key);
        let holders: Vec<&Matched<'_>> = group.iter().filter(has_key).copied().collect();
        let cards = sorted_unique(holders.iter().map(|of| of.fingerprint.as_str()));
        if cards.len() > 1 {
            conflicts.push(blocking(
                "repeated-external-catalog-item-reference",
                "One provider identifier appears on materially different Source Observation identities.",
                "externalCatalogItemReferences",
                &holders,
                key.into(),
                cards.into(),
            ));
        }
    }
    let items = sorted_unique(group.iter().filter_map(|of| of.row.item.as_deref()));
    if items.len() > 1 {
        let one = items[0].as_str().into();
        conflicts.push(blocking(
            "multiple-existing-catalog-items",
            "Matched Source Observations point at more than one existing Catalog Item.",
            "matches.catalogItemId",
            group,
            items.clone().into(),
            one,
        ));
    }
    for key in unique(group.iter().flat_map(|of| &of.shared), |key| compared(key)) {
        let (provider, external) = key;
        let key = compared(key);
        let has_key = |of: &&&Matched<'_>| of.shared.iter().any(|own| compared(own) == key);
        let holders = group.iter().filter(has_key).map(|of| of.row.id.as_str());
        fields.warnings.push(json!({
            "code": "shared-external-catalog-item-reference",
            "message": format!("The provider gives {provider} id {external} to more than one card, so it is left off this candidate."),
            "fieldPath": "externalCatalogItemReferences",
            "observationIds": holders.collect::<Vec<_>>(),
        }));
    }

    let only = match items.as_slice() {
        [only] => Some(only.as_str()),
        _ => None,
    };
    let membership: Value = { group.iter() }
        .map(|Matched { row, .. }| {
            json!({
                "observationId": row.id,
                "syncRunId": row.run,
                "providerKey": row.provider,
                "externalKey": row.external,
                "sourceRecordHash": row.hash,
                "sourceProfileKey": row.profile,
                "sourceProfileVersion": row.version,
                "sourceMappingFingerprint": row.fingerprint,
                "observedAt": row.observed_at,
                "addedAt": added_at,
            })
        })
        .collect();
    let keys = unique(group.iter().flat_map(|of| &of.items), |key| (*key).clone());
    let keys: Value = { keys.into_iter() }
        .map(|(provider, external)| json!({ "providerKey": provider, "externalKey": external }))
        .collect();
    let products = unique(group.iter().flat_map(|of| &of.products), |of| {
        (of["providerKey"].to_string(), of["externalKey"].to_string())
    });
    let snapshot = json!({
        "identityFingerprint": first.fingerprint,
        "syncRunIds": sorted_unique(group.iter().filter_map(|of| of.row.run.as_deref())),
        "identity": first.identity,
        "membership": membership,
        "matches": { "catalogItemId": only, "productIds": [] },
        "proposedCatalogItemFacts": fields.facts,
        "proposedExternalCatalogItemReferences": keys,
        "proposedExternalProductReferences": products,
        "conflicts": conflicts,
        "warnings": fields.warnings,
        "fieldProvenance": fields.provenance,
        "promotionIntent": if only.is_some() { "update-catalog-item" } else { "create-catalog-item" },
    });
    Proposed {
        id: id_for(&first.fingerprint),
        snapshot: snapshot.into(),
    }
}

const FIELDS: [&str; 10] = [
    "name",
    "setName",
    "expansionName",
    "collectorNumber",
    "rarity",
    "releaseDate",
    "releaseYear",
    "productLineName",
    "productForm",
    "barcode",
];

/// What one observation says of a field.
struct Said<'a> {
    row: &'a Row,
    value: Value,
    dated: Option<Dated>,
}

/// `projectCandidateFields`
#[derive(Default)]
struct Fields {
    facts: Map<String, Value>,
    conflicts: Vec<Value>,
    warnings: Vec<Value>,
    provenance: Vec<Value>,
}

impl Fields {
    fn project(group: &[&Matched<'_>], identity: &Value) -> Self {
        let mut fields = Self::default();
        for field in FIELDS {
            let said = group.iter().filter_map(|Matched { row, .. }| {
                let value = value_of(field, &row.normalized, identity)?;
                let kind = text(&row.normalized, "kind").unwrap_or_default();
                let is_date = ["releaseDate", "releaseYear"].contains(&field);
                let dated = is_date.then(|| dated(&row.provider, kind)).flatten();
                Some(Said { row, value, dated })
            });
            fields.add(field, &said.collect::<Vec<_>>());
        }
        let pictures = { group.iter() }.filter_map(|of| {
            let urls = of.row.normalized.get("imageUrls")?;
            urls.as_array().filter(|urls| !urls.is_empty())?;
            Some((of.row, js::stringify(urls)))
        });
        let pictures: Vec<_> = pictures.collect();
        if pictures.iter().any(|(_, urls)| *urls != pictures[0].1) {
            let ids: Vec<&str> = pictures.iter().map(|(row, _)| row.id.as_str()).collect();
            fields.warnings.push(json!({
                "code": "image-source-differs",
                "message": "Provider image URLs differ; keep image choice reviewable before promotion.",
                "fieldPath": "catalogItem.imageUrls",
                "observationIds": ids,
            }));
        }
        fields
    }

    fn add(&mut self, field: &str, said: &[Said<'_>]) {
        let written = |of: &Said<'_>| js::stringify(&of.value);
        // `competingMergeCandidateFieldEntries`: a set's date gives way to another that is the
        // card's own.
        let own: Vec<String> = { said.iter() }
            .filter(|of| of.dated == Some(Dated::Own))
            .map(written)
            .collect();
        let competes = |of: &Said<'_>| {
            own.is_empty() || of.dated != Some(Dated::Set) || own.contains(&written(of))
        };
        let Some(first) = said.iter().position(&competes) else {
            return;
        };
        let competing: Vec<&Said<'_>> = said.iter().filter(|of| competes(of)).collect();
        let (value, at) = (&said[first].value, format!("catalogItem.{field}"));
        self.facts.insert(field.to_owned(), value.clone());
        let confidence = if said.len() == 1 { "exact" } else { "high" };
        self.provenance
            .push(provenance(&at, &said[first], confidence));
        let distinct = unique(competing.iter(), |of| js::stringify(&of.value));
        if distinct.len() > 1 {
            let ids = competing.iter().map(|of| of.row.id.as_str());
            let others: Vec<&Value> = distinct[1..].iter().map(|of| &of.value).collect();
            self.conflicts.push(json!({
                "code": format!("{field}-mismatch"),
                "severity": "blocking",
                "message": format!("Provider observations disagree about {field}."),
                "fieldPath": at,
                "observationIds": sorted_unique(ids),
                "existingValue": others,
                "proposedValue": value,
            }));
        }
        for (place, of) in said.iter().enumerate() {
            if place != first && (distinct.len() > 1 || !competes(of)) {
                self.provenance.push(provenance(&at, of, "candidate"));
            }
        }
    }
}

fn provenance(at: &str, of: &Said<'_>, confidence: &str) -> Value {
    json!({
        "fieldPath": at,
        "value": of.value,
        "observationId": of.row.id,
        "providerKey": of.row.provider,
        "sourceProfileKey": of.row.profile,
        "sourceProfileVersion": of.row.version,
        "confidence": confidence,
        "evidence": {
            "sourceField": at.strip_prefix("catalogItem.").unwrap_or(at),
            "sourceMappingFingerprint": of.row.fingerprint,
        },
    })
}

/// `extractMergeCandidateFieldValue`
fn value_of(field: &str, facts: &Value, identity: &Value) -> Option<Value> {
    let own = |member: &str| fact(facts.get(member));
    let card = |member: &str| text(identity, member);
    let said = match field {
        "releaseYear" => return facts.get(field).filter(|year| year.is_number()).cloned(),
        "setName" => own(field).or_else(|| own("expansionName")),
        "collectorNumber" => own("cardNumber").or_else(|| card(field)),
        "productForm" => own("sealedProductForm")
            .or_else(|| own(field))
            .or_else(|| own("kind"))
            .or_else(|| card(field)),
        "barcode" => own(field).or_else(|| card(field)),
        _ => own(field),
    };
    said.map(Value::from)
}

/// Whether a release date is the card's own, or that of its set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dated {
    Own,
    Set,
}

/// `providers/release-date-source.ts`
fn dated(provider: &str, kind: &str) -> Option<Dated> {
    Some(match (small(provider).as_str(), kind) {
        ("lorcast", "lorcana-card-print")
        | ("scrydex" | "scryfall", "magic-card-print")
        | ("ygojson", "yugioh-sealed-product") => Dated::Own,
        ("lorcanajson", "lorcana-card-print" | "lorcana-set-reference")
        | ("lorcast", "lorcana-set-reference")
        | ("mtgjson", "magic-card-print" | "magic-set-reference")
        | (
            "scrydex",
            "lorcana-card-print"
            | "lorcana-set-reference"
            | "lorcana-sealed-product"
            | "one-piece-card-print"
            | "one-piece-set-reference"
            | "one-piece-sealed-product",
        )
        | ("tcgdex", "pokemon-card")
        | (
            "tcgplayer",
            "lorcana-sealed-product" | "magic-sealed-product" | "pokemon-sealed-product",
        )
        | ("ygojson", "yugioh-set-reference")
        | ("ygoprodeck", "yugioh-card-print" | "yugioh-set-reference") => Dated::Set,
        _ => return None,
    })
}

/// `stringFact`
pub fn fact(value: Option<&Value>) -> Option<&str> {
    let said = js::trim(value?.as_str()?);
    (!said.is_empty()).then_some(said)
}

/// `canonicalText`
fn canonical(said: Option<&str>) -> Option<String> {
    Some(small(said?)).filter(|said| !said.is_empty())
}

fn small(said: &str) -> String {
    js::trim(said).to_lowercase()
}

/// `uniqueBy`
fn unique<T, K: std::hash::Hash + Eq>(
    all: impl IntoIterator<Item = T>,
    key: impl Fn(&T) -> K,
) -> Vec<T> {
    let mut seen = HashSet::new();
    let all = all.into_iter();
    all.filter(|one| seen.insert(key(one))).collect()
}

/// `sortedUnique`
pub fn sorted_unique<'a>(all: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let all = all.into_iter().map(js::trim).filter(|one| !one.is_empty());
    let mut all: Vec<String> = unique(all, |one| *one)
        .into_iter()
        .map(str::to_owned)
        .collect();
    all.sort_by(|left, right| compare(left, right));
    all
}

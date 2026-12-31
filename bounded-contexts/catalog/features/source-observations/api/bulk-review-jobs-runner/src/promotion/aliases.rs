//! The other names of a promoted card and of its set that its observation found: which of them
//! become facts of the Catalog, and which are taken back. `provider-promotion-alias-planner.ts`,
//! `provider-promotion-alias-writer.ts` and `alias-equivalence/domain`.
use super::{
    Entry, Refusal, alike,
    apply::{Fault, Store},
    discovery::Reads,
    item::Written,
    keys,
    profile::small,
    session::Write,
    text,
};
use chase_sets_catalog_admin_item_runner::{Collation, identity};
use chase_sets_projection_runner::js;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};

pub const ITEM: &str = "catalog-item";
pub const RECORD: &str = "reference-record";
/// `CATALOG_ALIAS_STREAM_PREFIX`
pub const STREAM: &str = "catalog.alias-";
const PROPOSED: &str = "catalog.alias.proposed";
const ACCEPTED: &str = "catalog.alias.accepted";
const REVOKED: &str = "catalog.alias.revoked";
const ACTOR: &str = "system";
/// `CATALOG_ALIAS_SOURCE_GOVERNANCE_POLICY_VERSION`
pub(crate) const POLICY: &str = "alias-source-governance-v1";
const ACCEPT: &str = "Accepted alias promoted from reviewed Source Observation evidence.";
/// `catalogAliasOfficialEnglishPrecedenceOrder`: whose English name counts, the strongest first.
const OFFICIAL: [&str; 4] = [
    "official-english-source",
    "curated-operator-mapping",
    "provider-same-id-localized-endpoint",
    SPECIES_NAME,
];
/// Where a name is from that a card's own facts settle.
pub(crate) const SPECIES_NAME: &str = "species-card-name";
const UNSETTLED: &str = "The provider's record no longer settles this name.";
pub(crate) const EQUIVALENT: &str = "official-equivalent";
const TYPES: [&str; 6] = [
    EQUIVALENT,
    "provider-localized-name",
    "species-name",
    "literal-translation",
    "romanization",
    "generated-translation",
];
/// `REFERENCE_RECORD_ALIAS_TYPES`
const RECORD_TYPES: [&str; 2] = ["set-equivalent", "series-equivalent"];
const CONFIDENCES: [&str; 5] = ["exact", "high", "candidate", "generated", "manual"];

/// What the promotion of aliases asks of the projected rows.
#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Rows: Reads {
    /// `listCandidatesForObservation`
    async fn aliases(&mut self, observation: &str) -> Result<Vec<Alias>, Self::Error>;

    /// The hashes of what an Item or a record is called now.
    async fn published(&mut self, kind: &str, id: &str) -> Result<Vec<String>, Self::Error>;

    /// `listPublishableCatalogItemAliases`
    async fn names(&mut self, item: &str) -> Result<Vec<Name>, Self::Error>;

    /// The target the same alias of its observation was found to be of before.
    async fn target(&mut self, alias: &Alias) -> Result<Option<String>, Self::Error>;

    /// Keeps a candidate in place of the one with the other hash, which had no target yet.
    async fn keep(&mut self, alias: &Alias, before: &str, now: &str) -> Result<(), Self::Error>;
}

/// A name an Item is known by, as its row has it.
#[derive(Debug, Clone, PartialEq)]
pub struct Name {
    pub hash: String,
    pub category: String,
    pub review: String,
    pub alias: identity::Alias,
}

/// `CatalogAliasCandidate`
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Alias {
    pub kind: String,
    /// The Item or the record it names, once that is known.
    pub id: Option<String>,
    pub key: String,
    pub text: String,
    pub normalized: String,
    pub language: String,
    pub source_language: Option<String>,
    pub of: String,
    pub confidence: String,
    pub review: String,
    pub provider: String,
    pub observation: Option<String>,
    pub category: String,
    pub profile: String,
    pub version: String,
    pub fingerprint: String,
    pub evidence: Value,
    pub hash: String,
}

fn must(holds: bool, told: impl FnOnce() -> String) -> Result<(), Refusal> {
    holds.then_some(()).ok_or_else(|| Refusal::plain(told()))
}

fn is_published(review: &str) -> bool {
    ["accepted", "auto-accepted"].contains(&review)
}

fn is_withdrawn(review: &str) -> bool {
    ["rejected", "revoked"].contains(&review)
}

impl Alias {
    /// `buildCatalogAliasCandidate`
    pub fn built(self) -> Result<Self, Refusal> {
        let trimmed = |text: &str| js::trim(text).to_owned();
        let filled = |text: Option<String>| text.map(|of| trimmed(&of)).filter(|of| !of.is_empty());
        let words = |words: &str| {
            let words = words.to_owned();
            move || words
        };
        let written = trimmed(&self.text);
        must(
            !written.is_empty(),
            words("Alias candidates require non-empty alias text."),
        )?;
        let Self { of, confidence, .. } = &self;
        let is_of_record = RECORD_TYPES.contains(&of.as_str());
        must(is_of_record || TYPES.contains(&of.as_str()), || {
            format!("Unknown Catalog Alias type '{of}'.")
        })?;
        must(CONFIDENCES.contains(&confidence.as_str()), || {
            format!("Unknown Catalog Alias confidence '{confidence}'.")
        })?;
        let key = small(&self.key);
        must(
            !key.is_empty(),
            words("Alias candidates require a target key."),
        )?;
        must(is_of_record == (self.kind == RECORD), || {
            format!(
                "Alias type '{of}' does not match target kind '{}'.",
                self.kind
            )
        })?;
        let language = small(&self.language);
        must(
            !language.is_empty(),
            words("Alias candidates require an alias language code."),
        )?;
        let provider = small(&self.provider);
        must(
            !provider.is_empty(),
            words("Alias candidates require a provider key."),
        )?;
        let spoken = written.split(js::is_whitespace);
        let spoken: Vec<&str> = spoken.filter(|word| !word.is_empty()).collect();
        let alias = Self {
            id: filled(self.id),
            key,
            normalized: spoken.join(" ").to_lowercase(),
            text: written,
            language,
            source_language: self
                .source_language
                .filter(|of| !of.is_empty())
                .map(|of| small(&of)),
            provider,
            observation: filled(self.observation),
            profile: small(&self.profile),
            version: trimmed(&self.version),
            fingerprint: trimmed(&self.fingerprint),
            evidence: match self.evidence {
                Value::Null => json!({}),
                evidence => evidence,
            },
            ..self
        };
        Ok(Self {
            hash: alias.hashed(alias.id.as_deref()),
            ..alias
        })
    }

    /// `computeCatalogAliasHash` of it with this target.
    pub(crate) fn hashed(&self, id: Option<&str>) -> String {
        let identity = json!({
            "targetKind": self.kind,
            "targetKey": self.key,
            "targetId": id,
            "normalizedAliasText": self.normalized,
            "aliasLanguageCode": self.language,
            "aliasType": self.of,
            "providerKey": self.provider,
            "sourceCategory": self.category,
        });
        keys::sha256(&js::stringify(&identity))
    }

    fn shown(&self) -> identity::Alias {
        identity::Alias {
            text: self.text.clone(),
            normalized: self.normalized.clone(),
            language: self.language.clone(),
            kind: self.of.clone(),
            confidence: self.confidence.clone(),
        }
    }

    fn proposed(&self, review: &str) -> Written {
        Written {
            kind: PROPOSED.into(),
            payload: json!({
                "aliasHash": self.hash,
                "target": { "kind": self.kind, "targetId": self.id, "targetKey": self.key },
                "aliasText": self.text,
                "normalizedAliasText": self.normalized,
                "aliasLanguageCode": self.language,
                "sourceLanguageCode": self.source_language,
                "aliasType": self.of,
                "confidence": self.confidence,
                "reviewStatus": review,
                "provenance": {
                    "providerKey": self.provider,
                    "observationId": self.observation,
                    "sourceCategory": self.category,
                    "sourceProfileKey": self.profile,
                    "sourceProfileVersion": self.version,
                    "mappingFingerprint": self.fingerprint,
                },
                "evidence": self.evidence,
                "actor": ACTOR,
                "policyVersion": POLICY,
            }),
        }
    }
}

/// `PromotionAliasPlan`
#[derive(Debug, Clone, Default, PartialEq)]
struct Plan {
    /// Every candidate with its target. A record that is not there yet leaves its own without one.
    aliases: Vec<Alias>,
    /// What is proposed, and whether it becomes a fact.
    proposals: Vec<(Alias, bool)>,
    /// What is taken back, by its hash, and why.
    retractions: Vec<(String, &'static str)>,
}

/// `planPromotionAliases`
fn plan(
    candidates: Vec<Alias>,
    item: &str,
    records: &Map<String, Value>,
    published: &HashSet<String>,
) -> Result<Plan, Refusal> {
    let mut aliases = Vec::new();
    for candidate in candidates {
        let id = match candidate.kind == ITEM {
            true => Some(item),
            false => records.get(&small(&candidate.key)).and_then(Value::as_str),
        };
        let id = id.map(str::to_owned);
        aliases.push(Alias { id, ..candidate }.built()?);
    }
    let eligible = aliases.iter();
    let eligible: Vec<&Alias> = eligible
        .filter(|of| of.id.is_some() && is_published(&of.review))
        .collect();
    let losers = outranked(&eligible);
    let mut facts: HashSet<&str> = eligible.iter().map(|of| of.hash.as_str()).collect();
    facts.retain(|hash| !losers.contains(hash));

    let mut plan = Plan::default();
    for alias in aliases.iter().filter(|of| !is_withdrawn(&of.review)) {
        let is_fact = facts.contains(alias.hash.as_str());
        let mut proposal = alias.clone();
        if !is_fact {
            proposal.review = "pending".into();
        }
        plan.proposals.push((proposal, is_fact));
    }
    let mut seen = HashSet::new();
    for alias in aliases.iter().filter(|of| is_withdrawn(&of.review)) {
        if published.contains(&alias.hash) && seen.insert(&alias.hash) {
            let reason = match alias.review.as_str() {
                "rejected" => {
                    "Alias candidate was rejected in review; retracting the promoted alias fact."
                }
                _ => "Alias candidate was revoked in review; retracting the promoted alias fact.",
            };
            plan.retractions.push((alias.hash.clone(), reason));
        }
    }
    plan.aliases = aliases;
    Ok(plan)
}

/// `officialEquivalentConflictLosers`: the hashes of official names that a stronger source has for
/// the same target too.
fn outranked<'a>(eligible: &[&'a Alias]) -> HashSet<&'a str> {
    let mut groups: IndexMap<_, Vec<&Alias>> = IndexMap::new();
    for alias in eligible.iter().filter(|of| of.of == EQUIVALENT) {
        let of = (
            &alias.kind,
            &alias.id,
            &alias.key,
            &alias.normalized,
            &alias.language,
        );
        groups.entry(of).or_default().push(alias);
    }
    let mut losers = HashSet::new();
    for group in groups.values().filter(|group| group.len() > 1) {
        let mut ranks = OFFICIAL.iter();
        // TCGdex calls Indonesian `id`, which never is English.
        let winner = ranks.find_map(|category| {
            let mut own = group.iter();
            own.find(|of| of.category == *category && of.language != "id")
        });
        let winner = winner.map(|of| of.hash.as_str());
        let others = group.iter().map(|of| of.hash.as_str());
        losers.extend(others.filter(|hash| Some(*hash) != winner));
    }
    losers
}

/// `CatalogAliasState`, as far as a promotion asks for it.
#[derive(Debug, Clone, Default, PartialEq)]
struct State {
    hash: Option<String>,
    id: Option<String>,
    source_language: Option<String>,
    confidence: String,
    evidence: Value,
    review: String,
}

impl State {
    fn fold(history: &[Entry]) -> Result<Self, Refusal> {
        let mut now = Self::default();
        for Entry { kind, payload, .. } in history {
            now.follow(kind, payload)?;
        }
        Ok(now)
    }

    /// `evolveCatalogAlias`
    fn follow(&mut self, kind: &str, of: &Value) -> Result<(), Refusal> {
        let said = |of: &Value, member| text(of, member).map(str::to_owned);
        let review = said(of, "reviewStatus").unwrap_or_default();
        match kind {
            PROPOSED => {
                *self = Self {
                    hash: said(of, "aliasHash"),
                    id: said(&of["target"], "targetId"),
                    source_language: said(of, "sourceLanguageCode"),
                    confidence: said(of, "confidence").unwrap_or_default(),
                    evidence: of["evidence"].clone(),
                    review,
                };
            }
            ACCEPTED | REVOKED | "catalog.alias.rejected" => self.review = review,
            _ => return Err(Refusal::plain(format!("Unhandled variant: {kind}"))),
        }
        Ok(())
    }

    /// `ProposeCatalogAlias`
    fn propose(&self, alias: &Alias) -> Option<Written> {
        let is_same = self.hash.as_ref() == Some(&alias.hash)
            && self.confidence == alias.confidence
            && alike(&self.evidence, &alias.evidence)
            && self.source_language == alias.source_language
            && self.id == alias.id;
        let review = match self.hash {
            Some(_) => "pending",
            None => &alias.review,
        };
        (!is_same).then(|| alias.proposed(review))
    }

    /// `AcceptCatalogAlias` of one that was proposed.
    fn accept(&self) -> Option<Written> {
        (!is_published(&self.review)).then(|| reviewed(ACCEPTED, "accepted", ACCEPT))
    }

    /// `RevokeCatalogAlias`
    fn revoke(&self, reason: &str) -> Result<Option<Written>, Refusal> {
        must(self.hash.is_some(), || {
            "Catalog Alias must be proposed first.".into()
        })?;
        if self.review == "revoked" {
            return Ok(None);
        }
        must(is_published(&self.review), || {
            format!(
                "Only accepted or auto-accepted aliases can be revoked; alias is '{}'.",
                self.review
            )
        })?;
        Ok(Some(reviewed(REVOKED, "revoked", reason)))
    }
}

fn reviewed(kind: &'static str, review: &str, reason: &str) -> Written {
    Written {
        kind: kind.into(),
        payload: json!({
            "reviewStatus": review, "actor": ACTOR, "reason": reason, "policyVersion": POLICY,
        }),
    }
}

/// `writePromotionAliases`, for an observation that became this Item with these records.
pub async fn promote<S: Store>(
    store: &mut S,
    observation: &str,
    item: &str,
    records: &Map<String, Value>,
) -> Result<(), <S as Store>::Fault> {
    let candidates = store.aliases(observation).await?;
    let ids: IndexSet<&str> = records.values().filter_map(Value::as_str).collect();
    let mut published = HashSet::new();
    for id in ids {
        published.extend(store.published(RECORD, id).await?);
    }
    published.extend(store.published(ITEM, item).await?);
    let plan = plan(candidates, item, records, &published)?;
    let now = store.now()?;
    for alias in plan.aliases {
        reconcile(store, alias, &now).await?;
    }
    for (alias, is_fact) in plan.proposals {
        let stream = format!("{STREAM}{}", alias.hash);
        let history = store.stream(&stream).await?;
        let mut state = State::fold(&history)?;
        let mut events: Vec<Written> = state.propose(&alias).into_iter().collect();
        for Written { kind, payload } in &events {
            state.follow(kind, payload)?;
        }
        if is_fact && history.len() + events.len() == 1 && alias.review != "auto-accepted" {
            events.extend(state.accept());
        }
        write(store, stream, history.len(), events).await?;
    }
    for (hash, reason) in plan.retractions {
        let stream = format!("{STREAM}{hash}");
        let history = store.stream(&stream).await?;
        let events = State::fold(&history)?.revoke(reason)?;
        write(store, stream, history.len(), events.into_iter().collect()).await?;
    }
    Ok(())
}

/// What `settle` comes to.
pub struct Settled {
    /// The alias to show.
    pub shown: Option<identity::Alias>,
    /// The name if it becomes a fact with these writes. Its candidate is to be kept with them.
    pub proposed: Option<Alias>,
    pub writes: Vec<Write>,
}

/// `settleDisplayAlias`: what an Item is to be called once this name is a fact and no other one from
/// where it is from. The rows can be behind the streams. A name somebody revoked stays revoked.
pub async fn settle<S: Store>(
    store: &mut S,
    item: &str,
    name: Option<Alias>,
) -> Result<Settled, <S as Store>::Fault> {
    let mut called = Vec::new();
    let mut writes = Vec::new();
    for other in store.names(item).await? {
        if name.as_ref().is_some_and(|name| name.hash == other.hash) {
            continue;
        }
        if other.category != SPECIES_NAME || other.review != "auto-accepted" {
            called.push(other.alias);
            continue;
        }
        let stream = format!("{STREAM}{}", other.hash);
        let history = store.stream(&stream).await?;
        let state = State::fold(&history)?;
        if is_published(&state.review) {
            let events = state.revoke(UNSETTLED)?.into_iter().collect();
            writes.push(Write {
                stream,
                expected: history.len(),
                events,
            });
        }
    }
    let mut proposed = None;
    if let Some(name) = name {
        let stream = format!("{STREAM}{}", name.hash);
        let history = store.stream(&stream).await?;
        let state = State::fold(&history)?;
        let is_new = history.is_empty();
        if is_published(if is_new { &name.review } else { &state.review }) {
            called.insert(0, name.shown());
        }
        if is_new {
            writes.push(Write {
                stream,
                expected: 0,
                events: state.propose(&name).into_iter().collect(),
            });
            proposed = Some(name);
        }
    }
    let collation = Collation::new();
    let collation = collation.map_err(|_| Refusal::plain("Names cannot be put in order."))?;
    Ok(Settled {
        shown: identity::select_alias(called, collation),
        proposed,
        writes,
    })
}

/// `upsertSourceObservationAliasCandidates` of one.
pub async fn reconcile<S: Store>(
    store: &mut S,
    mut alias: Alias,
    now: &str,
) -> Result<(), <S as Store>::Fault> {
    if alias.id.is_none() && alias.observation.is_some() {
        alias.id = store.target(&alias).await?;
        alias = alias.built()?;
    }
    let before = alias.hashed(None);
    store.keep(&alias, &before, now).await
}

/// What `upsertSourceObservationAliasCandidates` comes to for names in the order they were found:
/// each with its hash before it had a target. Of those one after another that are the same name
/// without a target, the last is what stays. `targets` has what the name of an observation was
/// found to be of before, by both the observation and that hash.
pub fn kept(
    aliases: Vec<Alias>,
    targets: &HashMap<(String, String), String>,
) -> Result<Vec<(Alias, String)>, Refusal> {
    let mut kept: Vec<(Alias, String)> = Vec::new();
    let mut last: HashMap<String, usize> = HashMap::new();
    for mut alias in aliases {
        let before = alias.hashed(None);
        if let (None, Some(observation)) = (&alias.id, &alias.observation) {
            let target = targets.get(&(observation.clone(), before.clone()));
            if let Some(id) = target.cloned() {
                alias.id = Some(id);
                alias = alias.built()?;
            }
        }
        let earlier = last.get(&before).and_then(|at| kept.get_mut(*at));
        match earlier {
            Some(earlier) if alias.id.is_none() && earlier.0.id.is_none() => earlier.0 = alias,
            _ => {
                last.insert(before.clone(), kept.len());
                kept.push((alias, before));
            }
        }
    }
    Ok(kept)
}

async fn write<S: Store>(
    store: &mut S,
    stream: String,
    expected: usize,
    events: Vec<Written>,
) -> Result<(), <S as Store>::Fault> {
    if events.is_empty() {
        return Ok(());
    }
    let write = Write {
        stream,
        expected,
        events,
    };
    let is_stored = store.write(&[write]).await?;
    is_stored.then_some(()).ok_or_else(Fault::moved)
}

#[cfg(test)]
mod tests;

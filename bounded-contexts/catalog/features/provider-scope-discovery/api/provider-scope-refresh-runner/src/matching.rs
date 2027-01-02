//! Which scope records an observation stands for (`scope-observation-matcher.ts`).
use crate::{
    mapping::{Candidate, Standing},
    observation::{Observation, ProviderScope, Target},
    proposal::{Proposal, Review},
    scope::{Domain, Kind, UNQUALIFIED},
    text,
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// A scope record as Catalog keeps it, with its accepted aliases as type and text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeRecord {
    pub id: String,
    pub reference_id: String,
    pub reference_key: String,
    pub kind: Kind,
    pub name: String,
    pub code: Option<String>,
    pub released: Option<String>,
    pub aliases: Vec<(String, String)>,
}

/// `MatchableScopeRecord`: a scope record, or a proposal for one.
#[derive(Debug, Clone)]
struct Matchable {
    id: String,
    kind: Kind,
    name: String,
    /// Its normalized name, and those of the proposals accepted onto it.
    names: Vec<String>,
    identities: Vec<String>,
    code: Option<String>,
    /// As days since 1970-01-01.
    released: Option<i64>,
    aliases: Vec<(String, String)>,
    /// None for a scope record.
    review: Option<Review>,
}

impl From<&ScopeRecord> for Matchable {
    fn from(record: &ScopeRecord) -> Self {
        Self {
            id: record.id.clone(),
            kind: record.kind,
            name: record.name.clone(),
            names: vec![text::match_key(&record.name)],
            identities: identities([
                Some(record.id.as_str()),
                Some(&record.reference_id),
                Some(&record.reference_key),
                record.code.as_deref(),
            ]),
            code: record.code.clone(),
            released: record.released.as_deref().and_then(text::days),
            aliases: record
                .aliases
                .iter()
                .map(|(kind, alias)| (kind.clone(), text::match_key(alias)))
                .collect(),
            review: None,
        }
    }
}

/// An accepted proposal stands for the scope record it was accepted onto, never for
/// its own id.
impl From<&Proposal> for Matchable {
    fn from(proposal: &Proposal) -> Self {
        let accepted = (proposal.review == Review::Accepted)
            .then_some(proposal.accepted_as.as_ref())
            .flatten()
            .filter(|id| !id.is_empty());
        let id = accepted.unwrap_or(&proposal.scope_record_id);
        Self {
            id: id.clone(),
            kind: proposal.kind,
            name: proposal.name.clone(),
            names: vec![text::match_key(&proposal.name)],
            identities: identities([Some(id.as_str()), proposal.code.as_deref()]),
            code: proposal.code.clone(),
            released: proposal.released.as_deref().and_then(text::days),
            aliases: Vec::new(),
            review: Some(proposal.review),
        }
    }
}

/// `scopeValueIdentityKeys`.
fn identities<const N: usize>(values: [Option<&str>; N]) -> Vec<String> {
    let mut keys = Vec::new();
    for value in values.into_iter().flatten() {
        merge(&mut keys, identifiers(value));
    }
    keys.retain(|key| !key.is_empty());
    keys
}

/// `normalizedIdentifierKeys`.
fn identifiers(value: &str) -> [String; 2] {
    [text::match_key(value), text::identifier_key(value)]
}

fn merge(keys: &mut Vec<String>, more: impl IntoIterator<Item = String>) {
    for key in more {
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
}

/// How an observation came to its records (`ScopeObservationMatchMethod`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Method {
    IdOrCode,
    Name,
    Alias,
    ReleaseDate,
    /// Nothing matched, so a scope record was proposed.
    Proposed,
}

impl Method {
    fn as_str(self) -> &'static str {
        match self {
            Self::IdOrCode => "exact-id-or-code",
            Self::Name => "normalized-name",
            Self::Alias => "accepted-alias",
            Self::ReleaseDate => "release-date-proximity",
            Self::Proposed => "new-canonical-scope",
        }
    }
}

/// A set code as a unit gives it to an option of one scope and language.
type Code<'a> = (&'a str, ProviderScope, &'static str, String);

/// Which options of a whole scan have which set code.
#[derive(Debug, Default)]
pub struct Codes<'a> {
    /// The first option with a code, and whether another one has it too.
    of: HashMap<Code<'a>, (&'a str, bool)>,
}

impl<'a> Codes<'a> {
    pub fn add(&mut self, target: &'a Target, observations: &'a [Observation]) {
        for observation in observations {
            for key in code_keys(observation) {
                let code = Self::code(target, key);
                let (first, is_shared) = self
                    .of
                    .entry(code)
                    .or_insert((observation.external_id.as_str(), false));
                *is_shared |= *first != observation.external_id;
            }
        }
    }

    fn code(target: &'a Target, key: String) -> Code<'a> {
        (&target.unit_key, target.scope, target.language_code, key)
    }

    /// Whether another option has one of the codes of this one.
    fn is_shared(&self, target: &Target, observation: &Observation) -> bool {
        code_keys(observation).into_iter().any(|key| {
            let found = self.of.get(&Codes::code(target, key));
            found.is_some_and(|(first, is_shared)| *is_shared || *first != observation.external_id)
        })
    }
}

fn code_keys(observation: &Observation) -> Vec<String> {
    let mut keys = Vec::new();
    for code in observation.codes() {
        merge(&mut keys, identifiers(code));
    }
    keys
}

/// `setNameWords`: the words that tell one set of a game from another.
fn words(name: &str, domain: Domain) -> Vec<String> {
    let game = match domain {
        Domain::Pokemon => " pokemon ",
        Domain::Magic => " magic the gathering ",
        Domain::Yugioh => " yu gi oh ",
        Domain::OnePiece => " one piece ",
        Domain::Lorcana => " disney lorcana ",
    };
    let name = format!(" {} ", text::match_key(name)).replacen(game, " ", 1);
    let words = name.split_ascii_whitespace().filter(|word| *word != "and");
    let singular = |word: &str| {
        let plural = word.strip_suffix('s').filter(|_| word.len() > 3);
        plural.unwrap_or(word).to_owned()
    };
    words.map(singular).collect()
}

/// The scope records and proposals the observations of one target are matched with.
pub struct Matcher<'a> {
    target: &'a Target,
    records: Vec<Matchable>,
    index: HashMap<String, usize>,
    /// The scope records of the target's language edition, where only a proposal
    /// accepted onto one of them may be matched.
    editions: Option<HashSet<String>>,
}

impl<'a> Matcher<'a> {
    /// `records` and `proposals` are those of the target's domain, and of its language
    /// edition where the domain keeps one scope record for each.
    pub fn new(target: &'a Target, records: &[ScopeRecord], proposals: &[Proposal]) -> Self {
        let apart = target.domain.by_edition() && target.language_code != UNQUALIFIED;
        let mut matcher = Self {
            target,
            records: Vec::new(),
            index: HashMap::new(),
            editions: apart.then(|| records.iter().map(|record| record.id.clone()).collect()),
        };
        for record in records {
            matcher.add(record.into());
        }
        for proposal in proposals {
            if matcher.eligible(proposal) {
                matcher.add(proposal.into());
            }
        }
        matcher
    }

    /// `acceptedProposalTargetIsEligible`: a proposal's editions say nothing about
    /// those of the record it was accepted onto.
    fn eligible(&self, proposal: &Proposal) -> bool {
        self.editions.as_ref().is_none_or(|editions| {
            proposal.review != Review::Accepted
                || proposal
                    .accepted_as
                    .as_ref()
                    .is_some_and(|id| editions.contains(id))
        })
    }

    /// One competitor for each scope record: an accepted proposal adds its keys and
    /// name to the record it was accepted onto.
    fn add(&mut self, record: Matchable) {
        match self.index.get(&record.id) {
            None => {
                self.index.insert(record.id.clone(), self.records.len());
                self.records.push(record);
            }
            Some(&at) => {
                let existing = &mut self.records[at];
                merge(&mut existing.names, record.names);
                merge(&mut existing.identities, record.identities);
            }
        }
    }

    /// The mappings to propose for an observation. None where it matches nothing, so
    /// that a scope record is to be proposed for it. A rejected proposal it matches
    /// gives no mapping. `codes` are those of everything the scan read.
    pub fn candidates(
        &self,
        observation: &Observation,
        codes: &Codes<'_>,
    ) -> Option<Vec<Candidate>> {
        let (records, method, ambiguous) = self.matched(observation)?;
        Some(
            records
                .into_iter()
                .filter(|record| record.review != Some(Review::Rejected))
                .map(|record| {
                    let is_certain = record.review.is_none()
                        && !ambiguous
                        && (method != Method::IdOrCode || self.is_safe(observation, record, codes));
                    let standing = if is_certain {
                        Standing::AutoAccepted
                    } else {
                        Standing::Candidate
                    };
                    candidate(self.target, observation, record, method, standing)
                })
                .collect(),
        )
    }

    /// `isSafeIdentityMatch`: the provider's own id names one set, unless it is only the
    /// name of the set. A set code counts where no other set of the provider has it and
    /// the provider's name has every word of a name of the record.
    fn is_safe(&self, observation: &Observation, record: &Matchable, codes: &Codes<'_>) -> bool {
        let own = identities([Some(observation.external_id.as_str())]);
        if !observation.is_known_by_name() && own.iter().any(|key| record.identities.contains(key))
        {
            return true;
        }
        if codes.is_shared(self.target, observation) {
            return false;
        }
        if self.target.language_code != UNQUALIFIED {
            return true;
        }
        let theirs = words(&observation.label, self.target.domain);
        record.names.iter().any(|name| {
            let ours = words(name, self.target.domain);
            !ours.is_empty() && ours.iter().all(|word| theirs.contains(word))
        })
    }

    /// The mapping to propose onto the proposal stored for an observation, which later
    /// observations are matched with too.
    pub fn proposed(&mut self, observation: &Observation, stored: &Proposal) -> Option<Candidate> {
        if !self.eligible(stored) {
            return None;
        }
        let record = Matchable::from(stored);
        self.add(record.clone());
        (stored.review != Review::Rejected).then(|| {
            candidate(
                self.target,
                observation,
                &record,
                Method::Proposed,
                Standing::Generated,
            )
        })
    }

    /// `matchObservation`, with whether several records matched.
    fn matched(&self, observation: &Observation) -> Option<(Vec<&Matchable>, Method, bool)> {
        let kind = |record: &&Matchable| record.kind == observation.kind;
        let mut keys = identifiers(&observation.external_id).to_vec();
        for code in observation.codes() {
            merge(&mut keys, identifiers(code));
        }
        let keys: HashSet<&str> = keys.iter().map(String::as_str).collect();
        let by_identity: Vec<_> = self
            .records
            .iter()
            .filter(kind)
            .filter(|record| record.identities.iter().any(|key| keys.contains(&**key)))
            .collect();
        if !by_identity.is_empty() {
            return Some(resolved(observation, by_identity, Method::IdOrCode));
        }
        // The match key keeps only Latin letters and digits, so names in another
        // language cannot be compared by it.
        if self.target.language_code != UNQUALIFIED {
            return None;
        }
        let name = text::match_key(&observation.label);
        let by_name: Vec<_> = self
            .records
            .iter()
            .filter(kind)
            .filter(|record| record.names.contains(&name))
            .collect();
        if !by_name.is_empty() {
            return Some(resolved(observation, by_name, Method::Name));
        }
        let alias = match observation.kind {
            Kind::Series => "series-equivalent",
            _ => "set-equivalent",
        };
        let by_alias: Vec<_> = self
            .records
            .iter()
            .filter(kind)
            .filter(|record| {
                let mut aliases = record.aliases.iter();
                aliases.any(|(kind, text)| kind == alias && *text == name)
            })
            .collect();
        (!by_alias.is_empty()).then(|| resolved(observation, by_alias, Method::Alias))
    }
}

/// `resolveAmbiguity`: of several records the one released closest to the observation,
/// or all of them where none is closest.
fn resolved<'a>(
    observation: &Observation,
    mut records: Vec<&'a Matchable>,
    method: Method,
) -> (Vec<&'a Matchable>, Method, bool) {
    if records.len() == 1 {
        return (records, method, false);
    }
    if let Some(released) = observation.released().and_then(text::days) {
        let distance = |record: &&'a Matchable| {
            let days = record.released?;
            Some((days.abs_diff(released), *record))
        };
        let dated: Vec<_> = records.iter().filter_map(distance).collect();
        if let Some(least) = dated.iter().map(|(distance, _)| *distance).min() {
            let mut nearest = dated.iter().filter(|(distance, _)| *distance == least);
            if let (Some((_, record)), None) = (nearest.next(), nearest.next()) {
                return (vec![record], Method::ReleaseDate, true);
            }
        }
    }
    records.sort_by(|left, right| text::compare(&left.id, &right.id));
    (records, method, true)
}

/// `mappingCandidate`.
fn candidate(
    target: &Target,
    observation: &Observation,
    record: &Matchable,
    method: Method,
    standing: Standing,
) -> Candidate {
    let evidence = json!({
        "observationHash": observation.hash,
        "scopeKind": observation.kind.as_str(),
        "externalId": observation.external_id,
        "label": observation.label,
        "parents": observation.parents,
        "languageCode": observation.language_code,
        "matchedBy": method.as_str(),
        "scopeRecordName": record.name,
        "scopeRecordOfficialSetCode": record.code,
        "proposedCanonicalScopeRecord": record.review == Some(Review::Proposed),
    });
    let coordinates = coordinates(target, observation);
    Candidate::new(
        target,
        observation,
        &record.id,
        coordinates,
        standing,
        evidence,
    )
}

/// `providerScopeMappingCoordinates` through `normalizeCoordinates`: where the
/// provider keeps the scope.
fn coordinates(target: &Target, observation: &Observation) -> Value {
    let parent = match observation.parents.as_slice() {
        [parent] => Some(parent.as_str()),
        _ => None,
    };
    let under = |scope| parent.filter(|_| target.parent_scope == Some(scope));
    let own = |scope| (target.scope == scope).then_some(observation.external_id.as_str());
    json!({
        "productLineId": under(ProviderScope::ProductLine),
        "seriesId": own(ProviderScope::Series).or(under(ProviderScope::Series)),
        "setId": own(ProviderScope::Expansion),
        "setName": own(ProviderScope::SetName),
        "language": {
            "languageCode": observation.language_code,
            "providerLanguageCode": null,
            "providerLanguageId": null,
            "providerLocale": null,
            "providerLanguageName": null,
        },
    })
}

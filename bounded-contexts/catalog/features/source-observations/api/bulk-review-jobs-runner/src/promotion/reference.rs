//! The Set, Expansion or other record of reference data that a promoted Item points at, and what is
//! written for one Catalog does not have yet. `source-observation-promotion-reference-hierarchy.ts`
//! and `provider-reference-hierarchy-provisioner.ts`.
use super::{
    Entry, Refusal, author::filled, discovery::Reads, item::Written, list, session::Write, text,
};
use chase_sets_catalog_api::decisions::{Event, Refused, record_created, type_created};
use chase_sets_catalog_set_keys::{self as set_keys, is_set};
use chase_sets_projection_runner::js;
use indexmap::IndexMap;
use serde_json::{Map, Value, json};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};

pub const TYPES: &str = "catalog.reference-type-";
pub const RECORDS: &str = "catalog.reference-record-";
const INVALID: &str = "promotion-reference-history-invalid";
const SEALED: &str = "YGOJSON sealed product promotion is blocked because";

/// What a search for a record asks of the projected records and of the store.
#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Records: Reads {
    /// The record of a type with a key, only among those in use if `open`.
    async fn keyed(
        &mut self,
        of: &str,
        key: &str,
        open: bool,
    ) -> Result<Option<String>, Self::Error>;

    /// The records of a type whose attribute has a value as its text, and their attributes. In
    /// the order of their ids.
    async fn attributed(
        &mut self,
        of: &str,
        attribute: &str,
        value: &str,
        open: bool,
    ) -> Result<Vec<(String, Value)>, Self::Error>;

    async fn append(&mut self, write: Write) -> Result<(), Self::Error>;

    /// Has the lease of whoever creates a Set or an Expansion until the step ends. False if
    /// someone else has it.
    async fn lease_sets(&mut self) -> Result<bool, Self::Error>;

    /// A statement of the rules of the keys of sets.
    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, Self::Error>;

    /// Several of them, of whose answers nothing is used.
    async fn batch(&mut self, sql: &'static str) -> Result<(), Self::Error>;
}

/// What an observation's hierarchy comes to.
#[derive(Debug, Clone, PartialEq)]
pub struct Resolved {
    pub target: String,
    /// The record of each type, by the type's key.
    pub by_type: Map<String, Value>,
}

/// `ReferenceRecordState`, or that of a type, as far as a promotion asks for it.
#[derive(Debug, Clone, Default, PartialEq)]
struct State {
    of: String,
    key: String,
    attributes: Value,
    status: &'static str,
    version: usize,
}

impl State {
    /// Refuses a stream that no command could have written.
    fn fold(stream: &str, id: &str, history: &[Entry]) -> Result<Self, Refusal> {
        let mut now = Self::default();
        for entry in history {
            let change = entry
                .kind
                .strip_prefix("catalog.reference-record.")
                .or_else(|| entry.kind.strip_prefix("catalog.reference-type."))
                .unwrap_or_default();
            let is_new = now.status.is_empty();
            let is_own = ["referenceRecordId", "referenceTypeId"]
                .iter()
                .any(|member| text(&entry.payload, member) == Some(id));
            let is_legal = match change {
                "created" => is_new && is_own,
                "revised" => !is_new && now.status != "archived",
                "aliases-resolved" => !is_new && is_own,
                "published" => now.status == "draft",
                "deprecated" => now.status == "active",
                "archived" => now.status == "deprecated",
                _ => false,
            };
            if !is_legal {
                return Err(invalid(stream));
            }
            match change {
                "created" | "revised" => {
                    let said = |member| text(&entry.payload, member).unwrap_or_default();
                    now.of = said("typeKey").into();
                    now.key = said("key").into();
                    now.attributes = entry.payload["attributes"].clone();
                    if is_new {
                        now.status = "draft";
                    }
                }
                "published" => now.status = "active",
                "deprecated" => now.status = "deprecated",
                "archived" => now.status = "archived",
                _ => {}
            }
            now.version += 1;
        }
        Ok(now)
    }

    fn is_open(&self) -> bool {
        ["draft", "active"].contains(&self.status)
    }
}

fn invalid(stream: &str) -> Refusal {
    Refusal::plain(format!("{INVALID}:{stream}"))
}

/// Which language a record is of. `CatalogProviderReferenceRecordLanguageEdition`
#[derive(Debug, Clone, PartialEq)]
struct Edition {
    attribute: String,
    language: String,
    /// Whether records without a language are of it too: they are older than the attribute.
    unqualified: bool,
}

impl Edition {
    fn of(rule: &Value, payload: &Value) -> Option<Self> {
        let language = said(
            &json!({ "kind": "path", "path": rule["languageCodePath"] }),
            payload,
        )?;
        let plain = text(rule, "unqualifiedLanguageCode").unwrap_or_default();
        Some(Self {
            attribute: text(rule, "attributeKey").unwrap_or_default().into(),
            unqualified: super::profile::same(&language, plain),
            language,
        })
    }
}

/// `holdsLanguageEdition`
fn holds(attributes: &Value, edition: Option<&Edition>) -> bool {
    let Some(edition) = edition else { return true };
    match attributes.get(&edition.attribute) {
        None => edition.unqualified,
        Some(Value::Array(recorded)) if recorded.is_empty() => edition.unqualified,
        Some(recorded) => recorded.as_array().is_some_and(|recorded| {
            let mut recorded = recorded.iter().filter_map(Value::as_str);
            recorded.any(|one| super::profile::same(one, &edition.language))
        }),
    }
}

/// `CatalogProviderReferenceRecordProvision`
#[derive(Debug, Clone, PartialEq)]
struct Wanted {
    id: String,
    of: String,
    key: String,
    name: String,
    description: String,
    attributes: Map<String, Value>,
    relationships: Vec<Value>,
    edition: Option<Edition>,
    /// The game its provider observed it for.
    game: Option<&'static str>,
}

/// How a record that is there was found. What found it has to hold in its stream too.
enum Found {
    ByKey(String),
    ByAttribute(String, String, String),
}

/// The scope an observation was placed in: `readScopeRecord`.
struct Scope {
    id: String,
    of: String,
    attributes: Value,
}

/// Why a step goes no further with a search.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pause {
    /// It wrote something. The next step finds that and goes on from there.
    Wrote,
    /// Someone else creates sets now.
    Busy,
}

/// The record a rule stands for, or the one it would make.
struct Target {
    id: String,
    stream: String,
    state: State,
}

/// A search for the record of one observation.
pub struct Hierarchy<'a, R> {
    pub reads: &'a mut R,
    /// Whether what is missing is written. Otherwise it is only named.
    pub provisions: bool,
    /// Whether a set that the read models do not show yet is left out: `projectedOnly`. Looking for
    /// one holds up every append until the transaction ends.
    is_only_shown: bool,
    /// The version of each stream the answer rests on.
    pub versions: HashMap<String, usize>,
    /// Why there is no answer yet, or none to go on with in this step.
    pub pause: Option<Pause>,
    /// Whether this step may create sets.
    is_held: bool,
}

impl<'a, R: Records> Hierarchy<'a, R> {
    pub fn new(reads: &'a mut R, provisions: bool) -> Self {
        Self {
            reads,
            provisions,
            is_only_shown: false,
            versions: HashMap::new(),
            pause: None,
            is_held: false,
        }
    }

    /// Of a preview that nothing is written from.
    pub fn shown(reads: &'a mut R) -> Self {
        Self {
            is_only_shown: true,
            ..Self::new(reads, false)
        }
    }

    async fn state(&mut self, stream: &str, id: &str) -> Result<State, R::Error> {
        let history = self.reads.stream(stream).await?;
        self.versions.insert(stream.to_owned(), history.len());
        Ok(State::fold(stream, id, &history)?)
    }

    async fn record(&mut self, id: &str) -> Result<(String, State), R::Error> {
        let stream = format!("{RECORDS}{id}");
        let state = self.state(&stream, id).await?;
        Ok((stream, state))
    }

    /// `resolvePromotionReferenceHierarchy`, or its `ReadOnly` twin.
    pub async fn resolve(
        &mut self,
        profile: &Value,
        normalized: &Value,
        scope: &str,
    ) -> Result<Resolved, R::Error> {
        let scope = match scope {
            "" => None,
            id => {
                let (_, state) = self.record(id).await?;
                // One that is not in use any more decides nothing.
                let is_one = state.status == "active" && !state.of.is_empty();
                is_one.then(|| Scope {
                    id: id.into(),
                    of: state.of,
                    attributes: state.attributes,
                })
            }
        };
        if normalized["kind"] == "yugioh-sealed-product" {
            return self.sealed(normalized, scope).await;
        }
        let rules = &profile["referenceHierarchyMapping"];
        let payload = payload(normalized);
        if self.provisions {
            for of in list(rules, "referenceTypes") {
                self.provide_type(of).await?;
            }
        }
        let game = game(normalized);
        let target = text(rules, "targetRecordRuleKey").unwrap_or_default();
        let prefix = text(rules, "providerReferenceIdPrefix").unwrap_or_default();
        let mut found: IndexMap<&str, String> = IndexMap::new();
        for rule in list(rules, "referenceRecords") {
            let key = text(rule, "ruleKey").unwrap_or_default();
            let is_target = key == target;
            let own = scope
                .as_ref()
                .filter(|scope| is_target && scope.is_of(rule, &payload));
            if let Some(scope) = own {
                found.insert(key, scope.id.clone());
                continue;
            }
            let paths = list(rule, "requiredPaths").iter().filter_map(Value::as_str);
            let is_there = |path| at(&payload, path).is_some_and(|value| !is_missing(value));
            if !{ paths }.all(is_there) {
                continue;
            }
            if let Some(wanted) = Wanted::of(prefix, rule, &payload, &found) {
                let wanted = Wanted { game, ..wanted };
                let id = self.provide(wanted).await?;
                found.insert(key, id);
            }
        }
        let Some(id) = found.get(target) else {
            let name = text(profile, "displayName").unwrap_or_default();
            let words =
                format!("{name} reference hierarchy did not resolve target record '{target}'.");
            return Err(Refusal {
                code: Some(UNRESOLVED.into()),
                ..Refusal::plain(words)
            }
            .into());
        };
        let mut by_type = Map::new();
        for rule in list(rules, "referenceRecords") {
            let id = text(rule, "ruleKey").and_then(|key| found.get(key));
            if let Some(id) = id {
                let of = super::profile::small(text(rule, "typeKey").unwrap_or_default());
                by_type.insert(of, id.clone().into());
            }
        }
        Ok(Resolved {
            target: id.clone(),
            by_type,
        })
    }

    /// `readPromotionMaterial`: the record a promotion would choose now, after which
    /// `versions` has every stream that choice rests on.
    pub async fn material(
        &mut self,
        profile: &Value,
        normalized: &Value,
        scope: &str,
    ) -> Result<String, R::Error> {
        let resolved = self.resolve(profile, normalized, scope).await?;
        for id in resolved.by_type.values().filter_map(Value::as_str) {
            // A sealed product's Set is found without its stream.
            let stream = format!("{RECORDS}{id}");
            if !self.versions.contains_key(&stream) {
                let history = self.reads.stream(&stream).await?;
                self.versions.insert(stream, history.len());
            }
        }
        Ok(resolved.target)
    }

    /// `resolveYugiohSealedProductSetReference`
    async fn sealed(
        &mut self,
        normalized: &Value,
        scope: Option<Scope>,
    ) -> Result<Resolved, R::Error> {
        let told = |words: String| Refusal::plain(format!("{SEALED} {words}"));
        let sets = list(normalized, "boxOfSetEvidence").iter();
        let sets: HashSet<&str> = sets.filter_map(|set| filled(set.as_str()?)).collect();
        if sets.len() > 1 {
            let count = sets.len();
            let words = format!("boxOf evidence resolves ambiguously to {count} Yu-Gi-Oh! sets.");
            return Err(told(words).into());
        }
        let resolved = |id: String| Resolved {
            by_type: Map::from_iter([("set".to_owned(), id.clone().into())]),
            target: id,
        };
        if let Some(scope) = scope.filter(|scope| scope.of == "set") {
            return Ok(resolved(scope.id));
        }
        let Some(set) = sets.into_iter().next() else {
            let words = "no Yu-Gi-Oh! Set Reference Record id was observed in boxOf evidence.";
            return Err(told(words.into()).into());
        };
        let matches = self.reads.attributed("set", "ygojson-set-id", set, false);
        let matches = matches.await?;
        let named = format!("Yu-Gi-Oh! Set Reference Record '{set}'");
        match &matches[..] {
            [(id, _)] => Ok(resolved(id.clone())),
            [] => Err(told(format!("{named} is missing.")).into()),
            many => {
                let words = format!("{named} is ambiguous ({} matches).", many.len());
                Err(told(words).into())
            }
        }
    }

    /// `ensureReferenceType`
    async fn provide_type(&mut self, rule: &Value) -> Result<(), R::Error> {
        let said = |member| text(rule, member).unwrap_or_default();
        let id = said("referenceTypeId");
        let stream = format!("{TYPES}{id}");
        let state = self.state(&stream, id).await?;
        if state.version > 0 && (state.key != said("typeKey") || !state.is_open()) {
            return Err(invalid(&stream).into());
        }
        let create = || {
            let about = json!({
                "key": said("typeKey"),
                "name": localized(said("name")),
                "description": localized(said("descriptionText")),
                "attributeKeys": rule["attributeKeys"],
            });
            type_created(id, &about)
        };
        self.publish(stream, &state, create, "catalog.reference-type.published")
            .await
    }

    /// `ensureReferenceRecord`, or only the id of what it would find or make.
    async fn provide(&mut self, wanted: Wanted) -> Result<String, R::Error> {
        let mut target = self.target(&wanted).await?;
        let is_open = is_set(&wanted.of) && target.state.status != "active";
        if is_open && self.provisions && !self.is_held {
            // Whoever creates sets now may wait for a stream this step has locked.
            if self.pause.is_some() {
                return Err(Refusal::from(UNFINISHED).into());
            }
            if !self.reads.lease_sets().await? {
                self.pause = Some(Pause::Busy);
                return Err(Refusal::from(UNFINISHED).into());
            }
            self.is_held = true;
            // A draft may be one that another promotion was creating, and it may be in use now.
            target = self.target(&wanted).await?;
        }
        let mut key = wanted.key.clone();
        if is_open && target.state.version == 0 {
            // Whoever holds the key is looked for once every append in progress is over, and one of
            // them may wait for a stream this step has locked.
            if self.pause.is_some() {
                return Err(Refusal::from(UNFINISHED).into());
            }
            (target, key) = self.unheld(&wanted, target).await?;
        }
        let Target { id, stream, state } = target;
        if self.provisions {
            let create = || record_created(&wanted.id, &wanted.about(&key));
            self.publish(stream, &state, create, "catalog.reference-record.published")
                .await?;
        }
        Ok(id)
    }

    /// What the read models show of a wanted record, as its stream has it.
    async fn target(&mut self, wanted: &Wanted) -> Result<Target, R::Error> {
        let found = match self.find(wanted, true).await? {
            Some(found) => Some(found),
            None => self.find(wanted, false).await?,
        };
        self.proven(wanted, found).await
    }

    /// The rest of `resolveReferenceRecordTarget` for a set that is not there: a key that no other
    /// set holds, or the set of the same game that holds it.
    async fn unheld(
        &mut self,
        wanted: &Wanted,
        target: Target,
    ) -> Result<(Target, String), R::Error> {
        for key in wanted.keys() {
            let holders = match self.is_only_shown {
                true => set_keys::shown_holders(self, &key, &wanted.id).await?,
                false => set_keys::holders(self, &key, &wanted.id).await?,
            };
            if holders.is_empty() {
                return Ok((target, key.into()));
            }
            let same = holders
                .into_iter()
                .find(|of| of.of == wanted.of && of.key == key && wanted.is_of(of.domain));
            if let Some(same) = same {
                let target = self.proven(wanted, Some(Found::ByKey(same.id))).await?;
                return Ok((target, key.into()));
            }
        }
        let Wanted { of, key, .. } = wanted;
        let words = format!("promotion-reference-set-key-unavailable:{of}:{key}");
        Err(Refusal::plain(words).into())
    }

    /// `readProvisionableReferenceRecord`: refuses a record whose stream is not what it was
    /// found for.
    async fn proven(&mut self, wanted: &Wanted, found: Option<Found>) -> Result<Target, R::Error> {
        let (id, attribute) = match &found {
            None => (&wanted.id, None),
            Some(Found::ByKey(id)) => (id, None),
            Some(Found::ByAttribute(id, key, value)) => (id, Some((key, value))),
        };
        let (stream, state) = self.record(id).await?;
        let has_key = wanted.keys().any(|key| key == state.key);
        let is_selected = match attribute {
            None => has_key,
            Some((key, value)) => {
                let held = state.attributes.get(key).and_then(plain);
                held.is_some_and(|held| held == *value)
            }
        };
        let is_wanted = state.of == wanted.of
            && state.is_open()
            && (*id != wanted.id || has_key)
            && is_selected;
        let is_there = state.version > 0;
        if if is_there {
            !is_wanted
        } else {
            found.is_some()
        } {
            return Err(invalid(&stream).into());
        }
        if is_there && !holds(&state.attributes, wanted.edition.as_ref()) {
            let words = format!("promotion-reference-language-edition-conflict:{stream}");
            return Err(Refusal::plain(words).into());
        }
        let id = id.clone();
        Ok(Target { id, stream, state })
    }

    /// Writes what brings a type or a record into use, if anything is left to do.
    async fn publish(
        &mut self,
        stream: String,
        state: &State,
        create: impl FnOnce() -> Result<Event, Refused>,
        published: &'static str,
    ) -> Result<(), R::Error> {
        if state.status == "active" {
            return Ok(());
        }
        let mut events = Vec::new();
        if state.version == 0 {
            events.push(create().map_err(|Refused(words)| Refusal::plain(words))?);
        }
        events.push((published, json!({})));
        let events = events.into_iter().map(|(kind, payload)| Written {
            kind: kind.into(),
            payload,
        });
        let write = Write {
            stream,
            expected: state.version,
            events: events.collect(),
        };
        self.reads.append(write).await?;
        self.pause = Some(Pause::Wrote);
        Ok(())
    }

    /// `findReferenceRecordCandidate`. The key a set got because another game held its own comes last,
    /// so that another provider's cards find that set here.
    async fn find(&mut self, wanted: &Wanted, open: bool) -> Result<Option<Found>, R::Error> {
        let mut keys = wanted.keys();
        for key in keys.by_ref().take(1) {
            if let Some(id) = self.keyed(wanted, &key, open).await? {
                return Ok(Some(Found::ByKey(id)));
            }
        }
        if let Some(found) = self.attributed(wanted, open).await? {
            return Ok(Some(found));
        }
        for key in keys {
            if let Some(id) = self.keyed(wanted, &key, open).await? {
                return Ok(Some(Found::ByKey(id)));
            }
        }
        Ok(None)
    }

    /// `findReferenceRecordByKey`: another game's set is not the one that is looked for.
    async fn keyed(
        &mut self,
        wanted: &Wanted,
        key: &str,
        open: bool,
    ) -> Result<Option<String>, R::Error> {
        let Some(id) = self.reads.keyed(&wanted.of, key, open).await? else {
            return Ok(None);
        };
        let is_own = !is_set(&wanted.of) || {
            let game = set_keys::domain(self, &id).await?;
            wanted.is_of(game)
        };
        Ok(is_own.then_some(id))
    }

    /// `findReferenceRecordByProviderAttribute`
    async fn attributed(&mut self, wanted: &Wanted, open: bool) -> Result<Option<Found>, R::Error> {
        let mut attributes = wanted.attributes.iter();
        let own = attributes.find_map(|(key, value)| {
            let value = value.as_str().filter(|value| filled(value).is_some())?;
            is_providers(key).then_some((key, value))
        });
        let Some((key, value)) = own else {
            return Ok(None);
        };
        let held = self.reads.attributed(&wanted.of, key, value, open).await?;
        // Every language of a set has the same id at its provider.
        let edition = wanted.edition.as_ref();
        let held = held.into_iter().filter(|(_, held)| holds(held, edition));
        let mut ids: Vec<String> = held.map(|(id, _)| id).collect();
        if ids.len() > 1 {
            let (of, ids) = (&wanted.of, ids.join(","));
            let words = format!(
                "promotion-reference-provider-attribute-ambiguous:{of}:{key}={value}:{ids}"
            );
            return Err(Refusal::plain(words).into());
        }
        let id = ids.pop();
        Ok(id.map(|id| Found::ByAttribute(id, key.clone(), value.into())))
    }
}

/// What the rules of the keys of sets read, with every stream among those the answer rests on.
impl<R: Records> set_keys::Reads for Hierarchy<'_, R> {
    type Error = R::Error;

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, R::Error> {
        self.reads.rows(sql, binds).await
    }

    async fn batch(&mut self, sql: &'static str) -> Result<(), R::Error> {
        self.reads.batch(sql).await
    }

    async fn history(&mut self, record: &str) -> Result<Vec<(String, Value)>, R::Error> {
        let stream = format!("{RECORDS}{record}");
        let history = self.reads.stream(&stream).await?;
        self.versions.insert(stream, history.len());
        let history = history.into_iter();
        Ok(history.map(|entry| (entry.kind, entry.payload)).collect())
    }
}

/// Of a search that `Hierarchy::pause` ended. Nobody reads it.
const UNFINISHED: &str = "promotion-reference-unfinished";

/// `CatalogPromotionReferenceTargetUnresolvedError`
pub const UNRESOLVED: &str = "promotion-reference-target-unresolved";

/// `isUnresolvableReference`: whether it says that an observation leads to no record.
pub fn is_unresolvable(refusal: &Refusal) -> bool {
    match &refusal.code {
        Some(code) => code == UNRESOLVED,
        None => {
            refusal.words.starts_with("promotion-reference-") || refusal.words.starts_with(SEALED)
        }
    }
}

/// The game of a card, by its kind.
fn game(card: &Value) -> Option<&'static str> {
    let kind = text(card, "kind")?;
    let games = set_keys::domains();
    games.into_iter().find(|game| {
        let rest = kind.strip_prefix(game);
        rest.is_some_and(|rest| rest.starts_with('-'))
    })
}

/// `isProviderReferenceAttributeKey`
fn is_providers(key: &str) -> bool {
    const PREFIXES: [&str; 7] = [
        "tcgdex-",
        "tcgplayer-",
        "scryfall-",
        "mtgjson-",
        "scrydex-one-piece-",
        "lorcanajson-",
        "lorcast-",
    ];
    PREFIXES.iter().any(|prefix| key.starts_with(prefix))
}

impl Scope {
    /// `representsScopeRecord`: a scope can be another kind of record, or of another language.
    fn is_of(&self, rule: &Value, payload: &Value) -> bool {
        if text(rule, "typeKey") != Some(&self.of) {
            return false;
        }
        match rule.get("languageEdition").filter(|rule| !rule.is_null()) {
            None => true,
            Some(rule) => Edition::of(rule, payload)
                .is_some_and(|edition| holds(&self.attributes, Some(&edition))),
        }
    }
}

impl Wanted {
    /// `referenceRecordProvision`
    fn of(
        prefix: &str,
        rule: &Value,
        payload: &Value,
        found: &IndexMap<&str, String>,
    ) -> Option<Self> {
        let edition = match rule.get("languageEdition").filter(|rule| !rule.is_null()) {
            None => None,
            Some(rule) => Some(Edition::of(rule, payload)?),
        };
        // The plain language keeps the id and the key its provider gives.
        let qualified = |text: &str| match edition.as_ref().filter(|of| !of.unqualified) {
            Some(Edition { language, .. }) => format!("{language}-{text}"),
            None => text.to_owned(),
        };
        let of = &rule["recordId"];
        let id = if of["kind"] == "static" {
            text(of, "referenceRecordId")?.to_owned()
        } else {
            let paths = list(of, "providerValuePaths").iter();
            let mut values = paths.filter_map(|path| at(payload, path.as_str()?));
            let own = values.find_map(|value| filled(&plain(value)?).map(str::to_owned))?;
            let own = reference_key(&qualified(&own)).replace('-', "_");
            format!("{prefix}_{}_{own}", text(of, "typeKey").unwrap_or_default())
        };
        let key = said(&rule["key"], payload)?;
        let name = said(&rule["name"], payload)?;
        let description = said(&rule["description"], payload)?;
        let mut attributes = Map::new();
        for of in list(rule, "attributes") {
            let value = value(&of["value"], payload).filter(|value| !is_missing(value));
            if let Some((key, value)) = text(of, "attributeKey").zip(value) {
                attributes.insert(key.into(), value);
            }
        }
        if let Some(edition) = &edition {
            attributes.insert(edition.attribute.clone(), json!([edition.language]));
        }
        let relationships = list(rule, "relationships").iter().filter_map(|of| {
            let known = |member| text(of, member).and_then(|key| found.get(key));
            let id = known("ruleKey").or_else(|| known("fallbackRuleKey"))?;
            Some(json!({ "relationshipType": of["relationshipType"], "referenceId": id }))
        });
        Some(Self {
            id: Some(id).filter(|id| !id.is_empty())?,
            of: text(rule, "typeKey").unwrap_or_default().into(),
            key: reference_key(&qualified(&key)),
            name,
            description,
            attributes,
            relationships: relationships.collect(),
            edition,
            game: None,
        })
    }

    /// `provisionKeys`: the provider's own key, then the one a set gets when a set of another
    /// game already holds that.
    fn keys(&self) -> impl Iterator<Item = Cow<'_, str>> {
        let game = self.game.filter(|_| is_set(&self.of));
        let further = game.map(|game| format!("{game}-{}", self.key).into());
        std::iter::once(self.key.as_str().into()).chain(further)
    }

    /// `isSameGame`: a record of no known game is taken by its key, as before games were compared.
    fn is_of(&self, game: Option<&str>) -> bool {
        self.game.zip(game).is_none_or(|(own, other)| own == other)
    }

    fn about(&self, key: &str) -> Value {
        json!({
            "typeKey": self.of,
            "key": key,
            "name": localized(&self.name),
            "description": localized(&self.description),
            "attributes": self.attributes,
            "relationships": self.relationships,
        })
    }
}

pub(super) fn localized(text: &str) -> Value {
    json!({ "defaultLocale": "en", "values": { "en": text } })
}

/// `promotionReferenceHierarchyPayload`: a card as the rules of its provider's profile read it.
fn payload(card: &Value) -> Value {
    let mut payload = card.clone();
    let of = |member: &str| card.get(member).cloned().unwrap_or_default();
    let is = |member: &str| text(card, member).is_some_and(|text| !text.is_empty());
    let set = || {
        json!({
            "id": of("setId"), "code": of("setCode"), "name": of("setName"),
            "release_date": of("releaseDate"),
        })
    };
    let named = || json!({ "code": of("setCode"), "name": of("setName") });
    match text(card, "kind").unwrap_or_default() {
        "magic-set-reference" => {
            payload["set"] = named();
            payload["set_name"] = of("setName");
        }
        "one-piece-set-reference" => {
            payload["expansion"] = set();
            payload["set"] = named();
            payload["set_name"] = of("setName");
        }
        "lorcana-set-reference" => {
            payload["set"] = set();
            payload["expansion"] = set();
            payload["set_name"] = of("setName");
        }
        "yugioh-set-reference" => {
            let (code, name) = (of("setCode"), of("setName"));
            let id = Some(of("ygojsonId")).filter(|id| !id.is_null());
            payload["set"] = json!({
                "id": id.unwrap_or_else(|| code.clone()), "code": code, "set_code": code,
                "set_name": name, "name": { "en": name },
            });
            payload["selectedPrint"] = json!({ "set_code": code, "set_name": name });
            payload["set_name"] = name;
        }
        "magic-card-print" | "magic-sealed-product" => {
            payload["set"] = of("setCode");
            payload["set_name"] = of("setName");
        }
        "lorcana-card-print" => {
            payload["set"] = set();
            payload["card"] = json!({ "expansion": set() });
            payload["set_name"] = of("setName");
        }
        "lorcana-sealed-product" => {
            let set = is("setName").then(set).unwrap_or_default();
            payload["sealedProduct"] = json!({ "set": set, "expansion": set });
            payload["set_name"] = of("setName");
        }
        "one-piece-card-print" => payload["card"] = json!({ "expansion": set() }),
        "one-piece-sealed-product" => {
            let set = is("setId").then(set).unwrap_or_default();
            payload["sealedProduct"] = json!({ "expansion": set });
        }
        "yugioh-card-print" => payload["selectedPrint"] = json!({ "set_name": of("setName") }),
        _ => {}
    }
    payload
}

/// `valueAtPath`
pub(super) fn at<'a>(payload: &'a Value, path: &str) -> Option<&'a Value> {
    let segments = path.split('.').filter(|segment| !segment.is_empty());
    let mut now = Some(payload);
    for segment in segments {
        now = now?.as_object()?.get(segment);
    }
    now
}

/// `isMissingAttributeValue`
fn is_missing(value: &Value) -> bool {
    value.is_null() || value.as_str().is_some_and(|text| filled(text).is_none())
}

/// `String` of a text, a number or a truth.
pub(super) fn plain(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(_) | Value::Bool(_) => Some(js::stringify(value)),
        _ => None,
    }
}

/// `valueForRule`
fn value(rule: &Value, payload: &Value) -> Option<Value> {
    match text(rule, "kind")? {
        "static" => rule.get("value").cloned(),
        "path" => at(payload, text(rule, "path")?).cloned(),
        _ => {
            let mut written = text(rule, "template")?.to_owned();
            for (key, rule) in rule["values"].as_object()? {
                let value = said(rule, payload).unwrap_or_default();
                written = replaced(&written, &format!("{{{key}}}"), &value);
            }
            Some(written.into())
        }
    }
}

/// `valueAsString`
fn said(rule: &Value, payload: &Value) -> Option<String> {
    filled(&plain(&value(rule, payload)?)?).map(str::to_owned)
}

/// `String.prototype.replaceAll` with a text, in which a dollar sign can stand for a part of
/// the text it is put in.
pub(super) fn replaced(text: &str, from: &str, to: &str) -> String {
    if !to.contains('$') {
        return text.replace(from, to);
    }
    let mut written = String::new();
    let mut done = 0;
    for (at, _) in text.match_indices(from) {
        written.push_str(&text[done..at]);
        done = at + from.len();
        let mut rest = to;
        while let Some(dollar) = rest.find('$') {
            written.push_str(&rest[..dollar]);
            rest = &rest[dollar + 1..];
            let part = match rest.as_bytes().first() {
                Some(b'$') => "$",
                Some(b'&') => from,
                Some(b'`') => &text[..at],
                Some(b'\'') => &text[done..],
                _ => {
                    written.push('$');
                    continue;
                }
            };
            written.push_str(part);
            rest = &rest[1..];
        }
        written.push_str(rest);
    }
    written + &text[done..]
}

/// `normalizeReferenceKey`
pub fn reference_key(text: &str) -> String {
    let small = js::trim(text).to_lowercase();
    let parts = small.split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()));
    let parts: Vec<&str> = parts.filter(|part| !part.is_empty()).collect();
    parts.join("-")
}

#[cfg(test)]
mod tests;

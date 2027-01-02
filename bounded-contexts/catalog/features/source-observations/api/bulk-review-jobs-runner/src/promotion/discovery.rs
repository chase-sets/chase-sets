//! Everything that already identifies the Item a promotion is about: the streams of its keys, of
//! the records that carry them and of the Items that hold them. `discoverPromotionTargets`.
use super::{
    Entry, Refusal,
    binding::{self, Binding},
    facts,
    item::{self, Item},
    keys::{self, Key, Pair},
    source::{self, Source},
};
use indexmap::{IndexMap, IndexSet};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

/// How many keys or streams one search follows.
pub const MOST: usize = 10_000;
pub const SPENT: &str = "promotion-target-discovery-budget-exceeded";

/// What a search asks of the store.
#[expect(async_fn_in_trait, reason = "one task runs a promotion")]
pub trait Reads {
    type Error: From<Refusal>;

    /// A whole stream, without what a provider sent.
    async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, Self::Error>;

    /// The streams of the Items and the records that name a key, in the order of the index.
    async fn locate(&mut self, key: &Key) -> Result<Vec<String>, Self::Error>;
}

/// `SharedPromotionReference`: an id that one provider gives to different cards. It identifies
/// none of them.
#[derive(Debug, Clone)]
pub struct Shared {
    /// The Item that had it before a second card did.
    pub binding: Option<Binding>,
    /// The Items that have it now.
    pub holders: IndexSet<String>,
    /// Whether the latest records still do so.
    pub current: bool,
}

/// `PromotionTargetDiscovery`. Each map has the identity of a key, a stream or an id.
#[derive(Debug, Clone, Default)]
pub struct Evidence {
    pub keys: IndexMap<String, Key>,
    pub shared: IndexMap<String, Shared>,
    pub histories: IndexMap<String, Arc<Vec<Entry>>>,
    pub sources: IndexMap<String, Arc<Source>>,
    pub items: IndexMap<String, Item>,
    pub bindings: IndexMap<String, Option<Binding>>,
}

impl Evidence {
    pub fn history(&self, stream: &str) -> &[Entry] {
        self.histories.get(stream).map_or(&[], |history| history)
    }

    pub fn item_history(&self, item: &str) -> &[Entry] {
        self.history(&format!("{}{item}", item::STREAM))
    }

    /// The Item with this id, if there is one.
    pub fn item(&self, id: &str) -> Option<&Item> {
        self.items.get(id).filter(|item| item.id().is_some())
    }

    /// What the key with this identity is bound to, if it is.
    pub fn bound(&self, identity: &str) -> Option<&Binding> {
        self.bindings.get(identity)?.as_ref()
    }

    /// Whether an Item has a key that identifies the target.
    pub fn owns(&self, item: &Item) -> Result<bool, Refusal> {
        for key in item.keys() {
            if self.keys.contains_key(&key.identity()?) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `locatedPromotionSourceTargets`: the Items a record became, or may have.
    pub fn located(&self, source: &Source) -> Result<IndexSet<String>, Refusal> {
        let mut targets = IndexSet::new();
        for revision in &source.revisions {
            targets.insert(keys::source_target(&revision.id));
            targets.extend(revision.item.clone().filter(|item| !item.is_empty()));
            let link = keys::link_key(&revision.language, &revision.external)?;
            let is_link = |key: Key| match key {
                Key::Product(Pair { provider, external }) => {
                    keys::same(&provider, &revision.provider) && keys::same(&external, &link)
                }
                _ => false,
            };
            let holders = self
                .items
                .iter()
                .filter(|(_, item)| item.keys().any(is_link));
            targets.extend(holders.map(|(id, _)| id.clone()));
        }
        Ok(targets)
    }

    /// `createdByEarlierRevision`: whether a plan that was bound before this record changed made the
    /// Item, all of it. That promotion stopped before it said so, and what the record says now can
    /// never complete its plan.
    pub fn is_of_earlier_revision(&self, observation: &str, item: &str) -> Result<bool, Refusal> {
        let Some(source) = self.sources.get(observation) else {
            return Ok(false);
        };
        let record = self.history(&format!("{}{observation}", source::STREAM));
        let has_changed_since = |bound: &Entry| {
            let is_later = |version: &usize| record[version - 1].at > bound.at;
            let later = source.versions.iter().position(is_later);
            // The revision before those was the record's when the plan was bound.
            later.filter(|later| *later > 0).is_some_and(|later| {
                let planned = &source.revisions[later - 1];
                let mut since = source.revisions[later..].iter();
                since.any(|revision| !planned.is_same(revision))
            })
        };
        let held = self.item_history(item);
        for key in self.keys.values() {
            // A later try binds an older plan again, so each of these may be the one that made it.
            for entry in self.history(&key.stream()?) {
                if !has_changed_since(entry) {
                    continue;
                }
                let bound = binding::bound_by(entry)?.filter(|bound| bound.target == item);
                let plan = bound.and_then(|bound| bound.execution);
                if plan.is_some_and(|plan| {
                    plan.baseline == 0 && plan.expected().next().is_some() && plan.is_complete(held)
                }) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    fn released(&self, key: &Key, targets: &IndexSet<String>) -> Result<bool, Refusal> {
        let targets = targets.iter().map(String::as_str).collect();
        binding::is_released(key, &targets, self.history(&key.stream()?))
    }
}

/// `promotionReferenceSharing`: whether one provider gives an id to different cards now, or did.
/// None when it never has.
fn sharing(identity: &str, sources: &[Arc<Source>]) -> Result<Option<bool>, Refusal> {
    #[derive(Default)]
    struct Carriers<'a> {
        once: Vec<&'a serde_json::Value>,
        now: Vec<&'a serde_json::Value>,
    }
    let mut providers: IndexMap<String, Carriers<'_>> = IndexMap::new();
    for source in sources {
        let mut last = None;
        for (at, revision) in source.revisions.iter().enumerate() {
            for key in keys::source_keys(revision)? {
                if key.identity()? == identity {
                    last = Some(at);
                }
            }
        }
        let Some(at) = last else { continue };
        let revision = &source.revisions[at];
        let carriers = providers
            .entry(keys::canonical(&revision.provider))
            .or_default();
        carriers.once.push(revision.facts());
        if at + 1 == source.revisions.len() {
            carriers.now.push(revision.facts());
        }
    }
    let once = providers
        .values()
        .any(|of| facts::different_cards(of.once.iter().copied()));
    let now = providers
        .values()
        .any(|of| facts::different_cards(of.now.iter().copied()));
    Ok(once.then_some(now))
}

/// `findSharedPromotionReferences`: which of these ids of items are given to different cards.
pub async fn shared<R: Reads>(
    reads: &mut R,
    references: impl IntoIterator<Item = Pair>,
) -> Result<HashSet<String>, R::Error> {
    let mut shared = HashSet::new();
    let mut folded: HashMap<String, Arc<Source>> = HashMap::new();
    for reference in references {
        let key = Key::Item(reference).canonical()?;
        let mut carriers = Vec::new();
        for stream in reads.locate(&key).await? {
            let Some(id) = stream.strip_prefix(source::STREAM) else {
                continue;
            };
            let source = match folded.get(&stream) {
                Some(source) => Arc::clone(source),
                None => Arc::new(source::fold(id, &reads.stream(&stream).await?)?),
            };
            folded.insert(stream, Arc::clone(&source));
            carriers.push(source);
        }
        let identity = key.identity()?;
        if sharing(&identity, &carriers)?.is_some() {
            shared.insert(identity);
        }
    }
    Ok(shared)
}

/// A record that is known only by keys that were taken from everything it became.
struct Excluded {
    id: String,
    source: Arc<Source>,
    targets: IndexSet<String>,
}

#[derive(Default)]
struct Search {
    found: Evidence,
    /// Streams to look at. They are looked at in the order they came, also those that come while
    /// others are looked at.
    pending: IndexSet<String>,
    settled: HashSet<String>,
    /// Older streams of keys as their providers wrote them, and the keys.
    retained_keys: HashMap<String, String>,
    retained: Vec<Binding>,
    candidates: HashSet<String>,
    expanded: HashSet<String>,
    located_by: HashMap<String, IndexSet<String>>,
    excluded: IndexMap<String, Excluded>,
    folded: HashMap<String, Arc<Source>>,
}

/// `discoverPromotionTargets`
pub async fn discover<R: Reads>(
    reads: &mut R,
    given: impl IntoIterator<Item = Key>,
    targets: &[String],
) -> Result<Evidence, R::Error> {
    let mut search = Search::default();
    for target in targets {
        search.candidates.insert(target.clone());
        search.pend_item(target);
    }
    for key in given {
        search.add(&key)?;
    }
    loop {
        search.bind(reads).await?;
        search.follow(reads).await?;
        search.expand()?;
        let admitted = search.admit_again()?;
        let found = &search.found;
        let is_done = !admitted
            && found
                .keys
                .keys()
                .all(|key| found.bindings.contains_key(key))
            && search
                .pending
                .iter()
                .all(|stream| search.settled.contains(stream));
        if is_done {
            break;
        }
    }
    Ok(search.settle()?)
}

impl Search {
    fn pend_item(&mut self, id: &str) {
        self.pending.insert(format!("{}{id}", item::STREAM));
    }

    fn nominate(&mut self, id: &str) {
        self.candidates.insert(id.to_owned());
        self.pend_item(id);
    }

    fn add(&mut self, key: &Key) -> Result<(), Refusal> {
        let retained = key.retained_stream()?;
        let identity = key.identity()?;
        if retained != key.stream()? {
            self.pending.insert(retained.clone());
            self.retained_keys.insert(retained, identity.clone());
        }
        if self.found.shared.contains_key(&identity) {
            return Ok(());
        }
        self.found.keys.insert(identity, key.canonical()?);
        within(self.found.keys.len())
    }

    async fn history<R: Reads>(
        &mut self,
        reads: &mut R,
        stream: &str,
    ) -> Result<Arc<Vec<Entry>>, R::Error> {
        if let Some(known) = self.found.histories.get(stream) {
            return Ok(Arc::clone(known));
        }
        within(self.found.histories.len())?;
        let history = Arc::new(reads.stream(stream).await?);
        let histories = &mut self.found.histories;
        histories.insert(stream.to_owned(), Arc::clone(&history));
        Ok(history)
    }

    async fn source<R: Reads>(
        &mut self,
        reads: &mut R,
        stream: &str,
        id: &str,
    ) -> Result<Arc<Source>, R::Error> {
        if let Some(known) = self.folded.get(stream) {
            return Ok(Arc::clone(known));
        }
        let history = self.history(reads, stream).await?;
        if history.is_empty() {
            let words = format!("promotion-target-missing-source:{stream}");
            return Err(Refusal::plain(words).into());
        }
        let source = Arc::new(source::fold(id, &history)?);
        self.folded.insert(stream.to_owned(), Arc::clone(&source));
        Ok(source)
    }

    /// Reads whose each key is before it looks for what names the key, so that what is written
    /// between the two shows.
    async fn bind<R: Reads>(&mut self, reads: &mut R) -> Result<(), R::Error> {
        let mut at = 0;
        while let Some((identity, key)) = self.found.keys.get_index(at) {
            if self.found.bindings.contains_key(identity) {
                at += 1;
                continue;
            }
            let (identity, key) = (identity.clone(), key.clone());
            let stream = key.stream()?;
            let history = reads.stream(&stream).await?;
            let bound = binding::fold(&stream, &history)?;
            self.found.histories.insert(stream, Arc::new(history));
            let located = match key {
                Key::Member(_) => Vec::new(),
                _ => reads.locate(&key).await?,
            };
            if matches!(key, Key::Item(_)) && self.share(reads, &identity, &bound, &located).await?
            {
                // The next key is in its place now.
                continue;
            }
            if let Some(bound) = &bound {
                self.nominate(&bound.target);
            }
            self.found.bindings.insert(identity.clone(), bound);
            let streams = match &key {
                Key::Member(id) => vec![format!("{}{id}", source::STREAM)],
                _ => located,
            };
            for stream in streams {
                if stream.starts_with(source::STREAM) {
                    let by = self.located_by.entry(stream.clone()).or_default();
                    by.insert(identity.clone());
                }
                self.pending.insert(stream);
            }
            at += 1;
        }
        Ok(())
    }

    /// Sets a key aside that its provider gives to different cards.
    async fn share<R: Reads>(
        &mut self,
        reads: &mut R,
        identity: &str,
        bound: &Option<Binding>,
        located: &[String],
    ) -> Result<bool, R::Error> {
        let mut carriers = Vec::new();
        for stream in located {
            if let Some(id) = stream.strip_prefix(source::STREAM) {
                carriers.push(self.source(reads, stream, id).await?);
            }
        }
        let Some(current) = sharing(identity, &carriers)? else {
            return Ok(false);
        };
        let mut holders = IndexSet::new();
        for stream in located {
            let Some(id) = stream.strip_prefix(item::STREAM) else {
                continue;
            };
            let item = Item::target(id, &self.history(reads, stream).await?)?;
            for key in item.keys() {
                if matches!(key, Key::Item(_)) && key.identity()? == identity {
                    holders.insert(id.to_owned());
                }
            }
        }
        let shared = Shared {
            binding: bound.clone(),
            holders,
            current,
        };
        self.found.shared.insert(identity.to_owned(), shared);
        self.found.keys.shift_remove(identity);
        // An older binding is where a carrier's own spelling of it leads.
        for source in &carriers {
            for revision in &source.revisions {
                for key in keys::source_keys(revision)? {
                    if key.identity()? == identity {
                        self.add(&key)?;
                    }
                }
            }
        }
        Ok(true)
    }

    async fn follow<R: Reads>(&mut self, reads: &mut R) -> Result<(), R::Error> {
        let mut at = 0;
        while let Some(stream) = self.pending.get_index(at).cloned() {
            at += 1;
            if self.settled.contains(&stream) {
                continue;
            }
            let retained = self.retained_keys.get(&stream).cloned();
            let is_open = |key: &String| {
                !self.found.bindings.contains_key(key) && !self.found.shared.contains_key(key)
            };
            // Only the next round knows whether the key of it is shared.
            if retained.as_ref().is_some_and(is_open) {
                continue;
            }
            self.settled.insert(stream.clone());
            let history = self.history(reads, &stream).await?;
            if stream.starts_with(keys::STREAM) {
                if let Some(bound) = binding::fold(&stream, &history)? {
                    self.keep(retained.as_deref(), bound)?;
                }
            } else if let Some(id) = stream.strip_prefix(source::STREAM) {
                let source = self.source(reads, &stream, id).await?;
                let mut targets = IndexSet::from([keys::source_target(id)]);
                targets.extend(source.revisions.iter().filter_map(became).cloned());
                let source = Excluded {
                    id: id.to_owned(),
                    source,
                    targets,
                };
                if self.is_excluded(&stream, &source)? {
                    self.excluded.insert(stream, source);
                } else {
                    self.admit(&source)?;
                }
            } else if let Some(id) = stream.strip_prefix(item::STREAM) {
                let item = Item::target(id, &history)?;
                self.found.items.insert(id.to_owned(), item);
            } else {
                let words = format!("promotion-target-invalid-locator:{stream}");
                return Err(Refusal::plain(words).into());
            }
        }
        Ok(())
    }

    /// A binding from where its key was written as its provider wrote it.
    fn keep(&mut self, key: Option<&str>, bound: Binding) -> Result<(), Refusal> {
        if key.is_some_and(|key| self.found.shared.contains_key(key)) {
            self.retained.push(bound);
            return Ok(());
        }
        self.add(&bound.key)?;
        let current = self.found.bindings.get(&bound.key.identity()?);
        agree(current.and_then(Option::as_ref), &bound)?;
        self.nominate(&bound.target);
        self.retained.push(bound);
        Ok(())
    }

    fn is_excluded(&self, stream: &str, source: &Excluded) -> Result<bool, Refusal> {
        let Some(by) = self.located_by.get(stream).filter(|by| !by.is_empty()) else {
            return Ok(false);
        };
        for identity in by {
            let Some(key) = self.found.keys.get(identity) else {
                return Ok(false);
            };
            if !self.found.released(key, &source.targets)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn admit(&mut self, Excluded { id, source, .. }: &Excluded) -> Result<(), Refusal> {
        self.found.sources.insert(id.clone(), Arc::clone(source));
        self.nominate(&keys::source_target(id));
        for revision in &source.revisions {
            for key in keys::source_keys(revision)? {
                self.add(&key)?;
            }
            if let Some(item) = became(revision) {
                self.nominate(item);
            }
        }
        Ok(())
    }

    /// An Item that may be the target tells every key it ever had.
    fn expand(&mut self) -> Result<(), Refusal> {
        for at in 0..self.found.items.len() {
            let (id, item) = self.found.items.get_index(at).expect("an item of the list");
            let is_done = self.expanded.contains(id);
            if is_done || !(self.candidates.contains(id) || self.found.owns(item)?) {
                continue;
            }
            let id = id.clone();
            let mut had = Vec::new();
            for entry in self.found.item_history(&id) {
                let key: fn(Pair) -> Key =
                    if entry.kind.contains(".external-catalog-item-reference-") {
                        Key::Item
                    } else if entry.kind.contains(".external-product-reference-") {
                        Key::Product
                    } else {
                        continue;
                    };
                let pair = Pair::of(&entry.payload).ok_or(keys::INVALID)?;
                had.push(key(pair).checked()?);
            }
            for key in had {
                self.add(&key)?;
            }
            self.expanded.insert(id);
        }
        Ok(())
    }

    fn admit_again(&mut self) -> Result<bool, Refusal> {
        let mut admitted = false;
        let streams: Vec<String> = self.excluded.keys().cloned().collect();
        for stream in streams {
            if !self.is_excluded(&stream, &self.excluded[&stream])? {
                let source = self.excluded.shift_remove(&stream);
                self.admit(&source.expect("a record of the list"))?;
                admitted = true;
            }
        }
        Ok(admitted)
    }

    fn settle(mut self) -> Result<Evidence, Refusal> {
        for bound in self.retained {
            let identity = bound.key.identity()?;
            let target = IndexSet::from([bound.target.clone()]);
            if let Some(shared) = self.found.shared.get(&identity) {
                if shared.binding.is_none() && !self.found.released(&bound.key, &target)? {
                    self.found.shared[&identity].binding = Some(bound);
                }
                continue;
            }
            let current = self.found.bindings.get(&identity).and_then(Option::as_ref);
            agree(current, &bound)?;
            let Some(current) = current else {
                // One that was taken away since does not come back.
                if !self.found.released(&bound.key, &target)? {
                    self.found.bindings.insert(identity, Some(bound));
                }
                continue;
            };
            let Some(execution) = &bound.execution else {
                continue;
            };
            let is_same = binding::same(execution, current.execution.as_ref());
            if !is_same && !execution.is_complete(self.found.item_history(&bound.target)) {
                return Err("promotion-target-conflicting-binding-execution".into());
            }
        }
        Ok(self.found)
    }
}

/// The Item a revision says its record became.
fn became(revision: &source::Revision) -> Option<&String> {
    revision.item.as_ref().filter(|item| !item.is_empty())
}

fn agree(current: Option<&Binding>, bound: &Binding) -> Result<(), Refusal> {
    let agree = current.is_none_or(|current| current.target == bound.target);
    let told = "promotion-target-conflicting-binding";
    agree.then_some(()).ok_or(told.into())
}

fn within(count: usize) -> Result<(), Refusal> {
    (count <= MOST).then_some(()).ok_or(SPENT.into())
}

//! What the tests of a promotion have in common.
use super::{
    Correction, Entry, Refusal,
    aliases::{self, Alias, Name},
    apply::{
        Fault, Store,
        alone::{self, Observation},
    },
    artwork,
    discovery::Reads,
    duplicate::{Items, Level, Print, PrintsOf},
    item::{self, Item, Written},
    keys::{self, Key, Pair},
    mapping::{Ids, Table},
    profile::{self, Version},
    reference::{RECORDS, Records},
    session::Write,
    source, text,
};
use chase_sets_catalog_admin_item_runner::{
    history::Item as Named,
    identity::{self, Identity},
};
use chase_sets_catalog_set_keys as set_keys;
use serde_json::{Value, json};
use std::{borrow::Cow, collections::BTreeMap};

/// Runs what never waits.
pub fn done<T>(work: impl Future<Output = T>) -> T {
    let waker = std::task::Waker::noop();
    let mut context = std::task::Context::from_waker(waker);
    match std::pin::pin!(work).poll(&mut context) {
        std::task::Poll::Ready(done) => done,
        std::task::Poll::Pending => panic!("a store of a test answers at once"),
    }
}

/// The streams that name a key, as the index of a store finds them.
pub fn located(streams: &BTreeMap<String, Vec<Entry>>, key: &Key) -> Result<Vec<String>, Refusal> {
    let identity = key.identity()?;
    let names = |entry: &Entry| {
        let of = &entry.payload;
        let whole = |key: fn(Pair) -> Key| {
            Pair::of(of).is_some_and(|pair| key(pair).identity().unwrap() == identity)
        };
        match entry.kind.as_str() {
            kind if kind.contains(".external-catalog-item-reference-") => whole(Key::Item),
            kind if kind.contains(".external-product-reference-") => whole(Key::Product),
            _ => {
                let id = text(of, "observationId").unwrap_or("");
                let found = source::fold(id, std::slice::from_ref(entry));
                let keys = found.and_then(|found| keys::source_keys(found.latest()));
                let mut keys = keys.unwrap_or_default().into_iter();
                keys.any(|key| key.identity().unwrap() == identity)
            }
        }
    };
    let streams = streams.iter();
    let streams = streams.filter(|(_, history)| history.iter().any(names));
    Ok(streams.map(|(stream, _)| stream.clone()).collect())
}

/// A projected record of reference data.
#[derive(Clone)]
pub struct Row {
    pub id: &'static str,
    pub of: &'static str,
    pub key: &'static str,
    pub attributes: Value,
    pub is_open: bool,
}

/// The streams of a store, its projected records, and what it answers about Items.
#[derive(Default, Clone)]
pub struct World {
    pub streams: BTreeMap<String, Vec<Entry>>,
    /// How many events it ever stored.
    pub stored: i64,
    pub rows: Vec<Row>,
    pub held: Vec<String>,
    pub linked: Option<String>,
    pub fielded: Vec<String>,
    pub drafted: Option<String>,
    pub prints: Vec<Print>,
    /// What it was asked about Items.
    pub asked: Vec<String>,
    pub versions: Vec<Version>,
    /// What someone else adds before each write from here on, the last one first.
    pub others: Vec<Option<(String, Entry)>>,
    /// How many writes were asked for.
    pub writes: usize,
    /// How many records or types can be written before the store fails.
    pub appends: Option<usize>,
    /// Whether someone else creates sets.
    pub is_busy: bool,
    /// How often the lease of whoever creates sets was asked for.
    pub holds: usize,
    /// How many writes were asked for before each wait for the appends in progress.
    pub waits: Vec<usize>,
    /// The records whose games are registered, and these.
    pub games: BTreeMap<&'static str, &'static str>,
    /// The next answers about an observation, the last one first. After them its stream is.
    pub outdated: Vec<Option<Observation>>,
    pub contract: Value,
    pub aliases: Vec<Alias>,
    /// What each Item or record is called, by a hash.
    pub published: Vec<(&'static str, String)>,
    /// The names the row of an Item has.
    pub names: Vec<Name>,
    /// The cards that are stored of the sets of TCGdex.
    pub tcgdex: Vec<artwork::Card>,
    /// Whether the name of an Item lacks something.
    pub is_nameless: bool,
    /// What an alias was found to be of before.
    pub known: Option<String>,
    /// The candidates that were kept, each with the hash it replaces.
    pub kept: Vec<(Alias, String)>,
}

impl World {
    pub fn add(&mut self, stream: &str, kind: &str, payload: Value) {
        let entry = Entry {
            kind: kind.into(),
            payload,
            corrects: None,
            at: None,
        };
        self.keep(stream.into(), entry);
    }

    fn keep(&mut self, stream: String, entry: Entry) {
        self.stored += 1;
        let at = Some(self.stored);
        let history = self.streams.entry(stream).or_default();
        history.push(Entry { at, ..entry });
    }

    pub fn kinds(&self, stream: &str) -> Vec<&str> {
        let history = self.streams.get(stream).map_or(&[][..], Vec::as_slice);
        let kinds = history.iter().map(|entry| entry.kind.as_str());
        kinds.filter_map(|kind| kind.rsplit('.').next()).collect()
    }

    fn are<'a>(&'a self, of: &'a str, open: bool) -> impl Iterator<Item = &'a Row> {
        let rows = self.rows.iter();
        rows.filter(move |row| row.of == of && (row.is_open || !open))
    }
}

impl Reads for World {
    type Error = Refusal;

    async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, Refusal> {
        Ok(self.streams.get(stream).cloned().unwrap_or_default())
    }

    async fn locate(&mut self, key: &Key) -> Result<Vec<String>, Refusal> {
        located(&self.streams, key)
    }
}

impl Records for World {
    async fn keyed(&mut self, of: &str, key: &str, open: bool) -> Result<Option<String>, Refusal> {
        let row = self.are(of, open).find(|row| row.key == key);
        Ok(row.map(|row| row.id.into()))
    }

    async fn attributed(
        &mut self,
        of: &str,
        attribute: &str,
        value: &str,
        open: bool,
    ) -> Result<Vec<(String, Value)>, Refusal> {
        let rows = self.are(of, open);
        let rows = rows.filter(|row| row.attributes[attribute] == value);
        Ok(rows
            .map(|row| (row.id.into(), row.attributes.clone()))
            .collect())
    }

    async fn append(&mut self, write: Write) -> Result<(), Refusal> {
        if let Some(left) = &mut self.appends {
            *left = left.checked_sub(1).ok_or(MOVED)?;
        }
        let held = self.streams.get(&write.stream).map_or(0, Vec::len);
        assert_eq!(held, write.expected);
        for Written { kind, payload } in write.events {
            self.add(&write.stream, &kind, payload);
        }
        Ok(())
    }

    async fn lease_sets(&mut self) -> Result<bool, Refusal> {
        self.holds += 1;
        Ok(!self.is_busy)
    }

    async fn batch(&mut self, _: &'static str) -> Result<(), Refusal> {
        self.waits.push(self.writes);
        Ok(())
    }

    /// The game of a record, or every set with an address but one.
    async fn rows(&mut self, _: &'static str, binds: &[&str]) -> Result<Vec<Value>, Refusal> {
        let [address, except] = binds else {
            let game = self.games.get(binds[0]);
            return Ok(game.map(|game| json!(game)).into_iter().collect());
        };
        let mut held = Vec::new();
        for (stream, history) in &self.streams {
            let Some(id) = stream.strip_prefix(RECORDS) else {
                continue;
            };
            let mut facts = history.iter().rev().map(|entry| &entry.payload);
            let last = facts.find(|facts| facts["key"].is_string());
            let row = last.cloned().unwrap_or_default();
            let of = |member| text(&row, member).unwrap_or_default();
            if id != *except
                && set_keys::is_set(of("typeKey"))
                && set_keys::search_address(of("key")) == *address
            {
                let mut row = row.clone();
                row["id"] = id.into();
                row["domain"] = json!(self.games.get(id));
                held.push(row);
            }
        }
        Ok(held)
    }
}

impl Items for World {
    async fn holders(&mut self, level: Level, keys: &[Pair]) -> Result<Vec<String>, Refusal> {
        for Pair { provider, external } in keys {
            self.asked.push(format!("{level:?} {provider} {external}"));
        }
        Ok(self.held.clone())
    }

    async fn holder(&mut self, key: &Pair) -> Result<Option<String>, Refusal> {
        self.asked
            .push(format!("link {} {}", key.provider, key.external));
        Ok(self.linked.clone())
    }

    async fn having(&mut self, language: &str, fields: &Value) -> Result<Vec<String>, Refusal> {
        self.asked.push(format!("{language} {fields}"));
        Ok(self.fielded.clone())
    }

    async fn draft(
        &mut self,
        language: &str,
        tags: &Value,
        fields: &Value,
    ) -> Result<Option<String>, Refusal> {
        self.asked.push(format!("{language} {tags} {fields}"));
        Ok(self.drafted.clone())
    }

    async fn prints(&mut self, asked: PrintsOf<'_>) -> Result<Vec<Print>, Refusal> {
        let [item, link] = asked.begins;
        self.asked
            .push(format!("{} {item} {link} {}", asked.provider, asked.art));
        let is_asked = |print: &&Print| asked.items.contains(&print.item);
        Ok(self.prints.iter().filter(is_asked).cloned().collect())
    }
}

impl Ids for World {
    type Error = Refusal;

    async fn active(&mut self, keys: &[(Table, &str)]) -> Result<Vec<Option<String>>, Refusal> {
        let ids = keys.iter().map(|(_, key)| Some(format!("id-{key}")));
        Ok(ids.collect())
    }
}

impl aliases::Rows for World {
    async fn aliases(&mut self, _: &str) -> Result<Vec<Alias>, Refusal> {
        Ok(self.aliases.clone())
    }

    async fn published(&mut self, _: &str, id: &str) -> Result<Vec<String>, Refusal> {
        let own = self.published.iter().filter(|(of, _)| *of == id);
        Ok(own.map(|(_, hash)| hash.clone()).collect())
    }

    async fn names(&mut self, _: &str) -> Result<Vec<Name>, Refusal> {
        Ok(self.names.clone())
    }

    async fn target(&mut self, _: &Alias) -> Result<Option<String>, Refusal> {
        Ok(self.known.clone())
    }

    async fn keep(&mut self, alias: &Alias, before: &str, _: &str) -> Result<(), Refusal> {
        self.kept.push((alias.clone(), before.into()));
        Ok(())
    }
}

impl alone::Rows for World {
    async fn observation(&mut self, id: &str) -> Result<Option<Observation>, Refusal> {
        if let Some(outdated) = self.outdated.pop() {
            return Ok(outdated);
        }
        let Some(history) = self.streams.get(&format!("{}{id}", source::STREAM)) else {
            return Ok(None);
        };
        let mut row = source::fold(id, history)?.latest().clone();
        let mut sent = history.iter().rev();
        let sent = sent.find_map(|entry| entry.payload.get("sourcePayload"));
        row.payload = sent.cloned().unwrap_or_default();
        let last = history
            .last()
            .map(|entry| &entry.payload["referenceRecordId"]);
        let record = last.and_then(Value::as_str).map(str::to_owned);
        Ok(Some(Observation { row, record }))
    }

    async fn contract(&mut self, _: &Version) -> Result<Value, Refusal> {
        Ok(self.contract.clone())
    }

    async fn pictures(&mut self, item: &str) -> Result<Vec<Value>, Refusal> {
        let history = self.stream(&format!("{}{item}", item::STREAM)).await?;
        let item = Item::read(&history)?;
        Ok(super::list(&item.told, "productAssetSets").to_vec())
    }
}

pub const MOVED: &str = "a stream moved";

impl Fault for Refusal {
    fn moved() -> Self {
        MOVED.into()
    }

    fn refused(self) -> Result<Refusal, Self> {
        if self.words == MOVED {
            Err(self)
        } else {
            Ok(self)
        }
    }
}

impl World {
    fn put(&mut self, write: &Write, corrects: Option<&Correction>) {
        self.streams.entry(write.stream.clone()).or_default();
        for event in write.events.iter().cloned() {
            // The one over PostgreSQL stores no other kinds.
            assert!(matches!(event.kind, Cow::Borrowed(_)), "{}", event.kind);
            let entry = Entry {
                corrects: corrects.cloned(),
                ..event.stored()
            };
            self.keep(write.stream.clone(), entry);
        }
    }

    fn is_at(&self, write: &Write) -> bool {
        self.streams.get(&write.stream).map_or(0, Vec::len) == write.expected
    }
}

impl Store for World {
    type Fault = Refusal;

    async fn ready(&mut self) -> Result<(), Refusal> {
        Ok(())
    }

    async fn versions(&mut self, provider: &str) -> Result<Vec<Version>, Refusal> {
        let versions = self.versions.iter();
        let own = versions.filter(|version| profile::same(&version.provider, provider));
        Ok(own.cloned().collect())
    }

    async fn hold(&mut self) -> Result<(), Refusal> {
        Ok(())
    }

    async fn parts(&mut self, _: &str, _: usize, _: usize) -> Result<Vec<Value>, Refusal> {
        Ok(Vec::new())
    }

    async fn identity(&mut self, item: &Named) -> Result<Identity, Refusal> {
        Ok(Identity {
            language: "en".into(),
            title: item.title.clone(),
            subtitle: None,
            template: Some(("template".into(), "blueprint".into(), None)),
            hash: "hash".into(),
            status: if self.is_nameless {
                "degraded"
            } else {
                "resolved"
            },
            missing: Vec::new(),
        })
    }

    async fn behind(
        &mut self,
        item: &Named,
        alias: Option<&identity::Alias>,
    ) -> Result<Identity, Refusal> {
        let mut shown = self.identity(item).await?;
        if let Some(alias) = alias {
            shown.title = format!("{} [{}]", alias.text, shown.title);
        }
        Ok(shown)
    }

    async fn reserve(&mut self, item: &str, categories: &[&str]) -> Result<(), Refusal> {
        let writes = self.writes;
        for category in categories {
            self.asked.push(format!("{writes} {item} {category}"));
        }
        Ok(())
    }

    async fn operation(&mut self) -> Result<String, Refusal> {
        Ok("operation".into())
    }

    fn now(&mut self) -> Result<String, Refusal> {
        Ok("2026-01-01T00:00:00.000Z".into())
    }

    async fn write(&mut self, writes: &[Write]) -> Result<bool, Refusal> {
        self.writes += 1;
        if let Some((stream, entry)) = self.others.pop().flatten() {
            self.keep(stream, entry);
        }
        let is_stored = writes.iter().all(|write| self.is_at(write));
        if is_stored {
            writes.iter().for_each(|write| self.put(write, None));
        }
        Ok(is_stored)
    }

    async fn correct(&mut self, write: &Write, why: &Correction) -> Result<bool, Refusal> {
        assert!(self.is_at(write));
        self.put(write, Some(why));
        Ok(true)
    }

    async fn tcgdex_card(
        &mut self,
        id: &str,
        hash: &str,
    ) -> Result<Option<artwork::Card>, Refusal> {
        let mut cards = self.tcgdex.iter();
        let own = cards.find(|of| of.observation == id && of.hash == hash);
        Ok(own.cloned())
    }

    async fn tcgdex_cards(&mut self, sets: &[&str]) -> Result<Vec<artwork::Card>, Refusal> {
        let is_of = |of: &&artwork::Card| {
            let set = of.set.as_deref();
            set.is_some_and(|set| sets.contains(&set))
        };
        Ok(self.tcgdex.iter().filter(is_of).cloned().collect())
    }
}

#[test]
fn a_key_is_as_long_as_the_characters_it_has() {
    let member = |count| Key::Member("\u{1f0cf}".repeat(count)).checked();
    assert!(member(2048).is_ok());
    assert!(member(2049).is_err());
    assert!(member(0).is_err());
}

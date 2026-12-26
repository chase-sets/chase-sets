//! The journals that keep a store from acting on a grant that is about to change
//! (event-core/configuration-epoch.ts and event-core-postgres/configuration-epoch.ts).
//! Identity's source journal names the stores that read a grant's key. Each closes the key
//! in a journal of its own before Identity may change the grant.
use crate::{Refused, hash, whole};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// The key of a grant (`enrollDelegation`).
pub fn key(grant: &str) -> Result<String, Refused> {
    text(&format!("delegation/{grant}").into())
}

/// One stored record of a journal, with the text its digest covers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub sequence: i64,
    pub record: String,
    pub digest: String,
}

/// A key's records in one store, whose digests link each to the one before.
#[derive(Debug, Clone, PartialEq)]
pub struct Journal {
    records: Vec<Value>,
    digest: String,
}

impl Default for Journal {
    fn default() -> Self {
        Self {
            records: Vec::new(),
            digest: "0".repeat(64),
        }
    }
}

impl Journal {
    /// `decodeJournal`: the head and every record must agree, up to the last.
    pub fn read(head: Option<(i64, String)>, entries: &[Entry]) -> Result<Self, Refused> {
        let mut journal = Self::default();
        for entry in entries {
            if journal.add(entry.record.clone())? != *entry {
                return Err(Refused);
            }
        }
        let last = entries.last();
        let last = last.map(|entry| (entry.sequence, entry.digest.clone()));
        (head == last).then_some(journal).ok_or(Refused)
    }

    /// The entry that records `record` next. Nothing is stored here.
    pub fn add(&mut self, record: String) -> Result<Entry, Refused> {
        let value: Value = serde_json::from_str(&record).map_err(|_| Refused)?;
        self.records.push(value);
        self.digest = hash(&[&self.digest, &record]);
        Ok(Entry {
            sequence: i64::try_from(self.records.len()).map_err(|_| Refused)?,
            record,
            digest: self.digest.clone(),
        })
    }
}

/// A store that reads the key (`ConfigurationConsumer`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Consumer {
    pub store: String,
    pub incarnation: String,
}

impl Consumer {
    fn read(of: &Value) -> Result<Self, Refused> {
        Ok(Self {
            store: text(&of["storeId"])?,
            incarnation: text(&of["incarnation"])?,
        })
    }
}

/// How a key stands in Identity (`ConfigurationEpochHistory`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    incarnation: String,
    created: u64,
    epoch: u64,
    topology: u64,
    consumers: Vec<Consumer>,
    receipts: Vec<Consumer>,
    pub closing: bool,
    blocked: Option<String>,
}

impl Source {
    /// `replayConfigurationEpoch` of a key in the store `incarnation`. A grant is older
    /// than its journal, which then starts without the record of its creation: that is
    /// epoch zero.
    pub fn read(journal: &Journal, incarnation: &str) -> Result<Self, Refused> {
        let mut records = journal.records.iter().peekable();
        let mut created = 0;
        if let Some(first) = records.next_if(|first| first["kind"] == "CREATED") {
            if first["sourceIncarnation"] != incarnation {
                return Err(Refused);
            }
            created = epoch(&first["keyCreationEpoch"])?;
        }
        let mut state = Self {
            incarnation: text(&incarnation.into())?,
            created,
            epoch: created,
            topology: 0,
            consumers: Vec::new(),
            receipts: Vec::new(),
            closing: false,
            blocked: None,
        };
        for record in records {
            state.apply(record)?;
        }
        (bounded(state.epoch) && bounded(state.topology))
            .then_some(state)
            .ok_or(Refused)
    }

    fn apply(&mut self, record: &Value) -> Result<(), Refused> {
        let consumer = || Consumer::read(&record["consumer"]);
        // What closes a key names the epoch and the topology it closes.
        let current = whole(&record["epoch"]) == Some(self.epoch)
            && whole(&record["topologyRevision"]) == Some(self.topology);
        let follows = match record["kind"].as_str().unwrap_or_default() {
            "REGISTERED" => {
                let consumer = consumer()?;
                let new = self.consumers.iter().all(|c| c.store != consumer.store);
                self.consumers.push(consumer);
                self.topology += 1;
                !self.closing && new
            }
            "RETIRED" => {
                let consumer = consumer()?;
                let known = self.consumers.contains(&consumer);
                self.consumers.retain(|c| *c != consumer);
                self.topology += 1;
                !self.closing && known
            }
            "CLOSING" => {
                let open = !self.closing;
                self.closing = true;
                open && current
            }
            "RECEIPT" => {
                let consumer = consumer()?;
                let awaited = self.pending().contains(&&consumer);
                self.receipts.push(consumer);
                self.closing && current && awaited
            }
            "BLOCKED" => {
                self.blocked = Some(text(&record["reason"])?);
                self.closing
            }
            "APPLIED" => {
                let closed = self.closing && self.pending().is_empty();
                self.epoch += 1;
                self.closing = false;
                self.receipts.clear();
                self.blocked = None;
                closed && current
            }
            _ => false,
        };
        follows.then_some(()).ok_or(Refused)
    }

    /// How the key stands once `journal` holds one record more.
    pub fn after(&self, journal: &Journal) -> Result<Self, Refused> {
        Self::read(journal, &self.incarnation)
    }

    /// Whether the key is still closing for the change that `closing` waited for.
    pub fn closes(&self, closing: &Self) -> bool {
        self.closing && self.epoch == closing.epoch
    }

    /// The stores that have not closed the key yet.
    pub fn pending(&self) -> Vec<&Consumer> {
        let awaited = |consumer: &&Consumer| !self.receipts.contains(consumer);
        self.consumers.iter().filter(awaited).collect()
    }

    /// What each of them must record.
    pub fn guard(&self) -> Guard {
        Guard {
            source: self.incarnation.clone(),
            created: self.created,
            through: self.epoch,
            topology: self.topology,
        }
    }

    pub fn blocked_by(&self, reason: &str) -> bool {
        self.blocked.as_deref() == Some(reason)
    }

    // The records Identity adds, with their fields in the incumbent's order.

    pub fn closing_record(&self) -> String {
        self.moves("CLOSING", "")
    }

    pub fn applied_record(&self) -> String {
        self.moves("APPLIED", "")
    }

    pub fn receipt_record(&self, consumer: &Consumer) -> String {
        let (store, incarnation) = (quoted(&consumer.store), quoted(&consumer.incarnation));
        let consumer = format!(r#","consumer":{{"storeId":{store},"incarnation":{incarnation}}}"#);
        self.moves("RECEIPT", &consumer)
    }

    fn moves(&self, kind: &str, also: &str) -> String {
        let (epoch, topology) = (self.epoch, self.topology);
        format!(r#"{{"kind":"{kind}","epoch":{epoch},"topologyRevision":{topology}{also}}}"#)
    }
}

/// The record that tells why a key is still closing.
pub fn blocked_record(reason: &str) -> String {
    format!(r#"{{"kind":"BLOCKED","reason":{}}}"#, quoted(reason))
}

/// How far a store has closed a key (`ConfigurationConsumerGuard`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Guard {
    source: String,
    created: u64,
    through: u64,
    topology: u64,
}

impl Guard {
    /// The last guard of a store's own journal (`consumerState`). None before its first.
    pub fn read(journal: &Journal) -> Result<Option<Self>, Refused> {
        let mut last: Option<Self> = None;
        for record in &journal.records {
            let of = &record["guard"];
            let guard = Self {
                source: text(&of["sourceIncarnation"])?,
                created: epoch(&of["keyCreationEpoch"])?,
                through: epoch(&of["closedThroughEpoch"])?,
                topology: epoch(&of["topologyRevision"])?,
            };
            if record["kind"] != "CLOSED_THROUGH" || !guard.follows(last.as_ref()) {
                return Err(Refused);
            }
            last = Some(guard);
        }
        Ok(last)
    }

    /// Whether it may be recorded after `last`. A key is never opened again below what
    /// was closed.
    pub fn follows(&self, last: Option<&Self>) -> bool {
        self.through >= self.created
            && last.is_none_or(|last| {
                self.source == last.source
                    && self.created == last.created
                    && self.through > last.through
                    && self.topology >= last.topology
            })
    }

    pub fn record(&self) -> String {
        let Self {
            created,
            through,
            topology,
            ..
        } = self;
        let source = quoted(&self.source);
        format!(
            r#"{{"kind":"CLOSED_THROUGH","guard":{{"sourceIncarnation":{source},"keyCreationEpoch":{created},"closedThroughEpoch":{through},"topologyRevision":{topology}}}}}"#
        )
    }
}

/// `assertConfigurationText`.
fn text(value: &Value) -> Result<String, Refused> {
    let text = value.as_str().ok_or(Refused)?;
    ((1..=512).contains(&js::length(text)) && !text.contains('\0'))
        .then(|| text.to_owned())
        .ok_or(Refused)
}

/// `assertConfigurationEpoch`.
fn epoch(value: &Value) -> Result<u64, Refused> {
    whole(value).filter(|epoch| bounded(*epoch)).ok_or(Refused)
}

fn bounded(epoch: u64) -> bool {
    epoch < 9_007_199_254_740_991
}

fn quoted(text: &str) -> String {
    js::stringify(&text.into())
}

//! A journal of a key: what has become of the grants that were given for it. Its records are chained by
//! their digests and never changed, and the whole journal is read and checked before one is added.

use crate::{
    Failure,
    transaction::{execute, rows, rows_into},
};
use chase_sets_event_store::{Row, Session, Type, column};
use chase_sets_projection_runner::js;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fmt::Write;

/// `Number.MAX_SAFE_INTEGER`, which no counter may reach.
const COUNTER_LIMIT: u64 = (1 << 53) - 1;

pub(crate) const HEAD: &str = "SELECT sequence::text, digest FROM event_configuration_journal_heads \
    WHERE role = $1 AND key = $2";
pub(crate) const RECORDS: &str = "SELECT sequence::text, record, digest FROM event_configuration_guard_history \
    WHERE role = $1 AND key = $2 ORDER BY event_configuration_guard_history.sequence";
/// json and not jsonb, which keeps the bytes the digest is made of.
pub(crate) const RECORD: &str = "INSERT INTO event_configuration_guard_history \
    (role, key, sequence, record, digest) VALUES ($1, $2, $3, $4::text::json, $5)";
pub(crate) const MOVE_HEAD: &str = "INSERT INTO event_configuration_journal_heads \
    (role, key, sequence, digest) VALUES ($1, $2, $3, $4) ON CONFLICT (role, key) \
    DO UPDATE SET sequence = EXCLUDED.sequence, digest = EXCLUDED.digest";

/// Why a journal cannot be used.
type Unfit = &'static str;

/// A store that is given grants, as it was set up: a copy restored elsewhere is another incarnation.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Consumer {
    pub store_id: String,
    pub incarnation: String,
}

impl Consumer {
    fn check(&self) -> Result<(), Unfit> {
        named(&self.store_id).and_then(|()| named(&self.incarnation))
    }
}

/// How far a store has closed a key.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Guard {
    pub source_incarnation: String,
    pub key_creation_epoch: u64,
    pub closed_through_epoch: u64,
    pub topology_revision: u64,
}

impl Guard {
    /// Whether it may be recorded after `last`: `consumerState`.
    pub fn follows(&self, last: Option<&Self>) -> Result<(), Unfit> {
        named(&self.source_incarnation)?;
        for count in [
            self.key_creation_epoch,
            self.closed_through_epoch,
            self.topology_revision,
        ] {
            counted(count)?;
        }
        let goes_on = |last: &Self| {
            self.source_incarnation == last.source_incarnation
                && self.key_creation_epoch == last.key_creation_epoch
                && self.closed_through_epoch > last.closed_through_epoch
                && self.topology_revision >= last.topology_revision
        };
        if self.closed_through_epoch >= self.key_creation_epoch && last.is_none_or(goes_on) {
            Ok(())
        } else {
            Err("partial or non-monotonic consumer history")
        }
    }
}

/// What a journal holds, with the fields in the order the TypeScript writes them in.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Record {
    Created {
        source_incarnation: String,
        key_creation_epoch: u64,
    },
    Registered {
        consumer: Consumer,
    },
    Retired {
        consumer: Consumer,
    },
    Closing {
        epoch: u64,
        topology_revision: u64,
    },
    Receipt {
        epoch: u64,
        topology_revision: u64,
        consumer: Consumer,
    },
    Blocked {
        reason: String,
    },
    Applied {
        epoch: u64,
        topology_revision: u64,
    },
    /// The only record of a store that was given grants.
    ClosedThrough {
        guard: Guard,
    },
}

/// `assertConfigurationText`
pub(crate) fn named(text: &str) -> Result<(), Unfit> {
    if (1..=512).contains(&js::length(text)) && !text.contains('\0') {
        Ok(())
    } else {
        Err("invalid key or incarnation")
    }
}

/// `assertConfigurationEpoch`
fn counted(count: u64) -> Result<(), Unfit> {
    if count < COUNTER_LIMIT {
        Ok(())
    } else {
        Err("invalid epoch or topology revision")
    }
}

/// Which grants for a key are good, as the journal of its source tells it: `replayConfigurationEpoch`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Epoch {
    pub source: String,
    created: u64,
    pub at: u64,
    pub topology: u64,
    pub consumers: Vec<Consumer>,
    receipts: Vec<Consumer>,
    pub is_closing: bool,
    pub blocked: Option<String>,
}

impl Epoch {
    fn created(source: String, epoch: u64) -> Result<Self, Unfit> {
        named(&source)?;
        counted(epoch)?;
        Ok(Self {
            source,
            created: epoch,
            at: epoch,
            topology: 0,
            consumers: Vec::new(),
            receipts: Vec::new(),
            is_closing: false,
            blocked: None,
        })
    }

    pub fn replay(records: impl IntoIterator<Item = Record>) -> Result<Self, Unfit> {
        let mut records = records.into_iter();
        let mut epoch = match records.next() {
            Some(Record::Created {
                source_incarnation,
                key_creation_epoch,
            }) => Self::created(source_incarnation, key_creation_epoch)?,
            _ => return Err("partial or absent source history"),
        };
        for record in records {
            epoch.apply(&record)?;
        }
        Ok(epoch)
    }

    pub fn apply(&mut self, record: &Record) -> Result<(), Unfit> {
        let now = (self.at, self.topology);
        match record {
            Record::Registered { consumer } => {
                consumer.check()?;
                let is_known = |known: &Consumer| known.store_id == consumer.store_id;
                if self.is_closing || self.consumers.iter().any(is_known) {
                    return Err("registration is duplicate or CLOSING");
                }
                self.topology += 1;
                self.consumers.push(consumer.clone());
            }
            Record::Retired { consumer } => {
                consumer.check()?;
                if self.is_closing || !self.consumers.contains(consumer) {
                    return Err("retirement is unknown or CLOSING");
                }
                self.topology += 1;
                self.consumers.retain(|known| known != consumer);
            }
            Record::Closing {
                epoch,
                topology_revision,
            } => {
                if self.is_closing || (*epoch, *topology_revision) != now {
                    return Err("invalid CLOSING transition");
                }
                self.is_closing = true;
            }
            Record::Receipt {
                epoch,
                topology_revision,
                consumer,
            } => {
                consumer.check()?;
                let is_due = self.pending().any(|pending| pending == consumer);
                if !self.is_closing || (*epoch, *topology_revision) != now || !is_due {
                    return Err("unknown, stale or duplicate receipt");
                }
                self.receipts.push(consumer.clone());
            }
            Record::Blocked { reason } => {
                named(reason)?;
                if !self.is_closing {
                    return Err("blocked outside CLOSING");
                }
                self.blocked = Some(reason.clone());
            }
            Record::Applied {
                epoch,
                topology_revision,
            } => {
                let is_due = self.pending().next().is_some();
                if !self.is_closing || (*epoch, *topology_revision) != now || is_due {
                    return Err("installation requires every CLOSED-THROUGH receipt");
                }
                self.at += 1;
                self.is_closing = false;
                self.receipts.clear();
                self.blocked = None;
            }
            Record::Created { .. } => return Err("unknown or duplicate creation record"),
            Record::ClosedThrough { .. } => return Err("consumer record in source journal"),
        }
        counted(self.at).and_then(|()| counted(self.topology))
    }

    /// The stores whose receipt this closing, or the next one, still needs.
    pub fn pending(&self) -> impl Iterator<Item = &Consumer> {
        let has_none = |consumer: &&Consumer| !self.receipts.contains(consumer);
        self.consumers.iter().filter(has_none)
    }

    pub fn closing(&self) -> Record {
        Record::Closing {
            epoch: self.at,
            topology_revision: self.topology,
        }
    }

    pub fn receipt(&self, consumer: &Consumer) -> Record {
        Record::Receipt {
            epoch: self.at,
            topology_revision: self.topology,
            consumer: consumer.clone(),
        }
    }

    pub fn applied(&self) -> Record {
        Record::Applied {
            epoch: self.at,
            topology_revision: self.topology,
        }
    }

    pub fn guard(&self) -> Guard {
        Guard {
            source_incarnation: self.source.clone(),
            key_creation_epoch: self.created,
            closed_through_epoch: self.at,
            topology_revision: self.topology,
        }
    }
}

/// The last guard in the journal of a store that was given grants, if it has any: `consumerState`.
pub(crate) fn closed_through(records: &[Record]) -> Result<Option<&Guard>, Unfit> {
    let mut last = None;
    for record in records {
        let Record::ClosedThrough { guard } = record else {
            return Err("corrupt consumer guard history");
        };
        guard.follows(last)?;
        last = Some(guard);
    }
    Ok(last)
}

/// A record as it is stored: its sequence, itself and its digest.
type Entry = (String, Value, String);

/// `decodeJournal`: the records and the last digest, once every record is chained to the one before it
/// and the head names the last.
fn decode(
    head: Option<(String, String)>,
    entries: Vec<Entry>,
) -> Result<(Vec<Record>, String), Unfit> {
    let mut last = "0".repeat(64);
    if head.is_none() && entries.is_empty() {
        return Ok((Vec::new(), last));
    }
    let length = entries.len().to_string();
    let head = head.filter(|(named, _)| !entries.is_empty() && *named == length);
    let (_, tail) = head.ok_or("partial journal history")?;
    let mut records = Vec::with_capacity(entries.len());
    for (at, (sequence, record, digest)) in entries.into_iter().enumerate() {
        if sequence != (at + 1).to_string() || !(record.is_object() || record.is_array()) {
            return Err("corrupt journal sequence");
        }
        last = chained(&last, &js::stringify(&record));
        if digest != last {
            return Err("corrupt journal record");
        }
        let record = serde_json::from_value(record);
        records.push(record.map_err(|_| "unknown or duplicate creation record")?);
    }
    if last == tail {
        Ok((records, last))
    } else {
        Err("corrupt journal tail")
    }
}

/// The digest of a record that comes after the one whose digest is `last`.
fn chained(last: &str, record: &str) -> String {
    let digest = Sha256::new().chain_update(last).chain_update(record);
    let mut hex = String::with_capacity(64);
    for byte in digest.finalize() {
        // Writing to a String does not fail.
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// Whose journal of a key it is.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Role {
    Source,
    Consumer,
}

impl Role {
    const fn name(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Consumer => "consumer",
        }
    }
}

/// A journal as far as it takes to add the next record.
#[derive(Debug)]
pub(crate) struct Journal {
    role: Role,
    key: String,
    length: i64,
    digest: String,
}

impl Journal {
    /// Its caller holds the lock of the key.
    pub async fn read(
        session: &mut Session,
        role: Role,
        key: &str,
    ) -> Result<(Self, Vec<Record>), Failure> {
        let name = role.name();
        let of = [(&name as _, Type::TEXT), (&key as _, Type::TEXT)];
        let heads = rows(session, HEAD, &of).await?;
        let head = heads
            .first()
            .map(|row| Ok::<_, Failure>((column(row, 0)?, column(row, 1)?)));
        let head = head.transpose()?;
        // A journal is read whole, with its lock held, and grows with every change of its key.
        let read = |rows: Vec<Row>| {
            let entries = rows
                .iter()
                .map(|row| Ok((column(row, 0)?, column(row, 1)?, column(row, 2)?)))
                .collect::<Result<Vec<Entry>, Failure>>()?;
            let length = entries.len() as i64;
            let (records, digest) = decode(head, entries).map_err(Failure::epoch)?;
            Ok::<_, Failure>((length, records, digest))
        };
        let (length, records, digest) = rows_into(session, RECORDS, &of, read).await??;
        let journal = Self {
            role,
            key: key.to_owned(),
            length,
            digest,
        };
        Ok((journal, records))
    }

    pub async fn add(&mut self, session: &mut Session, record: &Record) -> Result<(), Failure> {
        let text = serde_json::to_string(record).expect("a record has only names for keys");
        self.length += 1;
        self.digest = chained(&self.digest, &text);
        let role = self.role.name();
        let role = || (&role as _, Type::TEXT);
        let key = || (&self.key as _, Type::TEXT);
        let length = || (&self.length as _, Type::INT8);
        let digest = || (&self.digest as _, Type::TEXT);
        let added = [role(), key(), length(), (&text as _, Type::TEXT), digest()];
        execute(session, RECORD, &added).await?;
        execute(session, MOVE_HEAD, &[role(), key(), length(), digest()]).await?;
        Ok(())
    }
}

#[cfg(test)]
#[path = "journal_tests.rs"]
mod tests;

//! What became of a command a browser sent for one listing or for many and lost the answer to:
//! `recoverListingBatch` of `listing-recovery.ts`, over the batch as `listing-batch.ts` recorded it and
//! over the listings' own events as `listing-attempt.ts` reads them.

use crate::{
    attempts::Trouble,
    changes::{Maker, Stop, is_closed, text_of},
    streams::{self, History},
};
use chase_sets_api_mounts::{
    Answer, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{NewEvent, Pool};
use chase_sets_marketplace_listing_command_runner::attempt::{Attempt, Key, fingerprint};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const REFUSED: &str = "Something was missing from this form. Reload the page and try again.";

const RECORDED: &str = "marketplace.listing-batch.recorded";

/// A batch of more facts than this is not read in part.
const MOST_FACTS: usize = 1_000;
const MOST_ENTRIES: usize = 200;
const MOST_TARGETS: usize = 500;

/// How many streams one statement looks through.
const STREAMS: usize = 50;

/// Of each stream, whether it is whole and which of its events a browser's attempts made.
const ATTEMPTS: &str = "SELECT stream_id, COUNT(*) AS count, MIN(stream_version) AS first, \
    MAX(stream_version) AS last, \
    COALESCE(jsonb_agg(jsonb_build_object( \
    'version', stream_version, 'kind', event_type, 'id', event_id, 'account', for_account_id, \
    'attempt', metadata->'marketplaceAttempt') ORDER BY stream_version) \
    FILTER (WHERE starts_with(event_id, 'mla_')), '[]'::jsonb) AS attempts \
    FROM event_store_events WHERE stream_id = ANY($1) GROUP BY stream_id";

/// What a batch may do, and the events without which nothing of it counts as done.
#[derive(Debug, PartialEq)]
pub struct Family {
    pub name: &'static str,
    pub terminal: &'static [&'static str],
}

pub static FAMILIES: [Family; 9] = [
    Family {
        name: "listing.publish",
        terminal: &["marketplace.listing.published"],
    },
    Family {
        name: "listing.update-quantity",
        terminal: &["marketplace.listing.quantity-cap-updated"],
    },
    Family {
        name: "listing.update-purchase-limits",
        terminal: &["marketplace.listing.purchase-limits-updated"],
    },
    Family {
        name: "listing.update-price",
        terminal: &["marketplace.listing.price-updated"],
    },
    Family {
        name: "listing.pause",
        terminal: &["marketplace.listing.paused"],
    },
    Family {
        name: "listing.withdraw",
        terminal: &["marketplace.listing.withdrawn"],
    },
    Family {
        name: "seller.availability",
        terminal: &[
            "marketplace.seller-listing-availability.disabled",
            "marketplace.seller-listing-availability.enabled",
            "marketplace.seller-listing-availability.offers-disabled",
            "marketplace.seller-listing-availability.offers-enabled",
        ],
    },
    Family {
        name: "seller.away",
        terminal: &[
            "marketplace.seller-listing-availability.away-window-scheduled",
            "marketplace.seller-listing-availability.away-window-cancelled",
        ],
    },
    Family {
        name: "seller.order-capacity",
        terminal: &[
            "marketplace.seller-order-capacity.set",
            "marketplace.seller-order-capacity.cleared",
        ],
    },
];

impl Family {
    pub fn named(name: &str) -> Option<&'static Self> {
        FAMILIES.iter().find(|known| known.name == name)
    }

    /// `marketplaceRecoveryTargetKind`
    pub fn target(&self) -> &'static str {
        match self.name.split_once('.') {
            Some(("seller", _)) => "seller",
            _ => "listing",
        }
    }

    /// Whether a batch of it may be of many listings.
    pub fn is_of_many(&self) -> bool {
        matches!(self.name, "listing.pause" | "listing.withdraw")
    }

    /// `ownerStream`
    fn stream(&self, target: &str) -> String {
        match self.name {
            "seller.order-capacity" => format!("marketplace.seller-order-capacity-{target}"),
            "seller.availability" | "seller.away" => {
                format!("marketplace.seller-listing-availability-{target}")
            }
            _ => format!("marketplace.listing-{target}"),
        }
    }
}

/// `listingRecoveryCommands`: what a form asks for, the family it is of, the name its key ends in, and
/// whether it is for many listings.
type Command = (&'static str, &'static str, &'static str, bool);
pub static COMMANDS: [Command; 14] = [
    (
        "bulk-pause-listings",
        "listing.pause",
        "bulk-pause-listings",
        true,
    ),
    (
        "bulk-withdraw-listings",
        "listing.withdraw",
        "bulk-withdraw-listings",
        true,
    ),
    ("publish", "listing.publish", "publishListing", false),
    ("pause", "listing.pause", "pauseListing", false),
    ("withdraw", "listing.withdraw", "withdrawListing", false),
    (
        "update-price",
        "listing.update-price",
        "updateListingPrice",
        false,
    ),
    (
        "update-quantity-cap",
        "listing.update-quantity",
        "updateListingQuantityCap",
        false,
    ),
    (
        "update-purchase-limits",
        "listing.update-purchase-limits",
        "updateListingPurchaseLimits",
        false,
    ),
    (
        "disable-listing-availability",
        "seller.availability",
        "disableSellerListingAvailability",
        false,
    ),
    (
        "enable-listing-availability",
        "seller.availability",
        "enableSellerListingAvailability",
        false,
    ),
    (
        "schedule-away-window",
        "seller.away",
        "scheduleSellerAwayWindow",
        false,
    ),
    (
        "cancel-away-window",
        "seller.away",
        "cancelScheduledAwayWindow",
        false,
    ),
    (
        "set-order-capacity",
        "seller.order-capacity",
        "setSellerOrderCapacity",
        false,
    ),
    (
        "clear-order-capacity",
        "seller.order-capacity",
        "clearSellerOrderCapacity",
        false,
    ),
];

/// `marketplaceAttemptIdSchema`
pub fn is_attempt(id: &str) -> bool {
    (22..=128).contains(&id.len()) && is_plain(id)
}

pub fn is_plain(id: &str) -> bool {
    let is_known = |one: u8| one.is_ascii_alphanumeric() || matches!(one, b'_' | b'-');
    id.bytes().all(is_known)
}

/// `listingRecoveryCommandForKey`: what a form sent under this name, and the name without the end that says so.
fn command(batch: &str) -> Option<(&'static Command, &str)> {
    let (key, name) = batch.rsplit_once('_')?;
    let command = COMMANDS
        .iter()
        .find(|(_, _, command, _)| *command == name)?;
    is_attempt(key).then_some((command, key))
}

/// Whether a form sends many listings under this name to be changed as `family` does.
pub fn is_of_many(name: &str, family: &Family) -> bool {
    command(name).is_some_and(|((_, of, _, is_bulk), _)| *is_bulk && *of == family.name)
}

/// `recoveryHashSchema`
pub fn is_hash(text: &str) -> bool {
    let is_digit = |one: u8| matches!(one, b'0'..=b'9' | b'a'..=b'f');
    text.len() == 64 && text.bytes().all(is_digit)
}

/// `listingRecoveryReferenceSchema`: the batch a caller asks after.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Reference<'a> {
    pub batch: &'a str,
    pub family: &'static Family,
    pub is_bulk: bool,
}

impl<'a> Reference<'a> {
    fn of(batch: &'a str, query: &Query) -> Option<Self> {
        let is_bulk = match query.get("bulk")? {
            "true" => true,
            "false" => false,
            _ => return None,
        };
        Self::named(batch, query.get("family")?, is_bulk)
    }

    /// One in a body, which says nothing else.
    pub fn given(value: &'a Value) -> Option<Self> {
        if !is_closed(value, &["batchId", "mutationKind", "bulk"]) {
            return None;
        }
        let family = text_of(value, "mutationKind")?;
        Self::named(
            text_of(value, "batchId")?,
            family,
            value.get("bulk")?.as_bool()?,
        )
    }

    fn named(batch: &'a str, family: &str, is_bulk: bool) -> Option<Self> {
        is_attempt(batch).then_some(Self {
            batch,
            family: Family::named(family)?,
            is_bulk,
        })
    }

    /// `reentryFor`: what the form asked for, and the key it was sent with.
    pub fn reentry(&self) -> Option<Value> {
        let ((intent, family, _, is_bulk), key) = command(self.batch)?;
        let is_same = *family == self.family.name && *is_bulk == self.is_bulk;
        is_same.then(|| json!({ "intent": intent, "idempotencyKey": key }))
    }

    /// Whether a batch of this kind may have these targets.
    fn takes(&self, entries: &[Entry]) -> bool {
        let is_some = match self.is_bulk {
            true => self.family.is_of_many() && (1..=MOST_TARGETS).contains(&entries.len()),
            false => entries.len() == 1,
        };
        is_some && entries.iter().all(|entry| is_plain(&entry.target))
    }

    pub fn told(&self) -> Value {
        json!({ "batchId": self.batch, "mutationKind": self.family.name, "bulk": self.is_bulk })
    }
}

/// One target of a batch as it was last recorded.
#[derive(Clone, Debug, PartialEq)]
pub struct Entry {
    pub target: String,
    pub attempt: String,
    pub request: String,
    pub outcome: Outcome,
    pub version: i64,
    pub is_no_op: bool,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Outcome {
    Succeeded,
    Conflict,
    Error,
    Unknown,
    /// Nothing may be concluded, and nothing sent again.
    Ambiguous,
}

impl Outcome {
    /// One that is recorded.
    fn of(word: &str) -> Option<Self> {
        match word {
            "succeeded" => Some(Self::Succeeded),
            "conflict" => Some(Self::Conflict),
            "error" => Some(Self::Error),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }

    pub fn word(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Conflict => "conflict",
            Self::Error => "error",
            Self::Unknown => "unknown",
            Self::Ambiguous => "ambiguous",
        }
    }
}

impl Entry {
    /// Whether it is of this attempt and of what the attempt asks.
    pub fn is_of(&self, attempt: &Attempt) -> bool {
        attempt.hashes() == (self.attempt.as_str(), self.request.as_str())
    }

    fn stored(&self) -> Value {
        let mut stored = json!({
            "targetId": self.target,
            "attemptKeyFingerprint": self.attempt,
            "requestHash": self.request,
            "outcome": self.outcome.word(),
            "version": self.version,
        });
        if self.is_no_op {
            stored["noOp"] = true.into();
        }
        stored
    }

    /// `entrySchema`
    fn of(value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        let text = |name| value.get(name).and_then(Value::as_str).map(str::to_owned);
        let hash = |name| text(name).filter(|hash| is_hash(hash));
        let is_no_op = match value.get("noOp") {
            None => false,
            Some(Value::Bool(true)) => true,
            Some(_) => return None,
        };
        let version = value.get("version")?.as_f64()?;
        let is_whole = version.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&version);
        (is_whole && value.len() == 5 + usize::from(is_no_op)).then_some(Self {
            target: text("targetId").filter(|id| (1..=512).contains(&js::zod_length(id)))?,
            attempt: hash("attemptKeyFingerprint")?,
            request: hash("requestHash")?,
            outcome: Outcome::of(value.get("outcome")?.as_str()?)?,
            version: version as i64,
            is_no_op,
        })
    }
}

pub fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// What was recorded of a batch.
#[derive(Debug, Default, PartialEq)]
pub struct Vector {
    /// How many records there are. None is a batch nobody sent.
    pub version: i64,
    /// The last of each target, in the order the targets came in.
    pub entries: Vec<Entry>,
    pub preparation: Preparation,
}

/// Whether a form said what it would send before it sent it.
#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd)]
pub enum Preparation {
    #[default]
    None,
    /// It may have.
    Possible,
    Recorded,
}

/// Who says what is recorded.
#[derive(Clone, Copy, Debug)]
pub enum Says {
    /// The change itself.
    Direct,
    /// A form, before it sends the change.
    Prepared,
}

/// `readListingBatchVector`. None for a history no command writes.
fn vector(history: &History, account: &str, family: &str, key: &str) -> Option<Vector> {
    let mut entries: Vec<Entry> = Vec::new();
    let mut preparation = Preparation::None;
    let mut places: HashMap<String, usize> = HashMap::new();
    for (fact, origin) in history.facts.iter().zip(&history.origins) {
        let data = fact.payload.as_object()?;
        let origin_of = origin.metadata.get("listingBatchOrigin");
        let is_known = match origin_of {
            None => true,
            Some(origin) => origin == "prepared" || origin == "direct",
        };
        let is_of_batch = fact.kind == RECORDED
            && origin.account == account
            && data.len() == 4
            && data.get("schemaVersion")?.as_f64() == Some(1.0)
            && data.get("family")? == family
            && data.get("batchKeyFingerprint")? == key;
        let recorded = data.get("entries")?.as_array()?;
        if !is_known || !is_of_batch || !(1..=MOST_ENTRIES).contains(&recorded.len()) {
            return None;
        }
        // An unmarked first record in which nothing is decided may be a form's.
        let is_open = |entry: &Value| entry["outcome"] == "unknown";
        preparation = preparation.max(match origin_of {
            None if entries.is_empty() && recorded.iter().all(is_open) => Preparation::Possible,
            Some(origin) if origin == "prepared" => Preparation::Recorded,
            _ => Preparation::None,
        });
        for entry in recorded {
            let entry = Entry::of(entry)?;
            let Some(place) = places.get(&entry.target) else {
                places.insert(entry.target.clone(), entries.len());
                entries.push(entry);
                continue;
            };
            let prior = &mut entries[*place];
            // A target is settled once.
            let is_settled = prior.outcome != Outcome::Unknown && *prior != entry;
            if prior.attempt != entry.attempt || is_settled {
                return None;
            }
            *prior = entry;
        }
    }
    Some(Vector {
        version: history.facts.len() as i64,
        entries,
        preparation,
    })
}

/// What a target's own events say of the attempt.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Observed {
    Nothing,
    /// The events are not whole, or end before the one that counts.
    Incomplete,
    /// At this version.
    Committed(i64),
}

/// `createListingMutationLookup`, over one row of the statement. None for a row that is not one of it.
fn observed(
    row: &Map<String, Value>,
    account: &str,
    family: &Family,
    entry: &Entry,
) -> Option<Observed> {
    let count = |name| row.get(name)?.as_str()?.parse::<i64>().ok();
    if count("first")? != 1 || count("last")? != count("count")? {
        return Some(Observed::Incomplete);
    }
    let prefix = format!("mla_{}:", entry.attempt);
    let mut last = None;
    let mut is_done = false;
    for event in row.get("attempts")?.as_array()? {
        if !event["id"].as_str()?.starts_with(&prefix) {
            continue;
        }
        let attempt = &event["attempt"];
        let is_same = event["account"] == account
            && attempt["mutationKind"] == family.name
            && attempt["attemptKeyFingerprint"] == entry.attempt.as_str()
            && attempt["requestHash"] == entry.request.as_str();
        if !is_same {
            return Some(Observed::Nothing);
        }
        is_done |= family.terminal.contains(&event["kind"].as_str()?);
        last = Some(event["version"].as_i64()?);
    }
    Some(match last {
        None => Observed::Nothing,
        Some(version) if is_done => Observed::Committed(version),
        Some(_) => Observed::Incomplete,
    })
}

/// What a target came to, by what was recorded of it and by its own events.
fn outcome(entry: &Entry, observed: Observed) -> Outcome {
    let is_refused = matches!(entry.outcome, Outcome::Conflict | Outcome::Error);
    match (observed, entry.outcome) {
        (Observed::Nothing | Observed::Incomplete, refused) if is_refused && !entry.is_no_op => {
            refused
        }
        (Observed::Nothing, Outcome::Succeeded) if entry.is_no_op => Outcome::Succeeded,
        _ if entry.is_no_op => Outcome::Ambiguous,
        (Observed::Committed(version), Outcome::Succeeded) if version == entry.version => {
            Outcome::Succeeded
        }
        (Observed::Committed(_), Outcome::Unknown) => Outcome::Succeeded,
        (Observed::Nothing, Outcome::Unknown) => Outcome::Unknown,
        _ => Outcome::Ambiguous,
    }
}

/// `listingRecoveryResult`
pub fn told(reference: Option<&Reference<'_>>, items: &[(&str, Outcome)]) -> Value {
    let outcomes: HashSet<Outcome> = items.iter().map(|(_, outcome)| *outcome).collect();
    let is_ambiguous = outcomes.is_empty() || outcomes.contains(&Outcome::Ambiguous);
    let phase = match reference {
        None => "ambiguous",
        Some(_) if is_ambiguous => "ambiguous",
        Some(_) if outcomes.len() > 1 => "partial",
        Some(_) if outcomes.contains(&Outcome::Error) => "failed-safe",
        Some(_) if outcomes.contains(&Outcome::Unknown) => "confirming",
        Some(_) if outcomes.contains(&Outcome::Conflict) => "conflict",
        Some(_) => "succeeded",
    };
    let may_retry = phase != "ambiguous" && reference.is_some_and(|reference| reference.is_bulk);
    let retried = items
        .iter()
        .filter(|(_, outcome)| may_retry && *outcome == Outcome::Unknown);
    let listed = items
        .iter()
        .map(|(target, outcome)| json!({ "targetId": target, "outcome": outcome.word() }));
    let mut told = json!({
        "identity": reference.map(Reference::told),
        "phase": phase,
        "items": listed.collect::<Vec<_>>(),
        "retryTargetIds": retried.map(|(target, _)| *target).collect::<Vec<_>>(),
    });
    let reentry = reference
        .filter(|_| phase == "confirming")
        .and_then(Reference::reentry);
    if let Some(reentry) = reentry {
        told["reentry"] = reentry;
    }
    told
}

/// `GET /account/listings/batch/{batchId}`. Whatever keeps the batch from being read leaves it ambiguous.
pub async fn recovery(db: &Pool, account: &str, batch: &str, query: &Query) -> Answer {
    let Some(reference) = Reference::of(batch, query) else {
        return Answer::error(StatusCode::BAD_REQUEST, "invalid_attempt", REFUSED);
    };
    let vector = recorded(db, account, reference.family.name, batch).await;
    let vector = vector.ok().flatten().unwrap_or_default();
    Answer::ok(match recovered(db, account, &reference, &vector).await {
        Some(items) => told(Some(&reference), &items),
        None => told(None, &[]),
    })
}

/// `recoverListingBatch`: what each target of a batch came to. None for one that is not what its caller says.
pub async fn recovered<'a>(
    db: &Pool,
    account: &str,
    reference: &Reference<'_>,
    vector: &'a Vector,
) -> Option<Vec<(&'a str, Outcome)>> {
    let (entries, family) = (&vector.entries, reference.family);
    if reference.reentry().is_none() || !reference.takes(entries) {
        return None;
    }
    // Of the caller's own targets those whose attempt is this batch's.
    let is_own = |entry: &Entry| {
        let of = family.target();
        (of != "seller" || entry.target == account)
            && entry.attempt
                == fingerprint(account, family.name, of, &entry.target, reference.batch)
    };
    let own: Vec<&Entry> = entries.iter().filter(|entry| is_own(entry)).collect();
    let mut found = HashMap::new();
    for part in own.chunks(STREAMS) {
        looked(db, account, family, part, &mut found).await;
    }
    let items = entries.iter().map(|entry| {
        let target = entry.target.as_str();
        let observed = found.get(target).copied();
        (
            target,
            observed.map_or(Outcome::Ambiguous, |observed| outcome(entry, observed)),
        )
    });
    Some(items.collect())
}

/// `batchKeyFingerprint`, and the stream it names.
fn stream(account: &str, family: &str, batch: &str) -> (String, String) {
    let key = json!(["listing-batch", account, family, batch]);
    let key = sha256(&js::stringify(&key));
    let stream = format!("marketplace.listing-batch-v1-{key}");
    (key, stream)
}

/// `persistVector`: records what became of these targets, or that they are to be changed, on a batch as it was
/// read. Answers with its version then.
pub async fn record(
    db: &Pool,
    maker: &Maker,
    family: &Family,
    batch: &str,
    version: i64,
    says: Says,
    entries: &[Entry],
) -> Result<i64, Stop> {
    let (key, stream) = stream(maker.account(), family.name, batch);
    let origin = match says {
        Says::Direct => "direct",
        Says::Prepared => "prepared",
    };
    let facts = entries.chunks(MOST_ENTRIES).map(|entries| NewEvent {
        kind: RECORDED,
        payload: json!({
            "schemaVersion": 1,
            "family": family.name,
            "batchKeyFingerprint": key,
            "entries": entries.iter().map(Entry::stored).collect::<Vec<_>>(),
        }),
        metadata: json!({ "listingBatchOrigin": origin }),
    });
    let facts: Vec<_> = facts.collect();
    maker.put(db, &stream, version, &facts).await?;
    Ok(version + facts.len() as i64)
}

/// `readListingBatchVector`. None for a history no command writes.
pub async fn recorded(
    db: &Pool,
    account: &str,
    family: &str,
    batch: &str,
) -> Result<Option<Vector>, Failed> {
    let (key, stream) = stream(account, family, batch);
    let history = streams::whole(db, &stream, Some(MOST_FACTS)).await?;
    Ok(vector(&history, account, family, &key))
}

/// `assertPreparedListingAttempt`: a name that a form said beforehand what it would send under is of that
/// alone, whichever command it is sent with.
pub async fn bound(
    db: &Pool,
    account: &str,
    name: &Key,
    target: &str,
    attempt: &Attempt,
) -> Result<(), Trouble> {
    let Some(((_, family, ..), _)) = command(name.as_str()) else {
        return Ok(());
    };
    let recorded = recorded(db, account, family, name.as_str()).await;
    let Ok(Some(vector)) = recorded else {
        return Err(Trouble::HistoryIncomplete);
    };
    match vector.allows(family, target, attempt) {
        true => Ok(()),
        false => Err(Trouble::Reused),
    }
}

impl Vector {
    fn allows(&self, family: &str, target: &str, attempt: &Attempt) -> bool {
        let is_same = |entry: &Entry| attempt.kind() == family && entry.is_of(attempt);
        self.preparation == Preparation::None || self.of(target).is_some_and(is_same)
    }

    pub fn of(&self, target: &str) -> Option<&Entry> {
        self.entries.iter().find(|entry| entry.target == target)
    }
}

/// Puts what the events of these targets say into `found`. Events that cannot be read count as a
/// history that is not whole.
async fn looked<'a>(
    db: &Pool,
    account: &str,
    family: &Family,
    entries: &[&'a Entry],
    found: &mut HashMap<&'a str, Observed>,
) {
    let streams: Vec<String> = entries
        .iter()
        .map(|entry| family.stream(&entry.target))
        .collect();
    let names: Vec<&str> = streams.iter().map(String::as_str).collect();
    let read = rows::all(db, ATTEMPTS, &[Bind::Texts(&names)]).await;
    for (entry, stream) in entries.iter().zip(&streams) {
        let observed = match &read {
            Err(_) => Observed::Incomplete,
            Ok(rows) => {
                let mut rows = rows.iter();
                match rows.find(|row| row.get("stream_id").and_then(Value::as_str) == Some(stream))
                {
                    None => Observed::Nothing,
                    Some(row) => {
                        observed(row, account, family, entry).unwrap_or(Observed::Incomplete)
                    }
                }
            }
        };
        found.insert(&entry.target, observed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{listing::tests::facts, streams::Origin};

    const KEY: &str = "0123456789abcdefghijkl";

    fn asked(batch: &str, query: &str) -> Option<(String, bool)> {
        let query = Query::parse(Some(query));
        let reference = Reference::of(batch, &query)?;
        Some((reference.family.name.to_owned(), reference.is_bulk))
    }

    #[test]
    fn a_batch_is_named_in_full() {
        let batch = format!("{KEY}_bulk-pause-listings");
        assert_eq!(
            asked(&batch, "family=listing.pause&bulk=true"),
            Some(("listing.pause".into(), true))
        );
        for (batch, query) in [
            (batch.as_str(), ""),
            (&batch, "family=listing.pause"),
            (&batch, "family=listing.pause&bulk=1"),
            (&batch, "family=listing.create&bulk=false"),
            (&KEY[1..], "family=listing.pause&bulk=true"),
            ("0123456789abcdefghijk.", "family=listing.pause&bulk=true"),
            (&"a".repeat(129), "family=listing.pause&bulk=true"),
        ] {
            assert_eq!(asked(batch, query), None, "{batch} {query}");
        }
    }

    #[test]
    fn a_key_says_what_it_was_sent_for() {
        let reentry = |batch: &str, name: &str, is_bulk| {
            let family = FAMILIES.iter().find(|family| family.name == name).unwrap();
            Reference {
                batch,
                family,
                is_bulk,
            }
            .reentry()
        };
        let batch = format!("{KEY}_pauseListing");
        let told = json!({ "intent": "pause", "idempotencyKey": KEY });
        assert_eq!(reentry(&batch, "listing.pause", false), Some(told));
        assert_eq!(reentry(&batch, "listing.pause", true), None);
        assert_eq!(reentry(&batch, "listing.publish", false), None);
        assert_eq!(reentry(&format!("{KEY}_"), "listing.pause", false), None);
        assert_eq!(reentry("short_pauseListing", "listing.pause", false), None);
        assert_eq!(reentry(KEY, "listing.pause", false), None);
    }

    fn entry(target: &str, outcome: &str, version: i64) -> Value {
        json!({
            "targetId": target,
            "attemptKeyFingerprint": "a".repeat(64),
            "requestHash": "b".repeat(64),
            "outcome": outcome,
            "version": version,
        })
    }

    fn batch(records: &[(Value, Value)]) -> Option<Vector> {
        let mut facts = facts(
            &records
                .iter()
                .map(|(data, _)| ("recorded", data.clone()))
                .collect::<Vec<_>>(),
        );
        for fact in &mut facts {
            fact.kind = RECORDED.into();
        }
        let origins = records.iter().map(|(_, metadata)| Origin {
            account: "acc_1".into(),
            user: "usr_1".into(),
            metadata: metadata.clone(),
        });
        let origins = origins.collect();
        vector(
            &History { facts, origins },
            "acc_1",
            "listing.pause",
            &"c".repeat(64),
        )
    }

    fn fact(entries: Value) -> Value {
        json!({
            "schemaVersion": 1,
            "family": "listing.pause",
            "batchKeyFingerprint": "c".repeat(64),
            "entries": entries,
        })
    }

    #[test]
    fn a_target_is_settled_once() {
        let first = fact(json!([
            entry("lst_1", "unknown", 0),
            entry("lst_2", "unknown", 0)
        ]));
        let settled = fact(json!([entry("lst_1", "succeeded", 4)]));
        let again = [
            (first.clone(), json!({ "listingBatchOrigin": "prepared" })),
            (settled.clone(), json!({ "listingBatchOrigin": "direct" })),
            (settled.clone(), json!({})),
        ];
        let read = batch(&again).unwrap();
        let read = read
            .entries
            .iter()
            .map(|entry| (entry.target.as_str(), entry.outcome, entry.version));
        assert_eq!(
            read.collect::<Vec<_>>(),
            [
                ("lst_1", Outcome::Succeeded, 4),
                ("lst_2", Outcome::Unknown, 0)
            ]
        );
        assert_eq!(batch(&[]), Some(Vector::default()));
        let other = fact(json!([entry("lst_1", "error", 4)]));
        assert_eq!(
            batch(&[(settled.clone(), json!({})), (other, json!({}))]),
            None
        );
        let mut moved = entry("lst_1", "unknown", 0);
        moved["attemptKeyFingerprint"] = "d".repeat(64).into();
        assert_eq!(
            batch(&[(first, json!({})), (fact(json!([moved])), json!({}))]),
            None
        );
        assert_eq!(
            batch(&[(settled, json!({ "listingBatchOrigin": "elsewhere" }))]),
            None
        );
    }

    #[test]
    fn a_name_a_form_prepared_is_of_what_it_was_prepared_for() {
        let name = Key::given(&format!("{KEY}_bulk-pause-listings")).unwrap();
        let attempt = Attempt::pause("acc_1", &name, "lst_1").unwrap();
        let metadata = &attempt.metadata()["marketplaceAttempt"];
        let mut own = entry("lst_1", "unknown", 0);
        own["attemptKeyFingerprint"] = metadata["attemptKeyFingerprint"].clone();
        own["requestHash"] = metadata["requestHash"].clone();
        let with = |name: &str, value: Value| {
            let mut entry = own.clone();
            entry[name] = value;
            entry
        };
        let (form, direct) = (
            json!({ "listingBatchOrigin": "prepared" }),
            json!({ "listingBatchOrigin": "direct" }),
        );
        let unmarked = json!({});
        for (n, (entries, origin, is_allowed)) in [
            (json!([own]), &form, true),
            (json!([own]), &unmarked, true),
            (
                json!([with("requestHash", json!("d".repeat(64)))]),
                &form,
                false,
            ),
            (
                json!([with("requestHash", json!("d".repeat(64)))]),
                &unmarked,
                false,
            ),
            (
                json!([with("requestHash", json!("d".repeat(64)))]),
                &direct,
                true,
            ),
            (
                json!([with("attemptKeyFingerprint", json!("d".repeat(64)))]),
                &form,
                false,
            ),
            (json!([with("targetId", json!("lst_2"))]), &form, false),
            (json!([with("targetId", json!("lst_2"))]), &direct, true),
            // What was decided at once was not prepared.
            (json!([entry("lst_2", "error", 0)]), &unmarked, true),
            (json!([entry("lst_2", "error", 0)]), &form, false),
        ]
        .into_iter()
        .enumerate()
        {
            let read = batch(&[(fact(entries), origin.clone())]).unwrap();
            assert_eq!(
                read.allows("listing.pause", "lst_1", &attempt),
                is_allowed,
                "{n}"
            );
        }
        let read = batch(&[(fact(json!([own])), form)]).unwrap();
        assert!(!read.allows("listing.withdraw", "lst_1", &attempt));
        // One prepared later is prepared too, and one that comes later unmarked is not.
        let decided = fact(json!([entry("lst_2", "error", 0)]));
        for (later, is_allowed) in [
            (json!({ "listingBatchOrigin": "prepared" }), false),
            (json!({}), true),
        ] {
            let open = fact(json!([entry("lst_3", "unknown", 0)]));
            let read = batch(&[(decided.clone(), direct.clone()), (open, later)]).unwrap();
            assert_eq!(read.allows("listing.pause", "lst_1", &attempt), is_allowed);
        }
    }

    #[test]
    fn a_record_no_command_writes_is_not_read() {
        let good = entry("lst_1", "succeeded", 4);
        let with = |name: &str, value: Value| {
            let mut entry = good.clone();
            entry[name] = value;
            fact(json!([entry]))
        };
        let mut wider = fact(json!([good]));
        wider["note"] = "a".into();
        let mut foreign = fact(json!([good]));
        foreign["family"] = "listing.withdraw".into();
        for refused in [
            with("noOp", json!(false)),
            with("version", json!(-1)),
            with("version", json!(1.5)),
            with("version", json!("4")),
            with("outcome", json!("ambiguous")),
            with("requestHash", json!("B".repeat(64))),
            with("targetId", json!("")),
            with("note", json!("a")),
            fact(json!([])),
            fact(json!(vec![good.clone(); 201])),
            wider,
            foreign,
        ] {
            assert_eq!(batch(&[(refused, json!({}))]), None);
        }
        assert!(
            batch(&[(with("noOp", json!(true)), json!({}))])
                .unwrap()
                .entries[0]
                .is_no_op
        );
    }

    #[test]
    fn a_target_comes_to_what_its_events_say() {
        use Observed::{Committed, Incomplete, Nothing};
        for (recorded, is_no_op, observed, comes_to) in [
            ("succeeded", false, Committed(4), "succeeded"),
            ("succeeded", false, Committed(5), "ambiguous"),
            ("succeeded", false, Nothing, "ambiguous"),
            ("succeeded", false, Incomplete, "ambiguous"),
            ("succeeded", true, Nothing, "succeeded"),
            ("succeeded", true, Committed(4), "ambiguous"),
            ("succeeded", true, Incomplete, "ambiguous"),
            ("conflict", false, Nothing, "conflict"),
            ("conflict", false, Incomplete, "conflict"),
            ("conflict", false, Committed(4), "ambiguous"),
            ("error", false, Nothing, "error"),
            ("error", true, Nothing, "ambiguous"),
            ("unknown", false, Nothing, "unknown"),
            ("unknown", false, Committed(9), "succeeded"),
            ("unknown", false, Incomplete, "ambiguous"),
            ("unknown", true, Nothing, "ambiguous"),
        ] {
            let mut entry = Entry::of(&entry("lst_1", recorded, 4)).unwrap();
            entry.is_no_op = is_no_op;
            let told = outcome(&entry, observed).word();
            assert_eq!(told, comes_to, "{recorded} {is_no_op} {observed:?}");
        }
    }

    #[test]
    fn an_attempt_counts_with_all_its_events_and_the_one_that_ends_it() {
        let recorded = Entry::of(&entry("lst_1", "unknown", 0)).unwrap();
        let pause = &FAMILIES[4];
        let event = |version: i64, kind: &str| {
            json!({
                "version": version,
                "kind": format!("marketplace.listing.{kind}"),
                "id": format!("mla_{}:{version}", "a".repeat(64)),
                "account": "acc_1",
                "attempt": {
                    "schemaVersion": 1,
                    "mutationKind": "listing.pause",
                    "attemptKeyFingerprint": "a".repeat(64),
                    "requestHash": "b".repeat(64),
                },
            })
        };
        let looked = |count: &str, attempts: Value| {
            let row = json!({ "stream_id": "s", "count": count, "first": "1", "last": "5", "attempts": attempts });
            observed(row.as_object().unwrap(), "acc_1", pause, &recorded).unwrap()
        };
        let done = json!([event(3, "photo-removed"), event(4, "paused")]);
        assert_eq!(looked("5", done.clone()), Observed::Committed(4));
        assert_eq!(looked("4", done.clone()), Observed::Incomplete);
        assert_eq!(looked("5", json!([])), Observed::Nothing);
        assert_eq!(
            looked("5", json!([event(3, "photo-removed")])),
            Observed::Incomplete
        );
        for (pointer, value) in [
            ("/0/account", json!("acc_2")),
            ("/1/attempt/requestHash", json!("c".repeat(64))),
            ("/1/attempt/mutationKind", json!("listing.withdraw")),
            ("/0/attempt", Value::Null),
        ] {
            let mut other = done.clone();
            *other.pointer_mut(pointer).unwrap() = value;
            assert_eq!(looked("5", other), Observed::Nothing, "{pointer}");
        }
        let mut elsewhere = done;
        elsewhere[0]["id"] = "mla_other:0".into();
        elsewhere[1]["id"] = "mla_other:1".into();
        assert_eq!(looked("5", elsewhere), Observed::Nothing);
    }

    #[test]
    fn a_batch_is_told_by_what_its_targets_came_to() {
        let batch = format!("{KEY}_bulk-pause-listings");
        let query = Query::parse(Some("family=listing.pause&bulk=true"));
        let reference = Reference::of(&batch, &query).unwrap();
        use Outcome::{Ambiguous, Conflict, Error, Succeeded, Unknown};
        for (outcomes, phase, retried) in [
            (vec![Succeeded], "succeeded", 0),
            (vec![Conflict, Conflict], "conflict", 0),
            (vec![Error], "failed-safe", 0),
            (vec![Unknown, Unknown], "confirming", 2),
            (vec![Succeeded, Unknown], "partial", 1),
            (vec![Unknown, Ambiguous], "ambiguous", 0),
            (vec![], "ambiguous", 0),
        ] {
            let items: Vec<(&str, Outcome)> =
                outcomes.iter().map(|outcome| ("lst_1", *outcome)).collect();
            let told = told(Some(&reference), &items);
            assert_eq!(told["phase"], phase);
            assert_eq!(
                told["retryTargetIds"].as_array().unwrap().len(),
                retried,
                "{phase}"
            );
            assert_eq!(told.get("reentry").is_some(), phase == "confirming");
        }
        assert_eq!(
            js::stringify(&told(None, &[])),
            r#"{"identity":null,"phase":"ambiguous","items":[],"retryTargetIds":[]}"#
        );
        assert_eq!(
            js::stringify(&told(Some(&reference), &[("lst_1", Unknown)])),
            format!(
                r#"{{"identity":{{"batchId":"{batch}","mutationKind":"listing.pause","bulk":true}},"phase":"confirming","items":[{{"targetId":"lst_1","outcome":"unknown"}}],"retryTargetIds":["lst_1"],"reentry":{{"intent":"bulk-pause-listings","idempotencyKey":"{KEY}"}}}}"#
            )
        );
    }

    #[test]
    fn many_listings_are_only_paused_or_withdrawn_together() {
        let entries = |count: usize| vec![Entry::of(&entry("lst_1", "unknown", 0)).unwrap(); count];
        for (name, is_bulk, count, is_taken) in [
            ("listing.pause", true, 1, true),
            ("listing.withdraw", true, 500, true),
            ("listing.withdraw", true, 501, false),
            ("listing.publish", true, 1, false),
            ("listing.publish", false, 1, true),
            ("listing.publish", false, 2, false),
            ("listing.pause", true, 0, false),
        ] {
            let query = Query::parse(Some(&format!("family={name}&bulk={is_bulk}")));
            let reference = Reference::of(KEY, &query).unwrap();
            assert_eq!(reference.takes(&entries(count)), is_taken, "{name} {count}");
        }
        let query = Query::parse(Some("family=listing.publish&bulk=false"));
        let mut strange = entries(1);
        strange[0].target = "lst 1".into();
        assert!(!Reference::of(KEY, &query).unwrap().takes(&strange));
    }
}

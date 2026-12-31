//! What a batch of prices recorded of its listings (`listing-batch.ts`), by which
//! a later send of it answers for each one that is decided, and how fast one goes.
use crate::{Decision, Key, attempt::Attempt, hash};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashMap;

pub(crate) const RECORDED: &str = "marketplace.listing-batch.recorded";
const FAMILY: &str = "listing.update-price";
/// `MAX_LISTING_BATCH_FACTS`: a batch with more is not read in part.
pub(crate) const MOST: usize = 1_000;
/// `MAX_LISTING_BATCH_FACT_ENTRIES`.
const ENTRIES: usize = 200;
const CHANGED: &str = "The batch already recorded a different request for this target.";

/// The policy that says how fast a batch goes.
pub const POLICY: &str = "marketplace.listing-bulk-price-update";
/// `MARKETPLACE_LISTING_BULK_PRICE_UPDATE_LAUNCH_POLICY_VALUE`: how many prices go
/// without a break, and how many milliseconds a break has, where no policy says so.
pub const PACE: (usize, u64) = (50, 25);

/// The pace a policy sets, or `None` for one that cannot be read.
pub fn pace(policy: &Value) -> Option<(usize, u64)> {
    let dial = |name: &str, least: i64, most: i64| {
        let count = whole(&policy[name]);
        count.filter(|count| (least..=most).contains(count))
    };
    let size = usize::try_from(dial("chunkSize", 1, 500)?).ok()?;
    let pause = u64::try_from(dial("yieldIntervalMs", 0, 60_000)?).ok()?;
    Some((size, pause))
}

/// A whole number an operator wrote, as a number or as its digits.
fn whole(value: &Value) -> Option<i64> {
    match value {
        Value::String(text) => text.trim().parse().ok(),
        value => {
            let number = value.as_f64()?;
            (number.fract() == 0.0 && number.abs() < 1e15).then_some(number as i64)
        }
    }
}

/// A seller's batch of prices.
pub(crate) struct Batch {
    account: String,
    fingerprint: String,
}

/// An event of a batch's stream, as it is stored.
pub(crate) struct Recorded {
    pub version: i64,
    pub kind: String,
    pub account: String,
    pub payload: Value,
    pub metadata: Value,
}

/// What became of one listing's price.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
    attempt: String,
    request: String,
    outcome: String,
    version: i64,
    no_op: bool,
}

/// `ListingBatchVector`.
#[derive(Debug, Default)]
pub(crate) struct Vector {
    pub version: i64,
    entries: HashMap<String, Entry>,
}

impl Batch {
    pub fn new(account: &str, id: &Key) -> Self {
        let bound = json!(["listing-batch", account, FAMILY, id.as_str()]);
        Self {
            account: account.to_owned(),
            fingerprint: hash(&js::stringify(&bound)),
        }
    }

    pub fn stream(&self) -> String {
        format!("marketplace.listing-batch-v1-{}", self.fingerprint)
    }

    /// The metadata of what the batch records itself, and not a browser's recovery
    /// before it.
    pub fn metadata() -> Value {
        json!({ "listingBatchOrigin": "direct" })
    }

    /// `readListingBatchVector`. `None` for a history no batch of prices leaves.
    pub fn read(&self, history: &[Recorded]) -> Option<Vector> {
        if history.len() > MOST {
            return None;
        }
        let mut vector = Vector::default();
        for event in history {
            let fact = &event.payload;
            let own = event.version == vector.version + 1
                && event.kind == RECORDED
                && event.account == self.account
                && event.metadata["listingBatchOrigin"] == "direct"
                && members(
                    fact,
                    &["schemaVersion", "family", "batchKeyFingerprint", "entries"],
                )
                && fact["schemaVersion"].as_f64() == Some(1.0)
                && fact["family"] == FAMILY
                && fact["batchKeyFingerprint"] == self.fingerprint.as_str();
            let entries = fact["entries"].as_array().filter(|_| own)?;
            if !(1..=ENTRIES).contains(&entries.len()) {
                return None;
            }
            for entry in entries {
                let (listing, entry) = Entry::read(entry)?;
                if let Some(prior) = vector.entries.get(listing)
                    && (prior.attempt != entry.attempt || (prior.settled() && *prior != entry))
                {
                    return None;
                }
                vector.entries.insert(listing.to_owned(), entry);
            }
            vector.version = event.version;
        }
        Some(vector)
    }

    /// The payloads that record `entries`, as many as they need.
    pub fn facts(&self, entries: &[Value]) -> Vec<Value> {
        let fact = |entries: &[Value]| {
            json!({
                "schemaVersion": 1,
                "family": FAMILY,
                "batchKeyFingerprint": self.fingerprint,
                "entries": entries,
            })
        };
        entries.chunks(ENTRIES).map(fact).collect()
    }
}

impl Vector {
    /// What an earlier send recorded of the listing. `None` where it is still to be
    /// decided.
    pub fn decided(&self, listing: &str, attempt: &Attempt) -> Option<Decision> {
        let entry = self.entries.get(listing)?;
        if entry.attempt != attempt.fingerprint || entry.request != attempt.request {
            return Some(Decision::Conflict(CHANGED.into()));
        }
        let words = || {
            format!(
                "The batch already recorded this target as {}.",
                entry.outcome
            )
        };
        match entry.outcome.as_str() {
            "succeeded" => Some(Decision::Succeeded {
                version: entry.version,
                no_op: entry.no_op,
            }),
            "conflict" => Some(Decision::Conflict(words())),
            "error" => Some(Decision::Refused(words())),
            _ => None,
        }
    }

    /// The entry that records a decision, unless it is recorded already.
    pub fn entry(&self, listing: &str, attempt: &Attempt, decision: &Decision) -> Option<Value> {
        let entry = Entry::of(attempt, decision);
        if self.entries.get(listing) == Some(&entry) {
            return None;
        }
        let mut stored = json!({
            "targetId": listing,
            "attemptKeyFingerprint": entry.attempt,
            "requestHash": entry.request,
            "outcome": entry.outcome,
            "version": entry.version,
        });
        if entry.no_op {
            stored["noOp"] = true.into();
        }
        Some(stored)
    }
}

impl Entry {
    fn of(attempt: &Attempt, decision: &Decision) -> Self {
        let (outcome, version, no_op) = match decision {
            Decision::Succeeded { version, no_op } => ("succeeded", *version, *no_op),
            Decision::Conflict(_) => ("conflict", 0, false),
            Decision::Refused(_) => ("error", 0, false),
            Decision::Unknown => ("unknown", 0, false),
        };
        Self {
            attempt: attempt.fingerprint.clone(),
            request: attempt.request.clone(),
            outcome: outcome.into(),
            version,
            no_op,
        }
    }

    /// `entrySchema`.
    fn read(stored: &Value) -> Option<(&str, Self)> {
        let known = [
            "targetId",
            "attemptKeyFingerprint",
            "requestHash",
            "outcome",
            "version",
            "noOp",
        ];
        let text = |name: &str| stored[name].as_str();
        let digest = |name: &str| {
            let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
            text(name).filter(|text| text.len() == 64 && text.bytes().all(hex))
        };
        let listing = text("targetId").filter(|id| (1..=512).contains(&js::zod_length(id)))?;
        let outcomes = ["succeeded", "conflict", "error", "unknown"];
        let outcome = text("outcome").filter(|outcome| outcomes.contains(outcome))?;
        let version = stored["version"].as_i64();
        let version = version.filter(|version| (0..=9_007_199_254_740_991).contains(version))?;
        let no_op = stored.get("noOp");
        if !members(stored, &known) || no_op.is_some_and(|no_op| *no_op != true) {
            return None;
        }
        let entry = Self {
            attempt: digest("attemptKeyFingerprint")?.to_owned(),
            request: digest("requestHash")?.to_owned(),
            outcome: outcome.to_owned(),
            version,
            no_op: no_op.is_some(),
        };
        Some((listing, entry))
    }

    fn settled(&self) -> bool {
        self.outcome != "unknown"
    }
}

/// Whether an object has no member but the `known` ones.
fn members(of: &Value, known: &[&str]) -> bool {
    let members = of.as_object();
    members.is_some_and(|members| members.keys().all(|name| known.contains(&name.as_str())))
}

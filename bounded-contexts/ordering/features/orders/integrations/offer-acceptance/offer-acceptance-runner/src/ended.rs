//! `buildUnfinishedOfferBatchReactionHandlers`: what the end of a Sell List
//! sale does with the batch of offers it accepted only in part. The seller's
//! batches of that id are marked ended with the number of offers the sale
//! accepted, and each is ordered if that many of it are here. An acceptance
//! that arrives later reads the mark.
use crate::{Stop, batch_size, text};
use chase_sets_projection_runner::Fact;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const CONFIRMED: &str = "checkout.sell-list.checkout-confirmed";
/// The seller's recorded offers under a batch id, those in another currency
/// among them.
pub const RECORDED_SQL: &str =
    "SELECT offer_id, acceptance_batch_size, price_currency_code = 'USD' AS orderable
     FROM ordering_offer_acceptance_inputs
     WHERE acceptance_batch_id = $1
       AND seller_account_id = $2
     ORDER BY offer_id ASC";
/// Marks the seller's batches of an id ended once, by `ended_key`. No row for
/// those that already are.
pub const END_SQL: &str =
    "INSERT INTO ordering_ended_offer_batches (acceptance_batch_id, offer_count, ended_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (acceptance_batch_id) DO NOTHING
     RETURNING acceptance_batch_id";

/// One outcome of the sale that names a batch it did not finish.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct End {
    pub batch: String,
    pub seller: String,
    /// The offers the sale accepted, as the fact lists them.
    pub offers: Vec<String>,
}

/// An offer of the seller under the batch's id that is already recorded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Recorded {
    pub offer: String,
    pub size: Option<i32>,
    /// Only an offer in dollars is ever ordered.
    pub orderable: bool,
}

/// How the seller's batches of an id end.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ending {
    /// How many offers are enough to order one of them.
    pub count: usize,
    /// The sizes of those that hold that many already and were not whole, in
    /// the order of their first offer ids: ending them orders them.
    pub complete: Vec<i32>,
}

impl End {
    /// `None` when a batch that is whole holds an offer of the sale: its last
    /// acceptance ordered it.
    pub fn ending(&self, recorded: &[Recorded]) -> Option<Ending> {
        let mut here: HashMap<i32, usize> = HashMap::new();
        let mut sizes = Vec::new();
        for offer in recorded.iter().filter(|offer| offer.orderable) {
            let size = batch_size(offer.size);
            let count = here.entry(size).or_insert(0);
            if *count == 0 {
                sizes.push(size);
            }
            *count += 1;
        }
        let whole = |size: i32| here[&size] as i64 >= i64::from(size);
        let mut sold: HashSet<&str> = self.offers.iter().map(String::as_str).collect();
        if recorded.iter().any(|offer| {
            offer.orderable && whole(batch_size(offer.size)) && sold.contains(offer.offer.as_str())
        }) {
            return None;
        }
        for offer in recorded.iter().filter(|offer| !offer.orderable) {
            sold.remove(offer.offer.as_str());
        }
        let count = sold.len();
        sizes.retain(|&size| !whole(size) && here[&size] >= count);
        Some(Ending {
            count,
            complete: sizes,
        })
    }
}

/// The batches a stored fact ends, in the order the incumbent handles them. It
/// throws only when it reaches an outcome it cannot read, so each is a result
/// of its own. Empty for another type.
pub fn ends(row: &Fact) -> Result<Vec<Result<End, Stop>>, Stop> {
    if row.kind != CONFIRMED {
        return Ok(Vec::new());
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // `data.handoffSummary?.lineOutcomes ?? []`. A summary that is no object
    // has no such member either.
    let outcomes = data
        .get("handoffSummary")
        .and_then(|summary| summary.get("lineOutcomes"));
    match outcomes {
        // A string's characters name no batch.
        None | Some(Value::Null | Value::String(_)) => Ok(Vec::new()),
        Some(Value::Array(outcomes)) => {
            let seller = text(data, "sellerAccountId");
            let ends = outcomes.iter().filter_map(|outcome| end(outcome, &seller));
            Ok(ends.collect())
        }
        Some(_) => Err(Stop::Poison),
    }
}

fn end(outcome: &Value, seller: &Result<String, Stop>) -> Option<Result<End, Stop>> {
    if outcome.is_null() {
        // Destructuring null throws.
        return Some(Err(Stop::Poison));
    }
    let references = outcome.get("references")?;
    let batch = match references.get("unfinishedOfferBatchId")? {
        Value::Null | Value::Bool(false) => return None,
        Value::Number(id) if id.as_f64() == Some(0.0) => return None,
        Value::String(id) if id.is_empty() => return None,
        id => id.as_str().ok_or(Stop::Shape),
    };
    let offers = match references.get("offerIds")? {
        Value::Null => return None,
        Value::Array(offers) if offers.is_empty() => return None,
        Value::String(offers) if offers.is_empty() => return None,
        Value::Array(offers) => offers
            .iter()
            .map(|offer| offer.as_str().map(str::to_owned).ok_or(Stop::Shape))
            .collect(),
        _ => Err(Stop::Shape),
    };
    Some(batch.and_then(|batch| {
        Ok(End {
            batch: batch.to_owned(),
            seller: seller.clone()?,
            offers: offers?,
        })
    }))
}

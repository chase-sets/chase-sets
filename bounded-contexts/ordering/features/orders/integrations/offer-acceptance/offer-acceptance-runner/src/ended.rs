//! `buildUnfinishedOfferBatchReactionHandlers`: what the end of a Sell List
//! sale does with the batch of offers it accepted only in part. The batch is
//! marked ended with the number of offers the sale accepted, and ordered if
//! that many are here. An acceptance that arrives later reads the mark.
use crate::Stop;
use chase_sets_projection_runner::Fact;
use serde_json::Value;
use std::collections::HashSet;

pub const CONFIRMED: &str = "checkout.sell-list.checkout-confirmed";
/// Every recorded offer of a batch, those in another currency among them.
pub const RECORDED_SQL: &str =
    "SELECT offer_id, acceptance_batch_size, price_currency_code = 'USD' AS orderable
     FROM ordering_offer_acceptance_inputs
     WHERE acceptance_batch_id = $1";
/// Marks a batch ended once. No row for a batch that already is.
pub const END_SQL: &str =
    "INSERT INTO ordering_ended_offer_batches (acceptance_batch_id, offer_count, ended_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (acceptance_batch_id) DO NOTHING
     RETURNING acceptance_batch_id";

/// One outcome of the sale that names a batch it did not finish.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct End {
    pub batch: String,
    /// The offers the sale accepted, as the fact lists them.
    pub offers: Vec<String>,
}

/// An offer of the batch that is already recorded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Recorded {
    pub offer: String,
    pub size: Option<i32>,
    /// Only an offer in dollars is ever ordered.
    pub orderable: bool,
}

/// How a batch ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ending {
    /// How many offers it is ordered with.
    pub count: usize,
    /// Whether that many are here, so that ending it orders it.
    pub complete: bool,
}

impl End {
    /// `None` for a batch that is whole: its last acceptance orders it.
    pub fn ending(&self, recorded: &[Recorded]) -> Option<Ending> {
        let here = recorded.iter().filter(|offer| offer.orderable).count();
        let whole = |size: Option<i32>| i64::from(size.unwrap_or(0)) <= here as i64;
        if recorded.iter().any(|o| o.orderable && whole(o.size)) {
            return None;
        }
        let other: HashSet<&str> = recorded
            .iter()
            .filter(|offer| !offer.orderable)
            .map(|offer| offer.offer.as_str())
            .collect();
        let named: HashSet<&str> = self.offers.iter().map(String::as_str).collect();
        let count = named.difference(&other).count();
        Some(Ending {
            count,
            complete: here > 0 && here >= count,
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
        Some(Value::Array(outcomes)) => Ok(outcomes.iter().filter_map(end).collect()),
        Some(_) => Err(Stop::Poison),
    }
}

fn end(outcome: &Value) -> Option<Result<End, Stop>> {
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
            offers: offers?,
        })
    }))
}

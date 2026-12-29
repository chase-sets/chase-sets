//! Moving a seller's listings into eBay's Inventory API, which cannot be undone
//! (`migrateEbayListings`).
use crate::{
    Refusal,
    offers::{count, identifier, numbers},
};
use chase_sets_channels_ebay::{Ebay, Listings};
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// The most listings eBay takes in one request.
const TOGETHER: usize = 5;

/// What became of the listings a seller chose.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Outcome {
    pub moved: Vec<String>,
    /// Each with eBay's own number for why, when it gave one.
    pub refused: Vec<(String, Option<usize>)>,
}

/// Moves the listings, five to a request. A refused request changed nothing, unless it
/// answers for each listing. After anything else that does not account for every listing,
/// some may have moved: it is never repeated, and the next check shows which.
pub async fn migrate(ebay: &Ebay, token: &str, listings: &[String]) -> Result<Outcome, Refusal> {
    let mut outcome = Outcome::default();
    let mut left = listings;
    while !left.is_empty() {
        let (batch, rest) = left.split_at(left.len().min(TOGETHER));
        let requests: Vec<_> = batch.iter().map(|id| json!({ "listingId": id })).collect();
        let asked = json!({ "requests": requests }).to_string();
        let answer = ebay.listings(Listings::Move, token, asked).await;
        let (status, body) = answer.ok_or(Refusal::AdoptionUncertain)?;
        match status {
            // Asked too much before anything moved: the rest is the seller's to try again.
            429 => {
                let refused = left.iter().map(|id| (id.clone(), None));
                outcome.refused.extend(refused);
                break;
            }
            400..=499 if body.get("responses").is_none() => {
                let why = numbers(&body).next();
                outcome
                    .refused
                    .extend(batch.iter().map(|id| (id.clone(), why)));
            }
            200..=299 | 400..=499 => {
                let succeeded = status < 300;
                let said = answered(&body, succeeded, batch, &mut outcome);
                said.ok_or(Refusal::AdoptionUncertain)?;
            }
            _ => return Err(Refusal::AdoptionUncertain),
        }
        left = rest;
    }
    Ok(outcome)
}

/// Adds what an answer says of each listing. None where it does not say it of every one.
fn answered(body: &Value, succeeded: bool, batch: &[String], outcome: &mut Outcome) -> Option<()> {
    let rows = body.get("responses")?.as_array()?;
    let mut seen = HashSet::new();
    if rows.len() != batch.len() {
        return None;
    }
    for entry in rows {
        let row = entry.as_object()?;
        let listing = match (row.get("listingId"), batch) {
            // One listing was asked about, so an answer without its number is about that one.
            (None, [only]) => only.clone(),
            (said, _) => identifier(said?, 64)?,
        };
        if !batch.contains(&listing) || !seen.insert(listing.clone()) {
            return None;
        }
        if moved(row, succeeded)? {
            outcome.moved.push(listing);
        } else {
            outcome.refused.push((listing, numbers(entry).next()));
        }
    }
    Some(())
}

/// Whether one listing's part of an answer says that it moved, or that eBay refused it. None
/// where it says neither (`moveOutcome`). eBay gives a listing an offer id only when it moved.
fn moved(row: &Map<String, Value>, succeeded: bool) -> Option<bool> {
    let items = row.get("inventoryItems").and_then(Value::as_array);
    let mut items = items.into_iter().flatten();
    let offered = items.any(|item| {
        let id = item.get("offerId");
        id.is_some_and(|id| identifier(id, 64).is_some())
    });
    let status = row.get("statusCode");
    let within = |least, most| {
        let status = status.and_then(count);
        status.is_some_and(|status| (least..most).contains(&status))
    };
    if offered {
        (within(200, 300) || (status.is_none() && succeeded)).then_some(true)
    } else {
        within(400, 500).then_some(false)
    }
}

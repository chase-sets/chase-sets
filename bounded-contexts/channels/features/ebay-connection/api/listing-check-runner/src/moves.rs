//! Moving a seller's listings into eBay's Inventory API, which cannot be undone
//! (`migrateEbayListings`).
use crate::{
    Refusal,
    offers::{count, text},
};
use chase_sets_channels_ebay::{Ebay, Listings};
use serde_json::{Value, json};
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

/// Moves the listings, five to a request. A refused request changed nothing. After
/// anything else that does not account for every listing, some may have moved: it is never
/// repeated, and the next check shows which.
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
            400..=499 => {
                let why = error(body.get("errors"));
                outcome
                    .refused
                    .extend(batch.iter().map(|id| (id.clone(), why)));
            }
            200 | 207 => answered(&body, batch, &mut outcome).ok_or(Refusal::AdoptionUncertain)?,
            _ => return Err(Refusal::AdoptionUncertain),
        }
        left = rest;
    }
    Ok(outcome)
}

/// Adds what an answer says of each listing. None where it does not say it of every one.
fn answered(body: &Value, batch: &[String], outcome: &mut Outcome) -> Option<()> {
    let rows = body.get("responses")?.as_array()?;
    let mut seen = HashSet::new();
    if rows.len() != batch.len() {
        return None;
    }
    for row in rows {
        let row = row.as_object()?;
        let listing = text(row.get("listingId")?, 64)?;
        if !batch.iter().any(|id| id == listing) || !seen.insert(listing) {
            return None;
        }
        match count(row.get("statusCode")?)? {
            200 => {
                // One offer it can be sold by is enough.
                let items = row.get("inventoryItems")?.as_array()?;
                items
                    .iter()
                    .find_map(|item| text(item.get("offerId")?, 64))?;
                outcome.moved.push(listing.to_owned());
            }
            400..=499 => {
                let why = error(row.get("errors"));
                outcome.refused.push((listing.to_owned(), why));
            }
            _ => return None,
        }
    }
    Some(())
}

/// eBay's number of the first of its errors.
fn error(errors: Option<&Value>) -> Option<usize> {
    count(errors?.as_array()?.first()?.get("errorId")?)
}

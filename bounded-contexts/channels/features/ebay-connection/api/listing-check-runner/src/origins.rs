//! What a finished check says of the listings that cards were added to stock from
//! (`ebay-card-origins/domain/card-origin.ts`).
use crate::{
    census::Census,
    offers::{Blocker, Observed},
};
use std::collections::BTreeSet;

/// A listing that is in neither has sold or ended (`OriginReading`).
#[derive(Debug, PartialEq, Eq)]
pub struct Reading {
    /// For sale at eBay.
    pub live: Vec<String>,
    /// Nobody can say.
    pub unclear: Vec<String>,
}

impl Reading {
    /// None when not every listing of the seller was read: one that was not found may still be for
    /// sale. `open` are those eBay was asked to move and does not show yet (`readOriginListings`).
    pub fn of(offers: &[Observed], census: &Census, open: &[String]) -> Option<Self> {
        let Census::Complete(listings) = census else {
            return None;
        };
        let mut live = BTreeSet::new();
        let mut unclear: BTreeSet<&str> = open.iter().map(String::as_str).collect();
        let mut offered = BTreeSet::new();
        for read in offers {
            let id = read.offer.listing_id.as_str();
            offered.insert(id);
            let is = |blocker| read.blockers.contains(&blocker);
            if read.ended || read.offer.quantity == Some(0) || is(Blocker::SoldOut) {
                continue;
            }
            if read.offer.quantity.is_none() || is(Blocker::Inactive) {
                unclear.insert(id);
            } else {
                live.insert(id);
            }
        }
        // The Inventory API is closer to a listing than the search, which can be behind.
        let others = listings.iter();
        for one in others.filter(|one| !offered.contains(one.listing_id.as_str())) {
            let mut quantities = one.items.iter().map(|item| item.quantity);
            if one.items.iter().any(|item| item.quantity.is_none()) {
                unclear.insert(&one.listing_id);
            } else if quantities.any(|quantity| quantity.is_some_and(|there| there > 0)) {
                live.insert(&one.listing_id);
            }
        }
        unclear.retain(|id| !live.contains(id));
        let texts = |ids: BTreeSet<&str>| ids.into_iter().map(str::to_owned).collect();
        Some(Self {
            live: texts(live),
            unclear: texts(unclear),
        })
    }
}

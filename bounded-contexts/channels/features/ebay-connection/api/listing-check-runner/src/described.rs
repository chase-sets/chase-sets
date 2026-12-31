//! What the listing search says of a card whose details or quantity the Inventory API left
//! out (`domain/offer-details.ts`).
use crate::{
    census::{Census, Graded, Item},
    condition,
    matching::Assignment,
    offers::{Blocker, Observed},
};
use std::collections::HashMap;

/// Completes the offers the Inventory API left undescribed with what the listing search of the
/// same check says of the same listing and SKU (`describeEbayOffers`). What the Inventory API
/// did say always stands. Where the two differ, the listing can't be managed.
pub fn described(
    offers: Vec<Observed>,
    census: &Census,
    connection: &str,
    assigned: &[Assignment],
) -> Vec<Observed> {
    let found: HashMap<&str, &Item> = census
        .listings()
        .iter()
        .filter_map(|listing| match listing.items.as_slice() {
            [item] => Some((listing.listing_id.as_str(), item)),
            _ => None,
        })
        .collect();
    let describe = |read: Observed| {
        let item = found
            .get(read.offer.listing_id.as_str())
            .filter(|item| item.variation.as_ref() == Some(&read.offer.variation))
            .copied();
        let read = counted(read, item);
        if !read.undescribed {
            return read;
        }
        let completed = complete(&read, item);
        // The seller confirmed a managed listing with its details, so a search that did not
        // run, or no longer has it, stops no update of its price or stock.
        let managed = || {
            assigned.iter().any(|it| {
                it.managed && it.link.connection_id == connection && it.link.names(&read.offer)
            })
        };
        if completed.offer.supported || completed.sold_out || !managed() {
            return completed;
        }
        let mut read = read;
        read.blockers.retain(|it| *it != Blocker::Certificate);
        read.settled()
    };
    offers.into_iter().map(describe).collect()
}

/// Gives an offer without any quantity the one the listing search shows, only when that says
/// that one is left (`counted`). It never comes from the stock here, and never replaces one
/// that is there and can't be read.
fn counted(mut read: Observed, item: Option<&Item>) -> Observed {
    let Some(item) = item.filter(|item| item.quantity == Some(1)) else {
        return read;
    };
    // One certificate names one card. Unless eBay counts no sale of it, the search may be behind.
    let numbered = item.certificate.is_some() || read.offer.certificate.is_some();
    let sold = numbered && read.sold != Some(0);
    let is = |blocker| read.blockers.contains(&blocker);
    let over = is(Blocker::Ended) || is(Blocker::Inactive);
    if read.unknown_quantity.is_none() || sold || over || !is(Blocker::QuantityMissing) {
        return read;
    }
    read.unknown_quantity = None;
    read.offer.quantity = Some(1);
    read.blockers.retain(|it| *it != Blocker::QuantityMissing);
    read.settled()
}

fn complete(read: &Observed, item: Option<&Item>) -> Observed {
    let with = |blocker: Option<Blocker>| {
        let mut read = read.clone();
        read.blockers.extend(blocker);
        read.settled()
    };
    let said = read.offer.condition.as_deref();
    let Some(item) = item else {
        return with(
            said.is_none_or(condition::card)
                .then_some(Blocker::Descriptors),
        );
    };
    if item.graded == Graded::Partial {
        return with(Some(Blocker::Grading));
    }
    // One with details here has the grader and the grade, and lacks only the certificate.
    let partly = said.is_some_and(|said| said.starts_with('['));
    let Some(key) = &item.condition else {
        return with(partly.then_some(Blocker::Contradiction));
    };
    let (named, readable) = condition::stated(key);
    if said.is_some_and(|said| said != if partly { key.as_str() } else { named.as_str() }) {
        return with(Some(Blocker::Contradiction));
    }
    if !readable {
        return with(Some(Blocker::Grading));
    }
    let mut read = read.clone();
    read.blockers.retain(|it| *it != Blocker::Certificate);
    if item.certificate.is_some() && read.offer.quantity.is_some_and(|n| n > 1) {
        read.blockers.push(Blocker::Copies);
    }
    read.offer.condition = Some(key.clone());
    read.offer.certificate.clone_from(&item.certificate);
    read.settled()
}

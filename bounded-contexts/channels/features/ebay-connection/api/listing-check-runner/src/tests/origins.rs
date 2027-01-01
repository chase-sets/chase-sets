use super::{flat, links::offer, outside::listing};
#[cfg(feature = "native-postgres")]
use crate::postgres::origins::{ADDED, FOUND, LAG, TO_ADD};
use crate::{
    census::{Census, Listing},
    offers::{Blocker, Observed},
    origins::Reading,
};

const RULE_TS: &str = include_str!("../../../../../ebay-card-origins/domain/card-origin.ts");
const STORE_TS: &str = include_str!("../../../../../ebay-card-origins/read-model/store.ts");

fn offered(id: &str, quantity: Option<i64>) -> Observed {
    offer(|offer| {
        offer.listing_id = id.into();
        offer.quantity = quantity;
    })
}

fn blocked(mut read: Observed, blocker: Blocker) -> Observed {
    read.blockers.push(blocker);
    read
}

/// A listing with one item for each quantity.
fn searched(id: &str, quantities: &[Option<i64>]) -> Listing {
    listing(id, |one| {
        let item = one.items.remove(0);
        one.items = quantities
            .iter()
            .map(|quantity| {
                let mut item = item.clone();
                item.quantity = *quantity;
                item
            })
            .collect();
    })
}

fn said(offers: &[Observed], listings: Vec<Listing>, open: &[&str]) -> [String; 2] {
    let open: Vec<String> = open.iter().map(|id| (*id).to_owned()).collect();
    let said = Reading::of(offers, &Census::Complete(listings), &open).unwrap();
    [said.live.join(" "), said.unclear.join(" ")]
}

#[test]
fn a_listing_is_for_sale_only_with_something_left() {
    let mut ended = offered("ended", Some(1));
    ended.ended = true;
    let offers = [
        offered("live", Some(1)),
        ended,
        offered("none-left", Some(0)),
        blocked(offered("sold-out", None), Blocker::SoldOut),
    ];
    let listings = vec![
        searched("searched", &[Some(0), Some(1)]),
        searched("searched-none-left", &[Some(0)]),
    ];
    assert_eq!(said(&offers, listings, &[]), ["live searched", ""]);
}

#[test]
fn nothing_is_decided_of_a_listing_ebay_was_unclear_about() {
    let offers = [
        offered("no-quantity", None),
        blocked(offered("inactive", Some(1)), Blocker::Inactive),
    ];
    let listings = vec![
        searched("searched-no-quantity", &[Some(1), None]),
        searched("asked-to-move", &[Some(1)]),
    ];
    assert_eq!(
        said(&offers, listings, &["asked-to-move", "asked-and-unseen"]),
        [
            "asked-to-move",
            "asked-and-unseen inactive no-quantity searched-no-quantity"
        ]
    );
}

#[test]
fn offers_count_for_more_than_a_search_that_is_behind() {
    let offers = [
        offered("sold", Some(0)),
        offered("variations", Some(0)),
        offered("variations", Some(2)),
        offered("variations", None),
    ];
    let listings = vec![
        searched("sold", &[Some(1)]),
        searched("variations", &[Some(1)]),
    ];
    assert_eq!(said(&offers, listings, &[]), ["variations", ""]);
}

#[test]
fn nothing_is_said_when_not_every_listing_was_read() {
    for census in [Census::NeedsAccess, Census::Unreadable, Census::Deferred] {
        assert_eq!(
            Reading::of(&[offered("live", Some(1))], &census, &[]),
            None,
            "{}",
            census.status()
        );
    }
    let rule = flat(RULE_TS);
    for text in [
        "if (census.status !== \"complete\") return null;",
        "if (offer.ended || offer.quantity === 0 || offer.blockers?.includes(\"sold-out\")) continue;",
        "if (offer.quantity === null || offer.blockers?.includes(\"inactive\")) unclear.add(offer.listingId); else live.add(offer.listingId);",
        "if (offered.has(listingId)) continue;",
        "if (items.some(({ quantity }) => quantity === null)) unclear.add(listingId); else if (items.some(({ quantity }) => quantity! > 0)) live.add(listingId);",
        "unclear: [...unclear].filter((listingId) => !live.has(listingId))",
    ] {
        assert!(rule.contains(text), "{text}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn what_a_check_found_is_kept_with_the_incumbents_statements() {
    let store = flat(STORE_TS);
    let between = |from: &str| {
        let (_, text) = store.split_once(from).unwrap();
        text.split_once("`;").unwrap().0.to_owned()
    };
    let managed = between("const managedSql = `").replace("${addedCardVariation}", "added");
    let added = between("const addedSql = `").replace("${managedSql}", &managed);
    let store = store
        .replace("${addedSql}", &added)
        .replace("${managedSql}", &managed);
    for sql in [ADDED, FOUND, TO_ADD] {
        assert!(store.contains(&format!("`{}`", flat(sql))), "{sql}");
    }
    assert!(store.contains("const searchLagSeconds = 60 * 60;") && LAG == 3600.0);
    for text in [
        "if (!reading) return;",
        "[bindingId, reading.live, reading.unclear, startedAt, searchLagSeconds],",
        "[target.accountId, target.connectionId, card.itemId, card.listingId],",
    ] {
        assert!(store.contains(text), "{text}");
    }
    let checking = flat(include_str!("../../../listing-matches.ts"));
    for text in [
        "await rememberAddedCards(db, target.accountId); await recordOriginReading(db, scope.bindingId, readOriginListings(offers, census, open), job.startedAt);",
        "if (!scope.writable) { await saveOrigins(); await finishCheck(db, job, fence, result, null);",
        "quantitiesReadBy.toISOString(), ); } await saveOrigins(); const committed",
    ] {
        assert!(checking.contains(text), "{text}");
    }
}

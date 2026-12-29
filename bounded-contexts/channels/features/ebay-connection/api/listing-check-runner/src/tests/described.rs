//! What completes a card the Inventory API left undescribed, as `offer-details.test.ts` has it.
use super::{Asked, Kept, asking, listed, ok, with, without};
use crate::{
    census::{Census, Graded, Item, Listing},
    described::described,
    matching::{Assignment, Link},
    offers::{Before, Blocker, Observed, discover},
    sha256,
};
use serde_json::{Value, json};
use std::collections::HashMap;

const SLAB: &str = r#"["LIKE_NEW",["27501","275010"],["27502","275022"]]"#;
const RAW: &str = r#"["USED_VERY_GOOD",["40001","400010"]]"#;

/// The offer as it is read after a move: without a quantity of its own.
async fn read(item: &Value, offer: &Value) -> Observed {
    let [known, listing] = listed();
    let general = json!({ "shipToLocationAvailability": { "quantity": 1 } });
    let item = with(with(known, &json!({ "availability": general })), item);
    let offer = with(without(listing, "availableQuantity"), offer);
    let answer = |asked: &Asked| {
        ok(&if asked.line.contains("/inventory_item") {
            json!({ "total": 1, "inventoryItems": [item] })
        } else {
            json!({ "total": 1, "offers": [offer] })
        })
    };
    let skus = HashMap::new();
    let before = Before {
        resume: None,
        links: &[],
        skus: &skus,
    };
    let mut kept = Kept::default();
    let (came, _) = asking(answer, async |ebay| {
        discover(ebay, "token", before, &mut kept).await
    })
    .await;
    let mut offers = came.unwrap().offers;
    assert_eq!(offers.len(), 1);
    offers.remove(0)
}

fn slab(change: impl FnOnce(&mut Listing)) -> Census {
    let mut listing = Listing {
        listing_id: "123".into(),
        title: Some("Dragonite".into()),
        format: Some("FIXED_PRICE".into()),
        marketplace: Some("EBAY_US".into()),
        on_hold: false,
        lot_size: None,
        items: vec![Item {
            variation: Some(sha256("a /+#")),
            product: None,
            quantity: Some(1),
            price_usd: Some("15.00".into()),
            condition: Some(SLAB.into()),
            certificate: Some("81234567".into()),
            graded: Graded::Complete,
        }],
    };
    change(&mut listing);
    Census::Complete(vec![listing])
}

fn saying(condition: Option<&str>, certificate: Option<&str>, graded: Graded) -> Census {
    slab(|it| {
        it.items[0].condition = condition.map(str::to_owned);
        it.items[0].certificate = certificate.map(str::to_owned);
        it.items[0].graded = graded;
    })
}

fn complete(read: &Observed, census: &Census) -> Observed {
    described(vec![read.clone()], census, "conn", &[]).remove(0)
}

fn linked(read: &Observed, managed: bool) -> Assignment {
    Assignment {
        link: Link {
            connection_id: "conn".into(),
            binding_id: "seller".into(),
            channel_listing_id: "channel".into(),
            listing_id: "listing".into(),
            inventory_item_id: "item".into(),
            external_listing_id: read.offer.listing_id.clone(),
            external_offer_id: read.offer.offer_id.clone(),
            variation: read.offer.variation.clone(),
        },
        managed,
    }
}

#[tokio::test]
async fn a_moved_slab_is_known_by_what_the_listing_search_says_of_it() {
    let seen = read(&json!({}), &json!({})).await;
    assert_eq!((seen.offer.quantity, seen.undescribed), (Some(1), true));
    let known = complete(&seen, &slab(|_| {}));
    assert_eq!(known.offer.condition.as_deref(), Some(SLAB));
    assert_eq!(known.offer.certificate.as_deref(), Some("81234567"));
    assert_eq!((known.offer.supported, known.blockers), (true, Vec::new()));
}

#[tokio::test]
async fn the_quantity_is_the_one_ebay_shows() {
    let general = |quantity: Value| json!({ "availability": { "shipToLocationAvailability": { "quantity": quantity } } });
    for (offered, stocked, shown) in [
        (json!({}), json!(1), Some(1)),
        (json!({ "availableQuantity": null }), json!(4), Some(4)),
        (json!({ "availableQuantity": 3 }), json!(5), Some(3)),
        (json!({ "availableQuantity": 5 }), json!(3), Some(3)),
        (json!({ "availableQuantity": 2 }), json!(null), Some(2)),
        (json!({}), json!(null), None),
        (json!({}), json!("1"), None),
        // One that can't be read says nothing, so the item does not stand in for it.
        (json!({ "availableQuantity": "1" }), json!(1), None),
    ] {
        let what = format!("{offered} {stocked}");
        let seen = read(&general(stocked), &offered).await;
        assert_eq!(seen.offer.quantity, shown, "{what}");
    }
    for availability in [
        json!(null),
        json!("none"),
        json!({}),
        json!({ "shipToLocationAvailability": null }),
    ] {
        let seen = read(&json!({ "availability": availability }), &json!({})).await;
        assert_eq!(seen.blockers, [Blocker::Quantity], "{availability}");
        assert!(!seen.offer.supported);
    }
    let gone = read(&general(json!(0)), &json!({})).await;
    assert_eq!((gone.sold_out, gone.offer.supported), (true, false));
}

#[tokio::test]
async fn what_the_inventory_api_said_is_never_replaced() {
    let graded = json!([
        { "name": "27502", "values": ["275022"] },
        { "name": "27501", "values": ["275010"] },
    ]);
    let unnumbered = read(&json!({ "conditionDescriptors": graded }), &json!({})).await;
    assert_eq!(unnumbered.blockers, [Blocker::Certificate]);
    assert!(complete(&unnumbered, &slab(|_| {})).offer.supported);
    let other = SLAB.replace("275022", "275020");
    let other = saying(Some(&other), Some("8"), Graded::Complete);
    let unlike = complete(&unnumbered, &other);
    assert_eq!(unlike.offer.certificate, None);
    assert_eq!(
        unlike.blockers,
        [Blocker::Certificate, Blocker::Contradiction]
    );
    let number = json!({ "name": "27503", "additionalInfo": "1" });
    let numbered = json!([graded[0], graded[1], number]);
    let full = read(&json!({ "conditionDescriptors": numbered }), &json!({})).await;
    assert_eq!(complete(&full, &slab(|_| {})), full);
    for condition in ["USED_VERY_GOOD", "NEW"] {
        let seen = read(&json!({ "condition": condition }), &json!({})).await;
        let unlike = complete(&seen, &slab(|_| {}));
        assert_eq!(unlike.offer.condition.as_deref(), Some(condition));
        assert_eq!(unlike.blockers, [Blocker::Contradiction]);
    }
    let raw = read(&json!({ "condition": "USED_VERY_GOOD" }), &json!({})).await;
    let known = complete(&raw, &saying(Some(RAW), None, Graded::None));
    assert_eq!(known.offer.condition.as_deref(), Some(RAW));
    assert!(known.offer.supported);
}

#[tokio::test]
async fn nothing_is_made_of_a_search_that_cannot_say_what_the_card_is() {
    let seen = read(&json!({}), &json!({})).await;
    for census in [
        Census::NeedsAccess,
        Census::Unreadable,
        Census::Deferred,
        Census::Complete(Vec::new()),
        slab(|it| it.listing_id = "124".into()),
        slab(|it| it.items[0].variation = Some(sha256("another"))),
        slab(|it| it.items[0].variation = None),
        slab(|it| it.items.push(it.items[0].clone())),
    ] {
        let still = complete(&seen, &census);
        assert_eq!(still.blockers, [Blocker::Descriptors]);
        assert!(!still.offer.supported && still.offer.certificate.is_none());
    }
    let partly = SLAB.replace("]]", r#"],["40009",""]]"#);
    for census in [
        saying(Some(SLAB), None, Graded::Partial),
        saying(Some(&partly), Some("81234567"), Graded::Complete),
    ] {
        assert_eq!(complete(&seen, &census).blockers, [Blocker::Grading]);
    }
    // Both say that it is no graded or rated card, and a sealed box needs no such details.
    assert_eq!(complete(&seen, &saying(None, None, Graded::None)), seen);
    let sealed = read(&json!({ "condition": "NEW" }), &json!({})).await;
    assert_eq!(complete(&sealed, &Census::NeedsAccess), sealed);
    let two = json!({ "shipToLocationAvailability": { "quantity": 2 } });
    let two = read(&json!({ "availability": two }), &json!({})).await;
    assert_eq!(complete(&two, &slab(|_| {})).blockers, [Blocker::Copies]);
}

#[tokio::test]
async fn a_managed_listing_stays_so_whatever_the_search_says() {
    let gone = json!({ "shipToLocationAvailability": { "quantity": 0 } });
    let unnumbered = json!([
        { "name": "27502", "values": ["275022"] },
        { "name": "27501", "values": ["275010"] },
    ]);
    for item in [
        json!({}),
        json!({ "availability": gone }),
        json!({ "conditionDescriptors": unnumbered }),
    ] {
        let seen = read(&item, &json!({})).await;
        for census in [
            Census::Deferred,
            Census::Complete(Vec::new()),
            saying(Some(RAW), None, Graded::None),
        ] {
            let after = |managed: bool, connection: &str| {
                let links = [linked(&seen, managed)];
                described(vec![seen.clone()], &census, connection, &links).remove(0)
            };
            let kept = after(true, "conn");
            assert_eq!(kept.offer.condition, seen.offer.condition);
            assert!(kept.offer.supported || kept.sold_out);
            // One the seller has not confirmed, or of another connection, is not trusted so.
            for other in [after(false, "conn"), after(true, "another")] {
                assert!(!other.offer.supported && !other.sold_out);
            }
        }
    }
}

//! What two looks at one listing say (`compareEbayListing`).
use crate::compare::{Listing, Now, Sales, Values, Verdict, Wanted, compare};
use chase_sets_channels_ebay_listing_check_runner::sha256;
use chase_sets_channels_outbound_operations_runner::offer::Price;
use serde_json::{Value, json};

const NONE: Sales = Sales {
    unread: 0,
    known: true,
};

fn usd(minor: i64) -> Price {
    Price {
        minor,
        currency: "USD".into(),
    }
}

/// Listing 123, two for $15.00, as Chase Sets wants it and eBay has it.
fn listing() -> Listing {
    Listing {
        external: "123".into(),
        variation: sha256("test"),
        sent: true,
        wanted: Some(Wanted {
            price: Some(usd(1500)),
            quantity: 2,
            hash: "2".repeat(64),
        }),
    }
}

fn offer(changes: &[(&str, Value)]) -> Now {
    let mut offer = json!({
        "sku": "test",
        "status": "PUBLISHED",
        "marketplaceId": "EBAY_US",
        "format": "FIXED_PRICE",
        "availableQuantity": 2,
        "pricingSummary": { "price": { "currency": "USD", "value": "15.00" } },
        "listing": { "listingId": "123", "listingStatus": "ACTIVE", "soldQuantity": 0 },
    });
    for (path, value) in changes {
        *offer.pointer_mut(path).unwrap() = value.clone();
    }
    Now::read(&offer)
}

fn off_sale() -> Listing {
    let mut listing = listing();
    let wanted = listing.wanted.as_mut().unwrap();
    (wanted.price, wanted.quantity) = (None, 0);
    listing
}

fn values(minor: i64, quantity: i64) -> Values {
    Values {
        price: usd(minor),
        quantity,
    }
}

#[test]
fn a_listing_that_shows_what_would_be_sent_is_the_same() {
    assert_eq!(
        compare(&listing(), &offer(&[]), NONE, Some(2)),
        Verdict::Same
    );
    let sold = offer(&[("/availableQuantity", json!(1))]);
    let one = Sales {
        unread: 1,
        known: true,
    };
    assert_eq!(compare(&listing(), &sold, one, Some(2)), Verdict::Same);
    // What is left here says how many are offered, not what was wanted before.
    assert_eq!(compare(&listing(), &sold, NONE, Some(1)), Verdict::Same);
}

#[test]
fn only_what_differs_is_part_of_the_finding() {
    let hash = "2".repeat(64);
    let digest = |text: String| sha256(&text);
    let price = offer(&[("/pricingSummary/price/value", json!("12.00"))]);
    assert_eq!(
        compare(&listing(), &price, NONE, Some(2)),
        Verdict::Different {
            fingerprint: digest(format!("[[1200,\"USD\"],null,\"{hash}\"]")),
            observed: values(1200, 2),
            wanted: values(1500, 2),
        }
    );
    let quantity = offer(&[("/availableQuantity", json!(5))]);
    assert_eq!(
        compare(&listing(), &quantity, NONE, Some(2)),
        Verdict::Different {
            fingerprint: digest(format!("[null,5,\"{hash}\"]")),
            observed: values(1500, 5),
            wanted: values(1500, 2),
        }
    );
    assert_eq!(
        values(1200, 2).json().to_string(),
        json!({"price":{"amountMinor":1200,"currency":"USD"},"quantity":2}).to_string()
    );
}

#[test]
fn a_listing_taken_off_sale_is_compared_by_its_quantity_alone() {
    let put_back = offer(&[
        ("/availableQuantity", json!(3)),
        ("/pricingSummary/price/value", json!("9.00")),
    ]);
    let found = compare(&off_sale(), &put_back, NONE, Some(0));
    assert!(
        matches!(&found, Verdict::Different { observed, wanted, .. }
            if *observed == values(900, 3) && *wanted == values(900, 0)),
        "{found:?}"
    );
    let ended = offer(&[("/status", json!("UNPUBLISHED"))]);
    assert_eq!(compare(&off_sale(), &ended, NONE, Some(0)), Verdict::Same);
}

#[test]
fn an_ended_listing_is_told_from_one_that_only_sold_out() {
    let ended = Verdict::Ended(sha256("[\"ended\"]"));
    for said in [
        offer(&[("/status", json!("UNPUBLISHED"))]),
        offer(&[("/listing/listingStatus", json!("ENDED"))]),
        offer(&[("/listing/listingStatus", json!("EBAY_ENDED"))]),
    ] {
        assert_eq!(compare(&listing(), &said, NONE, Some(2)), ended);
        let unread = Sales {
            unread: 1,
            known: false,
        };
        assert_eq!(
            compare(&listing(), &said, unread, Some(2)),
            Verdict::Unclear
        );
        // Also where nothing is known of what Chase Sets wants.
        let unknown = Listing {
            wanted: None,
            sent: false,
            ..listing()
        };
        assert_eq!(compare(&unknown, &said, NONE, None), ended);
    }
}

#[test]
fn another_number_for_the_same_offer_means_it_was_listed_again() {
    let again = offer(&[("/listing/listingId", json!("456"))]);
    assert_eq!(
        compare(&listing(), &again, NONE, None),
        Verdict::Relisted(sha256("[\"relisted\",\"456\"]"))
    );
}

#[test]
fn an_answer_that_does_not_say_enough_is_unclear() {
    for changes in [
        ("/status", json!("SOMETHING")),
        ("/listing/listingStatus", json!("INACTIVE")),
        ("/listing/listingId", json!(null)),
        ("/marketplaceId", json!("EBAY_DE")),
        ("/format", json!("AUCTION")),
        ("/sku", json!("other")),
        ("/sku", json!(null)),
        ("/availableQuantity", json!(null)),
        ("/pricingSummary/price/currency", json!("EUR")),
    ] {
        let said = offer(std::slice::from_ref(&changes));
        assert_eq!(
            compare(&listing(), &said, NONE, Some(2)),
            Verdict::Unclear,
            "{changes:?}"
        );
    }
    let mut held = json!({ "listing": { "listingOnHold": true } });
    held["status"] = json!("PUBLISHED");
    assert_eq!(
        compare(&listing(), &Now::read(&held), NONE, Some(2)),
        Verdict::Unclear
    );
    let seen = offer(&[("/availableQuantity", json!(1))]);
    assert_eq!(compare(&listing(), &seen, NONE, None), Verdict::Unclear);
    for unsaid in [
        Listing {
            sent: false,
            ..listing()
        },
        Listing {
            wanted: None,
            ..listing()
        },
    ] {
        assert_eq!(compare(&unsaid, &seen, NONE, Some(2)), Verdict::Unclear);
    }
}

/// eBay's own count is behind, so more than it shows is not called a difference.
#[test]
fn a_count_that_cannot_be_trusted_asks_for_no_more_than_ebay_shows() {
    let unknown = Sales {
        unread: 0,
        known: false,
    };
    let seen = offer(&[("/availableQuantity", json!(1))]);
    assert_eq!(compare(&listing(), &seen, unknown, Some(2)), Verdict::Same);
}

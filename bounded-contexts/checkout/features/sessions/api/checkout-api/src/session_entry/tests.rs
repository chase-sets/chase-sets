use super::*;

const KEY: &str = "chkentry_0000000000000001";

fn told(body: &Value, presented: Option<&str>) -> Entry {
    Entry::told(body, presented.map(str::to_owned)).unwrap()
}

/// The hashes and the ids are the TypeScript's own answers for these bodies.
#[test]
fn a_request_has_the_hash_and_the_session_the_typescript_gives_it() {
    let judged = json!({
        "source": {
            "type": "cart",
            "readinessSnapshotId": "cr_1",
            "readinessSourceRevision": "cr_2",
            "readinessDecisions": {
                "line_outcomes": [{ "lineId": " cli_1 ", "outcome": "removed", "note": 1 }],
                "optimization": { "decision": "accepted", "lineId": "cli_2", "listingId": "lst_2" },
            },
        },
        "shippingOption": " priority",
        "optimizationGoal": "fewest-shipments",
    });
    let bought = json!({
        "source": {
            "type": "buy-now",
            "listingId": " lst_1 ",
            "catalogItemId": "cat_1",
            "productId": "cat_1::",
            "selectedOptions": [{ "dimensionId": "d", "optionId": 2, "more": 1 }, { "dimensionId": "e" }, null],
            "quantity": "2",
            "sellerPreferenceId": 0,
            "itemTitle": "x",
        },
        "shippingOption": "overnight",
    });
    let offered = json!({
        "type": "offer-intent", "catalogItemId": "cat_1", "productId": "cat_1::", "priceAmount": 3.5,
        "priceCurrencyCode": "usd", "quantityRequested": 1.5, "shippingOption": "overnight",
    });
    let beside = json!({
        "source": "cart", "listingId": "lst_1", "lockedListingId": null, "quantity": "many",
        "sellerPreferenceId": ["p"],
    });
    const NOTHING: (&str, &str) = (
        "ebbc94e10b0e37ac7694ef5f7822969c7b83e11c8347f3aec61d66bdf80192bb",
        "chk_4db6d8001cf9f1efc3e7c150ce0fe19d",
    );
    for (body, presented, (hash, session), keyless) in [
        (
            judged,
            Some("anon_1"),
            (
                "b702017c5768f6e81261d3c1ca114a7f62b5c84de8375241a72982ea00515aba",
                "chk_5cb086a44ae105971eae2238af732be8",
            ),
            Some("chk_3d1b6b9ddc78a546d0e4b32eff70cfbc"),
        ),
        (
            json!({ "source": { "type": "cart" } }),
            None,
            (
                "231151e003ab821219de892e0b7023c7c282d89411b8ff7eb07cbea4985c9507",
                "chk_dee127ca9038ebbf19896fd7e4301e13",
            ),
            None,
        ),
        (
            bought,
            None,
            (
                "3cccb97b221e127eefac09b5536d3870b4a630e2e2c6902eccc9eefc11dd375c",
                "chk_95ea15393dfbabb3e2741d6ce998412a",
            ),
            None,
        ),
        (
            offered,
            None,
            (
                "34c2f65b4921b481cdf6e3bc0f616501a7a3deb01323e8b57b399b6c5b259dd4",
                "chk_0e4d1acf73eae363127532154aab0a6f",
            ),
            None,
        ),
        (
            beside,
            None,
            (
                "65781b251dedc0f050b027255facdd4ee11d778535a2ed5a6202479545eff490",
                "chk_cfd05e0615346dd4e0173ee0d4f8860f",
            ),
            None,
        ),
        // A list is a source that says nothing, and so is a body that is no object.
        (
            json!({ "source": [], "listingId": "lst_1", "quantity": 1 }),
            None,
            NOTHING,
            None,
        ),
        (json!(7), None, NOTHING, None),
    ] {
        let entry = told(&body, presented);
        assert_eq!(entry.hash(), hash, "{body}");
        let session_of = |key| entry.session("acc_1", key);
        assert_eq!(session_of(Some(KEY)).as_deref(), Some(session), "{body}");
        assert_eq!(session_of(None).as_deref(), keyless, "{body}");
    }
}

#[test]
fn what_no_text_can_be_made_of_is_no_request() {
    let odd = json!({ "toString": 1 });
    for body in [
        json!({ "shippingOption": odd }),
        json!({ "listingId": odd }),
        json!({ "quantity": odd }),
        json!({ "sellerPreferenceId": odd }),
        json!({ "selectedOptions": [{ "dimensionId": odd, "optionId": "" }] }),
        json!({ "type": "offer-intent", "priceAmount": odd }),
        json!({ "source": { "type": "cart", "readinessSnapshotId": odd } }),
    ] {
        assert!(Entry::told(&body, None).is_err(), "{body}");
    }
    // Nobody asks for it, so nothing is made of it.
    assert!(Entry::told(&json!({ "itemTitle": odd }), None).is_ok());
}

#[test]
fn a_key_is_the_first_one_that_says_anything() {
    let cart = told(&json!({ "source": { "type": "cart" } }), None).source;
    let card = told(&json!({}), None).source;
    let key = |body: Value, headers: [Option<&str>; 3], source| {
        let headers = headers.map(|header| header.map(str::to_owned));
        super::key(&body, headers, source).unwrap()
    };
    let other = "chkentry_0000000000000002";
    let is = |key: &str| Ok(Some(key.to_owned()));
    let none = [None; 3];
    let padded = format!(" {KEY} ");
    assert_eq!(
        key(json!({ "entryAttemptKey": padded }), none, &card),
        is(KEY)
    );
    let said = json!({ "entryAttemptKey": " " });
    assert_eq!(key(said, [None, Some(""), Some(other)], &card), is(other));
    let said = json!({ "entryAttemptKey": KEY });
    assert_eq!(key(said, [Some(other), None, None], &card), is(KEY));
    // One that is no key is not passed over for the next.
    for odd in [json!("short"), json!(7), json!({}), json!(false)] {
        let said = json!({ "entryAttemptKey": odd });
        assert_eq!(key(said, [Some(other), None, None], &cart), Err(Keyless));
    }
    assert_eq!(key(json!(7), none, &cart), Ok(None));
    assert_eq!(key(json!({}), none, &card), Err(Keyless));
    let odd = json!({ "entryAttemptKey": { "toString": 1 } });
    assert!(super::key(&odd, [None, None, None], &cart).is_err());
}

use super::*;

fn line(id: &str, listing: &str) -> Draft {
    Draft {
        listing: Some(listing.into()),
        cart_line: Some(id.into()),
        item: "cat_1".into(),
        product: "cat_1::".into(),
        title: " Pikachu ".into(),
        subtitle: Some(" ".into()),
        quantity: 2.0,
        availability: "available".into(),
        ..Draft::default()
    }
}

fn refusal<T: std::fmt::Debug>(told: Result<T, Stop>) -> (&'static str, String) {
    match told {
        Err(Stop::Refused { code, message }) => (code, message.into_owned()),
        other => panic!("a refusal, not {other:?}"),
    }
}

/// A cart that was judged, with one parcel of these lines and Listings.
fn judged(lines: &[&str], listings: &[&str]) -> Value {
    json!({
        "snapshotId": "cr_1ab",
        "fulfillmentGroups": [{ "groupId": "cfg_1", "lineIds": lines, "listingIds": listings }],
    })
}

#[test]
fn a_cart_begins_with_its_lines_and_the_parcels_they_come_in() {
    let new = New {
        source: "cart",
        shipping: "priority",
        goal: "lowest-total",
        lines: vec![line("cli_1", "lst_2"), line("cli_2", "lst_1")],
        readiness: judged(&["cli_1", "cli_2"], &["lst_1", "lst_2"]),
        presented: Some("anon_1".into()),
        preview: None,
        lasts: None,
    };
    let event = new.event("chk_1", "acc_1", "T1").unwrap();
    assert_eq!(event.kind, "checkout.session.started");
    let data = event.payload;
    let names: Vec<&String> = data.as_object().unwrap().keys().collect();
    assert_eq!(
        names,
        [
            "sessionId",
            "buyerAccountId",
            "sourceType",
            "optimizationGoal",
            "fulfillmentPreviewRevision",
            "fulfillmentPreviewSnapshot",
            "cartReadinessSnapshot",
            "presentedAnonymousCartId",
            "splitGroupHandoff",
            "shippingOption",
            "lines",
            "handoffExpiresAt",
            "createdAt",
        ]
    );
    assert_eq!(data["splitGroupHandoff"]["supportReference"], "CS-CR_1AB");
    assert_eq!(
        data["lines"][0].to_string(),
        concat!(
            r#"{"listingId":"lst_2","cartLineId":"cli_1","catalogItemId":"cat_1","productId":"cat_1::","#,
            r#""itemTitle":"Pikachu","itemSubtitle":null,"selectedOptions":[],"productSummary":null,"#,
            r#""offerPriceAmount":null,"offerPriceCurrencyCode":null,"quantity":2,"#,
            r#""fulfillmentMode":"locked-listing","lockedListingId":"lst_2","sellerPreferenceId":null,"#,
            r#""availabilityState":"available"}"#
        )
    );
}

#[test]
fn a_parcel_names_a_listing_once_however_many_of_its_lines_are_of_it() {
    let begun = |listings: &[&str]| New {
        source: "cart",
        shipping: "standard",
        goal: "lowest-total",
        lines: vec![line("cli_1", "lst_1"), line("cli_2", "lst_1")],
        readiness: judged(&["cli_1", "cli_2"], listings),
        ..New::default()
    };
    let told = begun(&["lst_1"]).event("chk_1", "acc_1", "T1").unwrap();
    let handoff = &told.payload["splitGroupHandoff"];
    assert_eq!(handoff["groups"][0]["listingIds"], json!(["lst_1"]));
    for listings in [
        &["lst_1", "lst_1"][..],
        &["lst_1", "lst_2"],
        &["lst_2"],
        &[],
    ] {
        let told = begun(listings).event("chk_1", "acc_1", "T1");
        let told = refusal(told.map(|event| event.kind));
        assert_eq!(told, (INVALID, REGROUPED.into()), "{listings:?}");
    }
}

#[test]
fn two_parcels_of_one_name_are_refused() {
    let mut readiness = judged(&["cli_1"], &["lst_1"]);
    let other = judged(&["cli_2"], &["lst_2"])["fulfillmentGroups"][0].take();
    let parcels = readiness["fulfillmentGroups"].as_array_mut().unwrap();
    parcels.push(other);
    let new = New {
        source: "cart",
        shipping: "standard",
        goal: "lowest-total",
        lines: vec![line("cli_1", "lst_1"), line("cli_2", "lst_2")],
        readiness,
        ..New::default()
    };
    let told = refusal(new.event("chk_1", "acc_1", "T1").map(|event| event.kind));
    assert_eq!(told, (INVALID, TWICE.into()));
}

#[test]
fn an_offer_begins_with_one_whole_price_and_ships_as_offers_do() {
    let begun = |price: Option<(&str, &str)>, quantity: f64, shipping: &'static str| {
        let line = Draft {
            listing: None,
            cart_line: None,
            price: price.map(|(amount, currency)| (amount.into(), currency.into())),
            quantity,
            availability: "waiting-for-supply".into(),
            ..line("", "")
        };
        let new = New {
            source: OFFER,
            shipping,
            goal: "lowest-total",
            lines: vec![line],
            ..New::default()
        };
        new.event("chk_1", "acc_1", "T1")
    };
    let told = begun(Some((" 3.50 ", "usd")), 1.0, "standard").unwrap();
    let line = &told.payload["lines"][0];
    assert_eq!(line["offerPriceAmount"], "3.50");
    assert_eq!(line["offerPriceCurrencyCode"], "USD");
    assert_eq!(line["fulfillmentMode"], "optimize");
    assert_eq!(told.payload["splitGroupHandoff"], Value::Null);
    let whole = Some(("3", "USD"));
    for (price, quantity, shipping, code, message) in [
        (Some(("3", " ")), 1.0, "standard", INVALID, HALF_A_PRICE),
        (Some(("", "USD")), 1.0, "standard", INVALID, HALF_A_PRICE),
        (Some(("3", "US")), 1.0, "standard", INVALID, NO_CURRENCY),
        (Some(("", "")), 1.0, "standard", INVALID, NO_PRICE),
        (
            whole,
            1.5,
            "standard",
            INVALID,
            "Checkout quantity must be a positive whole number.",
        ),
        (
            whole,
            f64::NAN,
            "standard",
            INVALID,
            "Checkout quantity must be a positive whole number.",
        ),
        (
            whole,
            2_147_483_648.0,
            "standard",
            INVALID,
            "Checkout quantity must be at most 2147483647.",
        ),
        (whole, 1.0, "priority", NO_SUCH_OPTION, STANDARD_ALONE),
    ] {
        let told = refusal(begun(price, quantity, shipping).map(|event| event.kind));
        assert_eq!(told, (code, message.into()));
    }
}

#[test]
fn a_request_that_comes_again_is_told_what_it_opened() {
    let told = json!({
        "ownerStatus": "committed", "sessionId": "chk_1",
        "commitReceipt": { "eventId": "evt_2", "globalPosition": "12" },
    });
    let started = Started::replayed(&told).unwrap();
    assert_eq!(
        started.told().to_string(),
        concat!(
            r#"{"session_id":"chk_1","status":"started","commitPosition":"12","commitEventIds":["evt_2"],"#,
            r#""commitPositions":[{"sourceContextName":"checkout","maxGlobalPosition":"12","#,
            r#""eventIds":["evt_2"]}]}"#
        )
    );
    for status in ["conflict", "ambiguous"] {
        let mut other = told.clone();
        other["ownerStatus"] = status.into();
        let told = refusal(Started::replayed(&other));
        assert_eq!(told, (CONFLICT, USED.into()));
    }
}

#[test]
fn why_a_card_cannot_be_sent_is_what_ordering_says_unless_it_says_nothing() {
    for (reason, told) in [
        (json!(" Seller is away. "), "Seller is away."),
        (json!(LOCKED_AWAY), NOT_YET),
        (json!(" "), NOT_YET),
        (Value::Null, NOT_YET),
    ] {
        let preview = json!({ "unavailableLines": [{ "reason": reason }] });
        assert_eq!(away(&preview), told);
    }
    assert_eq!(away(&json!({ "unavailableLines": [] })), NOT_YET);
}

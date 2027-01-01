use super::*;
use std::sync::Mutex;

const ID: &str = "slc_1";

/// Marketplace, as far as a test needs it: it refuses the step that is told so and remembers the others.
#[derive(Default)]
struct Asked {
    refuses: Option<(&'static str, Missed)>,
    steps: Mutex<Vec<(String, Value)>>,
}

impl Asked {
    fn refusing(step: &'static str, code: &str, words: &str) -> Self {
        let missed = Missed {
            code: code.into(),
            words: words.into(),
            is_refused: true,
            unproven: None,
        };
        Self {
            refuses: Some((step, missed)),
            ..Self::default()
        }
    }

    fn take(&self, step: String, body: Value) -> Result<(), Missed> {
        let refused = self
            .refuses
            .as_ref()
            .filter(|(refused, _)| **refused == step);
        self.steps.lock().unwrap().push((step, body));
        refused.map_or(Ok(()), |(_, missed)| Err(missed.clone()))
    }

    fn steps(&self) -> Vec<(String, Value)> {
        self.steps.lock().unwrap().clone()
    }

    fn names(&self) -> Vec<String> {
        self.steps().into_iter().map(|(name, _)| name).collect()
    }
}

impl Steps for Asked {
    async fn accept(&self, offer: &str, body: Value) -> Result<(), Missed> {
        self.take(format!("accept {offer}"), body)
    }

    async fn create(&self, body: &Value) -> Result<Value, Missed> {
        self.take("create".into(), body.clone())?;
        Ok(json!({ "id": body["listingIdOverride"], "feeQuoteFingerprint": "fee" }))
    }

    async fn publish(&self, listing: &str, body: &Value) -> Result<(), Missed> {
        self.take(format!("publish {listing}"), body.clone())
    }
}

fn row(id: &str, kind: &str, offer: Value, quantity: i64) -> Row {
    let row = json!({
        "line_id": id,
        "line_type": kind,
        "offer_id": offer,
        "product_id": "cat_1::",
        "item_title": "Card",
        "quantity": quantity,
    });
    row.as_object().unwrap().clone()
}

fn plan(id: &str, kind: &str) -> Value {
    json!({
        "lineId": id,
        "lineType": kind,
        "productId": "cat_1::",
        "selectedOffer": null,
        "productOfferTargets": [],
        "fallbackListing": null,
        "skippedReasons": [],
    })
}

fn offer(id: &str, quantity: i64) -> Value {
    json!({
        "offerId": id,
        "listingId": format!("lst_of_{id}"),
        "feeQuoteFingerprint": format!("fee_of_{id}"),
        "quantity": quantity,
    })
}

fn listing(cap: i64) -> Value {
    json!({
        "inventoryItemId": "inv_1",
        "priceAmount": "5.00",
        "priceCurrencyCode": "USD",
        "quantityCap": cap,
    })
}

/// A line for an Offer, and one for a product of which two Offers take three and one is listed.
fn lines() -> [(Row, Value, &'static str); 2] {
    let mut selected = plan("sll_1", SELECTED);
    selected["selectedOffer"] = offer("off_1", 1);
    let mut mixed = plan("sll_2", "product");
    mixed["productOfferTargets"] = json!([offer("off_2", 2), offer("off_3", 1)]);
    mixed["fallbackListing"] = listing(1);
    [
        (
            row("sll_1", SELECTED, json!("off_1"), 1),
            selected,
            SELECTED,
        ),
        (row("sll_2", "product", Value::Null, 5), mixed, MATCHED),
    ]
}

async fn handed(steps: &Asked) -> Result<Handoff, Interrupted> {
    let lines = lines();
    let lines: Vec<Reviewed<'_>> = lines
        .iter()
        .map(|(line, plan, action)| Reviewed { line, plan, action })
        .collect();
    handoff(steps, ID, &lines).await.unwrap()
}

#[tokio::test]
async fn every_step_has_the_name_the_typescript_gives_it() {
    let steps = Asked::default();
    let done = handed(&steps).await.unwrap();
    let key = |step: &str| digest(&[&format!(r#"["sell-confirm","slc_1","sll_2","{step}"]"#)]);
    let batch = json!([
        { "offerId": "off_2", "listingId": "lst_of_off_2" },
        { "offerId": "off_3", "listingId": "lst_of_off_3" },
    ]);
    let expected = [
        (
            "accept off_1",
            json!({
                "listingId": "lst_of_off_1",
                "feeQuoteFingerprint": "fee_of_off_1",
                "sourceActionKey": "sell-confirm:slc_1:sll_1:selected:off_1",
            }),
        ),
        (
            "accept off_2",
            json!({
                "listingId": "lst_of_off_2",
                "feeQuoteFingerprint": "fee_of_off_2",
                "sourceActionKey": "sell-confirm:slc_1:sll_2:match:off_2",
                "acceptanceBatchId": "offer-acceptance:slc_1:sll_2",
                "acceptanceBatchSize": 2,
                "acceptanceBatchOffers": batch,
            }),
        ),
        (
            "accept off_3",
            json!({
                "listingId": "lst_of_off_3",
                "feeQuoteFingerprint": "fee_of_off_3",
                "sourceActionKey": "sell-confirm:slc_1:sll_2:match:off_3",
                "acceptanceBatchId": "offer-acceptance:slc_1:sll_2",
                "acceptanceBatchSize": 2,
            }),
        ),
        (
            "create",
            json!({
                "idempotencyKey": key("create"),
                "inventoryItemId": "inv_1",
                "priceAmount": "5.00",
                "priceCurrencyCode": "USD",
                "quantityCap": 1,
                "listingIdOverride": "lst_slc_1_sll_2",
            }),
        ),
        (
            "publish lst_slc_1_sll_2",
            json!({ "idempotencyKey": key("publish"), "feeQuoteFingerprint": "fee" }),
        ),
    ];
    let expected = expected.map(|(name, body)| (name.to_owned(), body));
    assert_eq!(steps.steps(), expected);
    assert_eq!(done.completed, [json!("sll_1")]);
    assert_eq!(
        done.remaining,
        [json!({ "lineId": "sll_2", "quantity": 1 })]
    );
    let outcomes = json!([
        {
            "lineId": "sll_1",
            "itemTitle": "Card",
            "status": "completed",
            "action": "accepted-offer",
            "quantity": 1,
            "remainingQuantity": 0,
            "detail": "Card: confirmed.",
            "references": { "offerIds": ["off_1"] },
        },
        {
            "lineId": "sll_2",
            "itemTitle": "Card",
            "status": "partial",
            "action": "mixed",
            "quantity": 5,
            "remainingQuantity": 1,
            "detail": "Card: part of the quantity is confirmed. The rest stays in your Sell List.",
            "references": { "offerIds": ["off_2", "off_3"], "listingId": "lst_slc_1_sll_2" },
        },
    ]);
    assert_eq!(done.summary["lineOutcomes"], outcomes);
    assert_eq!(done.summary["acceptedOfferCount"], 3);
    assert_eq!(done.summary["publishedListingCount"], 1);
    assert_eq!(done.summary["sideEffects"], effects(true, true));
}

#[tokio::test]
async fn the_first_step_that_is_not_taken_ends_it_and_every_line_is_told() {
    let room = "seller_order_capacity_reached";
    for (step, code, status, is_stale, message) in [
        ("accept off_2", room, "not-attempted", false, "No."),
        ("accept off_3", room, "partial", false, "No."),
        (
            "accept off_2",
            "offer_already_accepted",
            "conflict",
            false,
            "No.",
        ),
        ("accept off_2", "", "ambiguous", false, "No."),
        (
            "accept off_2",
            "fee_quote_stale",
            "ambiguous",
            true,
            "Card: offer terms need refresh.",
        ),
        ("create", "fee_quote_stale", "ambiguous", false, "No."),
        (
            "create",
            "listing_quantity_reached",
            "partial",
            false,
            "No.",
        ),
        ("publish lst_slc_1_sll_2", "", "ambiguous", false, "No."),
    ] {
        let steps = Asked::refusing(step, code, "No.");
        let told = handed(&steps).await.unwrap_err();
        assert_eq!(steps.names().last().unwrap(), step);
        assert_eq!(
            (&*told.message, told.is_stale),
            (message, is_stale),
            "{step} {code}"
        );
        let first =
            json!({ "lineId": "sll_1", "status": "completed", "detail": "Card: confirmed." });
        let second = json!({ "lineId": "sll_2", "status": status, "detail": message });
        assert_eq!(told.lines, [first, second], "{step} {code}");
    }
    let steps = Asked::refusing("accept off_1", "managed_offer_held", "No.");
    let told = handed(&steps).await.unwrap_err();
    assert_eq!(told.message, format!("Card: {MANAGED}"));
    let pending =
        json!({ "lineId": "sll_2", "status": "not-attempted", "detail": "Not attempted." });
    assert_eq!(told.lines[1], pending);
}

#[tokio::test]
async fn nothing_was_sold_only_where_marketplace_refused_before_it_wrote() {
    for (step, code, is_so) in [
        ("accept off_1", "fee_quote_stale", true),
        ("accept off_1", "managed_offer_conflict", true),
        ("accept off_1", "seller_order_capacity_reached", true),
        ("accept off_1", "offer_already_accepted", true),
        // Around a commit, or nobody knows.
        ("accept off_1", "validation_failed", false),
        ("accept off_1", "", false),
        // The Offer of the line before was accepted, or one of its own.
        ("accept off_2", "fee_quote_stale", false),
        ("accept off_3", "seller_order_capacity_reached", false),
        ("create", "listing_quantity_reached", false),
    ] {
        let told = handed(&Asked::refusing(step, code, "No.")).await;
        assert_eq!(told.unwrap_err().sold_nothing, is_so, "{step} {code}");
    }
    let of = |code: &str, is_refused, unproven| {
        let missed = Missed {
            code: code.into(),
            words: "No.".into(),
            is_refused,
            unproven,
        };
        let stopped = interrupted(&missed, false);
        (stopped.sold_nothing, stopped.status, stopped.message)
    };
    let is = |sold_nothing, status, words: &str| (sold_nothing, status, words.to_owned());
    let listed = of("listing_price_below_fee", true, None);
    assert_eq!(listed, is(true, "ambiguous", "No."));
    let sold = of("listing_quantity_sold", true, None);
    assert_eq!(sold, is(false, "ambiguous", "No."));
    let held = of(BEFORE[2], false, None);
    assert_eq!(held, is(true, "not-attempted", "No."));
    let failed = of("listing_not_found", false, None);
    assert_eq!(failed, is(false, "ambiguous", INTERRUPTED));
    // An Offer that is accepted is never taken for one that is not.
    let elsewhere = of("", false, Some(Unproven::Elsewhere));
    assert_eq!(elsewhere, is(false, "conflict", ELSEWHERE));
    let unread = of(UNWRITTEN[0], true, Some(Unproven::Unread));
    assert_eq!(unread.0, false);
    assert_eq!(unread.2, UNCONFIRMED);
}

#[test]
fn a_seller_reads_only_what_was_written_for_them() {
    let of = |code: &str, words: &str, is_refused| {
        let missed = Missed {
            code: code.into(),
            words: words.into(),
            is_refused,
            unproven: None,
        };
        interrupted(&missed, false).message
    };
    assert_eq!(of("", "No.", true), "No.");
    assert_eq!(of("offer_already_accepted", "", true), INTERRUPTED);
    assert_eq!(of("internal_error", "No.", false), INTERRUPTED);
    assert_eq!(of("offer_order_admission_unavailable", "No.", false), "No.");
    assert_eq!(
        of("offer_order_admission_unavailable", "", false),
        INTERRUPTED
    );
}

#[tokio::test]
async fn a_listing_that_is_for_sale_already_was_published_before() {
    let steps = Asked::refusing("publish lst_slc_1_sll_2", "", "Listing is already active.");
    let done = handed(&steps).await.unwrap();
    assert_eq!(done.summary["publishedListingCount"], 1);
}

#[test]
fn a_line_is_sold_only_as_its_plan_says() {
    let of = |at: usize| lines().into_iter().nth(at).unwrap();
    let (line, selected, _) = of(0);
    assert_eq!(planned(&line, &selected, SELECTED), Some(1));
    for (path, value) in [
        ("/lineType", json!("product")),
        ("/productId", json!("cat_2::")),
        ("/selectedOffer", Value::Null),
        ("/selectedOffer/offerId", json!("off_9")),
        ("/productOfferTargets", json!([offer("off_2", 1)])),
        ("/fallbackListing", listing(1)),
    ] {
        let mut other = selected.clone();
        *other.pointer_mut(path).unwrap() = value;
        assert_eq!(planned(&line, &other, SELECTED), None, "{path}");
    }
    let (line, mixed, _) = of(1);
    assert_eq!(planned(&line, &mixed, MATCHED), Some(4));
    assert_eq!(planned(&line, &mixed, LISTED), None);
    assert_eq!(planned(&line, &mixed, "keep"), None);
    let mut listed = mixed;
    listed["productOfferTargets"] = json!([]);
    assert_eq!(planned(&line, &listed, LISTED), Some(1));
    assert_eq!(planned(&line, &listed, MATCHED), None);
}

#[test]
fn a_listing_is_named_by_the_confirmation_and_the_line() {
    assert_eq!(listing_id("slc_1", "sll_2"), "lst_slc_1_sll_2");
    assert_eq!(listing_id("a:b\u{1f600}", ""), "lst_a_b___unknown");
    let long = listing_id(&"a".repeat(90), "b");
    assert_eq!(long, format!("lst_{}_b", "a".repeat(80)));
}

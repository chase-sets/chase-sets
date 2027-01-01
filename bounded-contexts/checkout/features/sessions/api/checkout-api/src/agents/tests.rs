use super::*;

const LISTING: &str = "lst_1";
const NOW: &str = "2026-01-01T06:00:00.000Z";

fn row(value: Value) -> Row {
    match value {
        Value::Object(row) => row,
        _ => unreachable!(),
    }
}

fn ms(text: &str) -> i64 {
    match time::parse(text) {
        Parsed::Ms(ms) => ms,
        _ => unreachable!(),
    }
}

fn found(more: Value) -> Found {
    let mut session = row(json!({
        "session_id": "chk_1", "shipping_option": "standard", "optimization_goal": "lowest-total",
        "fulfillment_preview_snapshot": null, "order_ids": [], "payment_id": null, "cancelled_at": null,
        "handoff_expires_at": "2026-01-01T07:00:00.000Z",
        "lines": [{ "cartLineId": null, "listingId": LISTING, "itemTitle": "Card", "quantity": 2 }],
    }));
    session.extend(row(more));
    let (buyer, now) = ("acct_1".into(), ms(NOW));
    Found {
        session,
        buyer,
        now,
    }
}

fn quote(price: Value) -> Value {
    json!({
        "readyLineKeys": ["lst_1"], "unavailableLineKeys": [], "unavailableLines": [],
        "sellerGroups": [{ "lines": [{ "listingId": LISTING, "estimatedUnitPriceAmount": price }] }],
        "totals": { "itemSubtotalAmount": "7.50", "shippingAmount": "1.00", "salesTaxAmount": "0.00",
            "totalAmount": "8.50" },
    })
}

fn purchase(id: &str, more: Value) -> Purchase {
    let mut order = row(json!({
        "order_id": id, "status": "pending-payment", "ready_for_fulfillment_at": null,
        "display_reference": "CS-1", "item_subtotal_amount": "7.50", "shipping_charge_amount": "1.25",
        "sales_tax_amount": "0.00", "total_amount": "8.75",
    }));
    order.extend(row(more));
    let line = json!({ "listing_id": LISTING, "unit_price_amount": "3.75" });
    (order, vec![row(line)])
}

#[test]
fn a_checkout_is_named_by_an_id_of_ours() {
    for (id, is) in [
        (format!("chk_{}", "a".repeat(26)), true),
        (format!("chk_{}", "Z9".repeat(16)), true),
        (format!("chk_{}", "a".repeat(25)), false),
        (format!("chk_{}", "a".repeat(33)), false),
        (format!("chk_{}-", "a".repeat(28)), false),
        (format!("chk_{}\n", "a".repeat(28)), false),
        (format!("chk_{}", "\u{e9}".repeat(14)), false),
        ("a".repeat(30), false),
        (String::new(), false),
    ] {
        assert_eq!(is_checkout(&id), is, "{} bytes", id.len());
    }
}

#[test]
fn ordering_is_asked_only_what_may_still_be_bought() {
    let asked = found(json!({})).asks().unwrap();
    let line =
        json!({ "cartLineId": null, "listingId": LISTING, "itemTitle": "Card", "quantity": 2 });
    let expected = json!({
        "sourceType": "buy-now", "lines": [line], "checkoutSessionId": "chk_1",
        "shippingOption": "standard", "optimizationGoal": "lowest-total",
    });
    assert_eq!(asked, expected);
    // One without a line is asked all the same, and is refused there.
    let empty = found(json!({ "lines": [] })).asks().unwrap();
    assert_eq!(empty["lines"], json!([null]));
    for (more, is_asked) in [
        (json!({ "order_ids": ["ord_1"] }), false),
        (json!({ "cancelled_at": NOW }), false),
        (json!({ "handoff_expires_at": NOW }), false),
        (
            json!({ "handoff_expires_at": "2026-01-01T06:00:00.001Z" }),
            true,
        ),
        (json!({ "handoff_expires_at": null }), true),
        (
            json!({ "fulfillment_preview_snapshot": quote("3.75".into()) }),
            true,
        ),
    ] {
        assert_eq!(found(more.clone()).asks().is_some(), is_asked, "{more}");
    }
}

#[test]
fn a_checkout_is_as_far_as_its_orders_and_its_payment_are() {
    let ordered = |ids: Value| found(json!({ "order_ids": ids, "handoff_expires_at": NOW }));
    let state = |found: &Found, purchases: &[Purchase], paid: Option<&str>| {
        let payment = paid.map(|status| row(json!({ "status": status })));
        State::of(found, purchases, payment.as_ref(), None)
    };
    let is = |status, message| State { status, message };
    let cancelled = || json!({ "status": "cancelled" });
    let ready = || json!({ "ready_for_fulfillment_at": NOW });
    let (one, two) = (json!(["ord_1"]), json!(["ord_1", "ord_2"]));
    for (ids, purchases, paid, expected) in [
        (&one, vec![], None, is(ESCALATED, Some(NOT_PAID))),
        (
            &one,
            vec![json!({})],
            Some("failed"),
            is(ESCALATED, Some(NOT_PAID)),
        ),
        (
            &one,
            vec![json!({})],
            Some("pending-confirmation"),
            is(ESCALATED, Some(NOT_CONFIRMED)),
        ),
        (
            &one,
            vec![json!({})],
            Some("captured"),
            is("complete_in_progress", None),
        ),
        (&one, vec![ready()], Some("captured"), is(COMPLETED, None)),
        (
            &one,
            vec![cancelled()],
            Some("captured"),
            is(CANCELLED, None),
        ),
        (
            &two,
            vec![cancelled(), ready()],
            Some("captured"),
            is("complete_in_progress", None),
        ),
        // What one purchase says is not said of two.
        (
            &two,
            vec![ready()],
            Some("captured"),
            is("complete_in_progress", None),
        ),
        (&two, vec![cancelled()], None, is(ESCALATED, Some(NOT_PAID))),
        (&two, vec![ready(), ready()], None, is(COMPLETED, None)),
    ] {
        let purchases = purchases.into_iter().enumerate();
        let purchases = purchases.map(|(at, more)| purchase(&format!("ord_{}", at + 1), more));
        let purchases: Vec<Purchase> = purchases.collect();
        let told = state(&ordered(ids.clone()), &purchases, paid);
        assert_eq!(told, expected, "{ids} {} {paid:?}", purchases.len());
    }
    let other = [purchase("ord_9", ready())];
    let told = state(&ordered(one), &other, None);
    assert_eq!(told, is(ESCALATED, Some(NOT_PAID)));
}

#[test]
fn a_checkout_without_orders_is_as_what_ordering_says_of_it() {
    let state = |more: Value, preview: Option<Value>| {
        let State { status, message } = State::of(&found(more), &[], None, preview.as_ref());
        (status, message.map(|(code, _)| code))
    };
    let with = |name: &str, value: Value| {
        let mut quote = quote("3.75".into());
        quote[name] = value;
        Some(quote)
    };
    let not_paid = (ESCALATED, Some(NOT_PAID.0));
    let gone = ("incomplete", Some(UNAVAILABLE.0));
    assert_eq!(state(json!({}), Some(quote("3.75".into()))), not_paid);
    assert_eq!(state(json!({}), with("readyLineKeys", json!([]))), gone);
    assert_eq!(
        state(json!({}), with("unavailableLines", json!([{}]))),
        gone
    );
    assert_eq!(
        state(json!({}), with("unavailableLineKeys", json!(["l"]))),
        gone
    );
    let expired = json!({ "handoff_expires_at": NOW });
    assert_eq!(state(expired, None), (CANCELLED, Some(EXPIRED.0)));
    let cancelled = json!({ "cancelled_at": NOW, "handoff_expires_at": NOW });
    assert_eq!(state(cancelled, None), (CANCELLED, None));
}

fn told(found: &Found, quote: &Quote<'_>, purchases: &[Purchase], paid: Option<Value>) -> Value {
    let paid = paid.map(row);
    let state = State::of(found, purchases, paid.as_ref(), None);
    let own = "https://shop.example";
    let told = resource(found, &state, quote, purchases, paid.as_ref(), own);
    told.unwrap().into()
}

#[test]
fn an_agent_is_told_what_a_checkout_comes_to_and_where_it_goes_on() {
    let own = quote("3.75".into());
    let told = told(&found(json!({})), &Quote::Previewed(&own, None), &[], None);
    assert_eq!(
        told.to_string(),
        concat!(
            r#"{"id":"chk_1","status":"requires_escalation","currency":"USD","line_items":[{"id":"lst_1","#,
            r#""item":{"id":"lst_1","title":"Card","price":375},"quantity":2,"totals":[{"type":"subtotal","amount":750},"#,
            r#"{"type":"total","amount":750}]}],"totals":[{"type":"subtotal","amount":750},{"type":"fulfillment","amount":100},"#,
            r#"{"type":"tax","amount":0},{"type":"total","amount":850}],"#,
            r#""links":[{"type":"terms_of_service","url":"https://shop.example/terms"},"#,
            r#"{"type":"privacy_policy","url":"https://shop.example/privacy"}],"#,
            r#""messages":[{"type":"warning","code":"payment_required","content":"Payment is required to continue checkout."}],"#,
            r#""continue_url":"https://shop.example/checkout/buy/session/chk_1","expires_at":"2026-01-01T07:00:00.000Z"}"#
        )
    );
}

#[test]
fn only_the_page_to_go_on_at_names_a_usual_port() {
    let (own, found) = (quote("3.75".into()), found(json!({})));
    let quote = Quote::Previewed(&own, None);
    let state = State::of(&found, &[], None, None);
    let told = resource(
        &found,
        &state,
        &quote,
        &[],
        None,
        "https://shop.example:443",
    )
    .unwrap();
    let page = "https://shop.example:443/checkout/buy/session/chk_1";
    assert_eq!(told["continue_url"], page);
    assert_eq!(told["links"][0]["url"], "https://shop.example/terms");
    assert_eq!(told["links"][1]["url"], "https://shop.example/privacy");
}

#[test]
fn an_agent_is_told_which_orders_came_of_a_checkout() {
    let ready = json!({ "ready_for_fulfillment_at": NOW });
    let both = [purchase("ord_1", ready.clone()), purchase("ord_2", ready)];
    let bought = |ids: Value, purchases: &[Purchase], paid: Option<Value>| {
        let found = found(json!({ "order_ids": ids }));
        told(&found, &Quote::Bought(purchases), purchases, paid)
    };
    let one = bought(json!(["ord_1"]), &both[..1], None);
    assert_eq!(one["status"], COMPLETED);
    let order = json!({
        "id": "ord_1", "label": "CS-1", "permalink_url": "https://shop.example/account/purchases/ord_1",
    });
    assert_eq!(one["order"], order);
    assert_eq!(one["totals"][3]["amount"], 875);
    for name in ["messages", "continue_url", "expires_at"] {
        assert_eq!(one.get(name), None, "{name}");
    }
    let two = bought(json!(["ord_2", "ord_1"]), &both, None);
    assert_eq!(two["order"]["id"], "ord_2");
    let page = "https://shop.example/account/purchases";
    assert_eq!(two["order"]["permalink_url"], page);
    assert_eq!(two["totals"][0]["amount"], 1500);
    // It has six hours from now, whenever its agent was told to be done.
    let open = [purchase("ord_1", json!({}))];
    let paid = json!({ "status": "captured", "currency_code": " usd " });
    let open = bought(json!(["ord_1"]), &open, Some(paid));
    assert_eq!(open["status"], "complete_in_progress");
    assert_eq!(open["currency"], "USD");
    assert_eq!(open["expires_at"], "2026-01-01T12:00:00.000Z");
    assert_eq!(open.get("continue_url"), None);
}

#[test]
fn a_line_has_the_price_that_was_offered_or_else_the_one_of_a_quote() {
    let price = |more: Value, quote: &Quote<'_>| {
        let mut line = json!({ "listingId": LISTING, "itemTitle": "Card", "quantity": 1 });
        for (name, value) in row(more) {
            line[name] = value;
        }
        let found = found(json!({ "lines": [line] }));
        let told = self::line(&found, quote, 0, &found.lines()[0]);
        told.ok().map(|told| told["item"]["price"].clone())
    };
    let (own, other, none) = (quote("3.75".into()), quote("4".into()), quote(Value::Null));
    let previewed = |quote, other| Quote::Previewed(quote, other);
    let bought = [purchase("ord_1", json!({}))];
    let offer = json!({ "offerPriceAmount": "2.5" });
    assert_eq!(
        price(json!({}), &previewed(&own, Some(&other))),
        Some(375.into())
    );
    assert_eq!(
        price(json!({}), &previewed(&none, Some(&other))),
        Some(400.into())
    );
    assert_eq!(price(json!({}), &previewed(&none, None)), None);
    assert_eq!(price(json!({}), &Quote::Bought(&bought)), Some(375.into()));
    assert_eq!(
        price(offer.clone(), &Quote::Bought(&bought)),
        Some(250.into())
    );
    assert_eq!(price(offer, &previewed(&none, None)), Some(250.into()));
    for (more, name) in [
        (json!({ "listingId": null }), "no Listing"),
        (json!({ "offerPriceAmount": "" }), "an empty offer"),
        (json!({ "offerPriceAmount": "-1.00" }), "less than nothing"),
        (json!({ "offerPriceAmount": "1.005" }), "a part of a cent"),
        (json!({ "quantity": -1 }), "less than none"),
        (json!({ "quantity": 1.5 }), "a half"),
        (json!({ "quantity": i64::MAX }), "more than a number holds"),
    ] {
        assert_eq!(price(more, &previewed(&own, None)), None, "{name}");
    }
    let lacks = |more: Value, quote: &Value| found(more).lacks_a_price(quote);
    assert!(!lacks(json!({}), &own) && lacks(json!({}), &none));
    let offered = json!([{ "listingId": LISTING, "offerPriceAmount": "1" }, { "listingId": null }]);
    assert!(!lacks(json!({ "lines": offered }), &none));
}

#[test]
fn a_line_is_known_by_what_it_has() {
    let own = quote("3.75".into());
    let of = |more: Value| {
        let mut line = json!({ "listingId": LISTING, "quantity": 1 });
        for (name, value) in row(more) {
            line[name] = value;
        }
        let found = found(json!({ "lines": [line] }));
        let told = self::line(&found, &Quote::Previewed(&own, None), 0, &found.lines()[0]);
        let told = told.unwrap();
        (told["id"].clone(), told["item"]["title"].clone())
    };
    let is = |id: &str, title: &str| (id.into(), title.into());
    assert_eq!(of(json!({})), is(LISTING, LISTING));
    let named = json!({ "cartLineId": "cli_1", "itemTitle": null, "productSummary": "Holo" });
    assert_eq!(of(named), is("cli_1", "Holo"));
}

#[test]
fn what_nobody_can_add_up_is_not_told() {
    let sum = |amounts: [&str; 2]| {
        let purchases = amounts.map(|amount| purchase("ord_1", json!({ "total_amount": amount })));
        let told = Quote::Bought(&purchases).total("totalAmount", "total_amount");
        told.ok()
    };
    assert_eq!(sum(["1", " 2.5 "]), Some(350));
    assert_eq!(sum(["9999999999.99", "0.00"]), Some(999_999_999_999));
    for amounts in [["9999999999.99", "0.01"], ["1.00", "-1.00"], ["1.00", ""]] {
        assert_eq!(sum(amounts), None, "{amounts:?}");
    }
}

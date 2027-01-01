use crate::{
    orders::{self, *},
    provider::{self, Untold},
    shipped::{Refusal, Shipment},
    shipping::{self, Readiness, Sale, Status},
    totals::{self, Totals},
};
use chase_sets_channels_ebay::{Ebay, Environment};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

fn at(text: &str) -> i64 {
    let Parsed::Ms(at) = time::parse(text) else {
        panic!("{text}")
    };
    at
}

/// Puts each member of `changes` in `value`, and takes out those that are null.
fn change(value: &mut Value, changes: &Value) {
    let fields = value.as_object_mut().unwrap();
    for (name, change) in changes.as_object().unwrap() {
        if change.is_null() {
            fields.remove(name);
        } else {
            fields.insert(name.clone(), change.clone());
        }
    }
}

/// `ebayOrder` of `tests/ebay-order-fixtures.ts`, buyer details included.
fn order(id: &str, changes: Value, line: Value) -> Value {
    let mut order = json!({
        "orderId": id,
        "creationDate": "2026-12-20T10:00:00.000Z",
        "orderFulfillmentStatus": "NOT_STARTED",
        "orderPaymentStatus": "PAID",
        "cancelStatus": { "cancelState": "NONE_REQUESTED", "cancelRequests": [] },
        "buyer": {
            "username": "synthetic-buyer",
            "buyerRegistrationAddress": { "fullName": "Synthetic Buyer", "email": "x@y.test" },
        },
        "fulfillmentStartInstructions": [{
            "fulfillmentInstructionsType": "SHIP_TO",
            "ebaySupportedFulfillment": false,
            "shippingStep": {
                "shippingServiceCode": "USPSParcel",
                "shipTo": {
                    "fullName": "Synthetic Buyer",
                    "contactAddress": { "city": "Austin", "countryCode": "US" },
                },
            },
        }],
        "lineItems": [{
            "lineItemId": format!("{id}-line"),
            "legacyItemId": "123",
            "sku": "test",
            "quantity": 1,
            "lineItemCost": { "value": "15.00", "currency": "USD" },
        }],
    });
    change(&mut order["lineItems"][0], &line);
    change(&mut order, &changes);
    order
}

fn plain(id: &str) -> Value {
    order(id, json!({}), json!({}))
}

fn lines(page: &Value) -> Result<Page<Vec<Line>>, Trouble> {
    orders::parse(page, |order| Ok(order.lines))
}

fn only(order: Value) -> Line {
    let page = lines(&json!({ "total": 1, "orders": [order] })).unwrap();
    page.orders[0][0].clone()
}

fn line() -> Line {
    Line {
        order: "11-1".into(),
        item: "11-1-line".into(),
        listing: "123".into(),
        variation: Some(sha256("test")),
        quantity: Some(1),
        unit_price: Some("15.00".into()),
        sold_at: at("2026-12-20T10:00:00.000Z"),
        cancelled: false,
        refunded: Some(false),
    }
}

#[test]
fn a_line_keeps_what_a_sale_needs() {
    assert_eq!(only(plain("11-1")), line());
    let usd = |value: &str| json!({ "value": value, "currency": "USD" });
    for (changes, quantity, price) in [
        (
            json!({ "quantity": 3, "lineItemCost": usd("10.00") }),
            Some(3),
            Some("3.33"),
        ),
        (
            json!({ "quantity": 3, "lineItemCost": usd("20.00") }),
            Some(3),
            Some("6.67"),
        ),
        (
            json!({ "quantity": 2.0, "lineItemCost": usd(" 0.01 ") }),
            Some(2),
            Some("0.01"),
        ),
        (
            json!({ "discountedLineItemCost": usd("12.5") }),
            Some(1),
            Some("12.50"),
        ),
        (json!({ "discountedLineItemCost": [] }), Some(1), None),
        (
            json!({ "lineItemCost": { "value": "15.00", "currency": "GBP" } }),
            Some(1),
            None,
        ),
        (json!({ "lineItemCost": usd("-1.00") }), Some(1), None),
        (
            json!({ "lineItemCost": usd("10000000000.00") }),
            Some(1),
            None,
        ),
        (json!({ "lineItemCost": null }), Some(1), None),
        (json!({ "quantity": 0 }), None, None),
        (json!({ "quantity": 1.5 }), None, None),
        (json!({ "quantity": "1" }), None, None),
        (json!({ "quantity": 2_147_483_648_i64 }), None, None),
    ] {
        let read = only(order("11-1", json!({}), changes.clone()));
        let read = (read.quantity, read.unit_price.as_deref());
        assert_eq!(read, (quantity, price), "{changes}");
    }
    let unnamed = |sku: Value| only(order("11-1", json!({}), json!({ "sku": sku }))).variation;
    assert_eq!(
        [unnamed(json!(null)), unnamed(json!("")), unnamed(json!(7))],
        [None, None, None]
    );
}

#[test]
fn an_order_is_cancelled_once_ebay_finished_cancelling_it() {
    for (status, cancelled) in [
        (json!({ "cancelState": "NONE_REQUESTED" }), false),
        (json!({ "cancelState": "IN_PROGRESS" }), false),
        (json!({ "cancelState": "CANCELED" }), true),
        (json!(false), false),
        (json!(""), false),
    ] {
        let read = only(order("11-1", json!({ "cancelStatus": status }), json!({})));
        assert_eq!(read.cancelled, cancelled, "{status}");
    }
}

#[test]
fn a_page_whose_orders_cannot_be_told_apart_is_refused() {
    let empty = Page {
        total: 0,
        ids: vec![],
        orders: vec![],
    };
    assert_eq!(lines(&json!({ "total": 0 })), Ok(empty));
    let one = |changes: Value, line: Value| json!({ "total": 1, "orders": [order("11-1", changes, line)] });
    for page in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "total": -1, "orders": [] }),
        json!({ "total": 0.5, "orders": [] }),
        json!({ "total": 9_007_199_254_740_992_i64, "orders": [] }),
        json!({ "total": 1 }),
        json!({ "total": 0, "orders": null }),
        json!({ "total": 1, "orders": [null] }),
        one(json!({ "orderId": 11 }), json!({})),
        one(json!({ "orderId": "1 1" }), json!({})),
        one(json!({ "orderId": "1".repeat(129) }), json!({})),
        one(json!({ "creationDate": "soon" }), json!({})),
        one(json!({ "creationDate": 1 }), json!({})),
        one(json!({ "cancelStatus": "CANCELED" }), json!({})),
        one(json!({ "lineItems": {} }), json!({})),
        one(json!({}), json!({ "lineItemId": "" })),
        one(json!({}), json!({ "legacyItemId": null })),
    ] {
        assert_eq!(lines(&page), Err(Trouble::Unreadable), "{page}");
    }
}

fn usd(value: &str) -> Value {
    json!({ "value": value, "currency": "USD" })
}

fn price(changes: Value) -> Value {
    let mut price = json!({
        "priceSubtotal": usd("20.00"),
        "priceDiscount": usd("-2.00"),
        "deliveryCost": usd("4.50"),
        "total": usd("22.50"),
    });
    change(&mut price, &changes);
    price
}

fn totals(changes: Value) -> Totals {
    let mut order = order(
        "11-1",
        json!({ "pricingSummary": price(json!({})), "totalMarketplaceFee": usd("2.98") }),
        json!({}),
    );
    change(&mut order, &changes);
    let lines = [2, 1].map(|quantity| Line {
        quantity: Some(quantity),
        ..line()
    });
    totals::read(order.as_object().unwrap(), &lines)
}

#[test]
fn an_order_comes_to_its_items_and_delivery_after_discounts() {
    let read = Totals {
        gross: Some(2250),
        fees: Some(298),
        refund: Some(0),
        quantity: Some(3),
    };
    assert_eq!(totals(json!({})), read);
    for (changes, gross) in [
        (
            json!({ "deliveryDiscount": usd("-1.25"), "total": usd("21.25") }),
            Some(2125),
        ),
        (
            json!({ "deliveryDiscount": usd("1.25"), "total": usd("21.25") }),
            Some(2125),
        ),
        (
            json!({ "adjustment": usd("-3.00"), "total": usd("19.50") }),
            Some(1950),
        ),
        (
            json!({ "adjustment": usd("3.00"), "total": usd("25.50") }),
            Some(2550),
        ),
        (
            json!({ "adjustment": usd("3.00"), "total": usd("19.50") }),
            None,
        ),
        // eBay's total can hold tax or leave it out.
        (
            json!({ "tax": usd("1.80"), "total": usd("24.30") }),
            Some(2250),
        ),
        (json!({ "tax": usd("1.80") }), Some(2250)),
        (json!({ "tax": 7 }), None),
        (json!({ "total": usd("30.00") }), None),
        (json!({ "total": null }), None),
        (
            json!({ "priceSubtotal": { "value": "20.00", "currency": "GBP" } }),
            None,
        ),
    ] {
        let found = totals(json!({ "pricingSummary": price(changes.clone()) }));
        assert_eq!(found, Totals { gross, ..read }, "{changes}");
    }
    for changes in [
        json!({ "pricingSummary": null }),
        json!({ "pricingSummary": 7 }),
        json!({ "orderPaymentStatus": "PENDING" }),
        json!({ "orderPaymentStatus": "FAILED" }),
    ] {
        assert_eq!(
            totals(changes.clone()),
            Totals {
                gross: None,
                ..read
            },
            "{changes}"
        );
    }
    assert_eq!(totals(json!({ "totalMarketplaceFee": null })).fees, None);
    assert_eq!(
        totals(json!({ "totalMarketplaceFee": usd("0.00") })).fees,
        Some(0)
    );
    let order = plain("11-1");
    let unread = [
        Line {
            quantity: None,
            ..line()
        },
        line(),
    ];
    assert_eq!(
        totals::read(order.as_object().unwrap(), &unread).quantity,
        None
    );
}

#[test]
fn a_refund_is_counted_once_or_not_at_all() {
    let paid = |value: &str, more: Value| {
        let mut refund = json!({ "amount": usd(value) });
        change(&mut refund, &more);
        refund
    };
    let done = json!({ "refundStatus": "REFUNDED" });
    let failed = json!({ "refundStatus": "FAILED" });
    let one = json!({ "refundId": "r-1" });
    let two = json!({ "refundId": "r-2" });
    let named = json!({ "refundReferenceId": "ref-1" });
    let both = |name: &Value, status: &Value| {
        let mut both = name.clone();
        change(&mut both, status);
        both
    };
    for (whole, parts, refund) in [
        (
            json!([paid("5.00", done.clone())]),
            vec![json!([]), json!([])],
            Some(500),
        ),
        (
            json!([]),
            vec![json!([paid("5.00", json!({}))]), json!([])],
            Some(500),
        ),
        // Two lines without a refund of the order's.
        (
            json!([]),
            vec![
                json!([paid("5.00", one.clone())]),
                json!([paid("3.00", one.clone())]),
            ],
            Some(800),
        ),
        (
            json!([paid("5.00", both(&one, &done))]),
            vec![json!([paid("5.00", one.clone())])],
            Some(500),
        ),
        (
            json!([paid("5.00", both(&named, &done))]),
            vec![json!([paid("5.00", named.clone())])],
            Some(500),
        ),
        (
            json!([paid("8.00", both(&one, &done))]),
            vec![
                json!([paid("5.00", one.clone())]),
                json!([paid("3.00", one.clone())]),
            ],
            Some(800),
        ),
        // It returned delivery too.
        (
            json!([paid("9.00", both(&one, &done))]),
            vec![json!([paid("5.00", one.clone())])],
            Some(900),
        ),
        (
            json!([paid("5.00", both(&one, &done))]),
            vec![json!([paid("2.00", two.clone())])],
            Some(700),
        ),
        (json!([paid("-5.00", done.clone())]), vec![], Some(500)),
        (
            json!([paid("9.00", failed.clone())]),
            vec![json!([])],
            Some(0),
        ),
        (
            json!([paid("9.00", both(&one, &failed))]),
            vec![json!([paid("9.00", one.clone())])],
            Some(0),
        ),
        (
            json!([
                paid("9.00", both(&one, &failed)),
                paid("2.00", both(&two, &done))
            ]),
            vec![
                json!([paid("9.00", one.clone())]),
                json!([paid("2.00", two.clone())]),
            ],
            Some(200),
        ),
        (
            json!([paid("5.00", done.clone())]),
            vec![json!([paid("5.00", json!({}))])],
            None,
        ),
        (
            json!([paid("5.00", both(&one, &done))]),
            vec![json!([paid("2.00", json!({}))])],
            None,
        ),
        (
            json!([paid("9.00", failed.clone())]),
            vec![json!([paid("9.00", one.clone())])],
            None,
        ),
        (
            json!([paid("5.00", both(&one, &done))]),
            vec![json!([paid("6.00", one.clone())])],
            None,
        ),
        (json!([done.clone()]), vec![], None),
        (json!([]), vec![json!([one.clone()])], None),
        (
            json!([{ "amount": { "value": "5.00", "currency": "GBP" } }]),
            vec![],
            None,
        ),
        (json!({ "amount": usd("5.00") }), vec![], None),
        // Names are compared as JavaScript compares them.
        (
            json!([paid("5.00", json!({ "refundId": 1 }))]),
            vec![json!([paid("5.00", json!({ "refundId": 1.0 }))])],
            Some(500),
        ),
        (
            json!([paid("5.00", json!({ "refundId": {} }))]),
            vec![json!([paid("5.00", json!({ "refundId": {} }))])],
            Some(1000),
        ),
        (
            json!([paid("5.00", json!({ "refundId": "" }))]),
            vec![json!([paid("5.00", json!({ "refundId": "" }))])],
            None,
        ),
    ] {
        let parts: Vec<_> = parts
            .into_iter()
            .map(|refunds| json!({ "refunds": refunds }))
            .collect();
        let changes = json!({ "paymentSummary": { "refunds": whole }, "lineItems": parts });
        assert_eq!(totals(changes.clone()).refund, refund, "{changes}");
    }
    for status in ["FULLY_REFUNDED", "PARTIALLY_REFUNDED"] {
        let read = totals(json!({ "orderPaymentStatus": status }));
        assert_eq!((read.gross, read.refund), (Some(2250), None));
    }
}

/// The cases of "a line refunded in full" in `tests/ebay-orders.test.ts`.
#[test]
fn a_line_is_refunded_once_ebay_says_the_buyer_has_all_it_cost() {
    let with = |mut value: Value, changes: Value| {
        change(&mut value, &changes);
        value
    };
    let named = |value: &str, id: &str| json!({ "refundId": id, "amount": usd(value) });
    let waiting = |value: &str| named(value, "r-1");
    let date = json!({ "refundDate": "2026-12-21T10:00:00.000Z" });
    let refund = |value: &str| with(waiting(value), date.clone());
    let other = |value: &str| with(named(value, "r-2"), date.clone());
    let status = |status: &str| json!({ "refundStatus": status });
    let listed = |more: Value| {
        let refund = with(json!({ "refundId": "r-1", "amount": usd("15.00") }), more);
        json!({ "paymentSummary": { "refunds": [refund] } })
    };
    let unnamed = |status: &str| listed(json!({ "refundId": null, "refundStatus": status }));
    let paid = |status: Value| json!({ "orderPaymentStatus": status });
    let partly = paid(json!("PARTIALLY_REFUNDED"));
    let delivery = |cost: &str| json!({ "pricingSummary": { "deliveryCost": usd(cost) } });
    let free = json!({ "pricingSummary": {
        "deliveryCost": usd("1.32"),
        "deliveryDiscount": usd("-1.32"),
    } });
    let costs = |value: &str| json!({ "lineItemCost": usd(value) });
    let no = || json!({});
    let (yes, not, unsaid) = (Some(true), Some(false), None);
    for (refunds, order_says, line_says, refunded) in [
        // Every line of an order eBay calls fully refunded, however it lists the refund.
        (json!([]), paid(json!("FULLY_REFUNDED")), no(), yes),
        (json!(7), paid(json!("FULLY_REFUNDED")), no(), yes),
        // Its price, with delivery kept, in two refunds, or after a discount.
        (json!([refund("15.00")]), delivery("4.50"), no(), yes),
        (json!([refund("10.00"), other("5.00")]), no(), no(), yes),
        (
            json!([refund("12.00")]),
            no(),
            json!({ "discountedLineItemCost": usd("12.00") }),
            yes,
        ),
        // Beside another that failed or waits.
        (
            json!([refund("15.00")]),
            listed(json!({ "refundId": "r-2", "refundStatus": "FAILED" })),
            no(),
            yes,
        ),
        (
            json!([refund("15.00"), named("4.00", "r-2")]),
            no(),
            no(),
            yes,
        ),
        // Its order, or it, says that it was issued.
        (
            json!([waiting("15.00")]),
            listed(status("REFUNDED")),
            no(),
            yes,
        ),
        (
            json!([with(waiting("15.00"), status("REFUNDED"))]),
            no(),
            no(),
            yes,
        ),
        (
            json!([refund("1.82")]),
            delivery("1.32"),
            costs("0.50"),
            yes,
        ),
        (json!([refund("1.00")]), free, costs("1.00"), yes),
        // Nothing, part of it, or what may be only its delivery.
        (json!([]), no(), no(), not),
        (json!(null), no(), no(), not),
        (json!([refund("14.99")]), no(), no(), not),
        (json!([refund("5.00")]), no(), json!({ "quantity": 3 }), not),
        (
            json!([refund("1.32")]),
            delivery("1.32"),
            costs("0.50"),
            not,
        ),
        // One that failed or waits.
        (
            json!([with(refund("15.00"), status("FAILED"))]),
            partly.clone(),
            no(),
            not,
        ),
        (
            json!([with(refund("15.00"), status("PENDING"))]),
            no(),
            no(),
            not,
        ),
        (
            json!([refund("15.00")]),
            listed(status("FAILED")),
            no(),
            not,
        ),
        (
            json!([refund("15.00")]),
            listed(status("PENDING")),
            no(),
            not,
        ),
        (json!([waiting("15.00")]), partly.clone(), no(), not),
        (
            json!([refund("10.00"), named("5.00", "r-2")]),
            no(),
            no(),
            not,
        ),
        // Too little, whatever comes of the rest.
        (
            json!([refund("5.00"), with(other("5.00"), status("HELD"))]),
            no(),
            no(),
            not,
        ),
        // One that names no line.
        (
            json!([]),
            with(listed(status("REFUNDED")), partly.clone()),
            no(),
            not,
        ),
        // What does not say.
        (json!([refund("15.00")]), unnamed("FAILED"), no(), unsaid),
        (json!([refund("15.00")]), unnamed("PENDING"), no(), unsaid),
        (
            json!([refund("15.00")]),
            listed(status("HELD")),
            no(),
            unsaid,
        ),
        (json!([refund("15.00")]), listed(no()), no(), unsaid),
        (
            json!([with(refund("15.00"), status("HELD"))]),
            no(),
            no(),
            unsaid,
        ),
        (
            json!([with(refund("15.00"), status(""))]),
            no(),
            no(),
            unsaid,
        ),
        (
            json!([with(waiting("15.00"), json!({ "refundDate": "soon" }))]),
            no(),
            no(),
            unsaid,
        ),
        (
            json!([with(waiting("15.00"), json!({ "refundDate": 1 }))]),
            no(),
            no(),
            unsaid,
        ),
        (
            json!([refund("10.00"), with(other("5.00"), status("HELD"))]),
            no(),
            no(),
            unsaid,
        ),
        (
            json!([with(refund("15.00"), json!({ "amount": null }))]),
            no(),
            no(),
            unsaid,
        ),
        (
            json!([with(
                refund("15.00"),
                json!({ "amount": { "value": "15.00", "currency": "GBP" } })
            )]),
            no(),
            no(),
            unsaid,
        ),
        (refund("15.00"), no(), no(), unsaid),
        (
            json!([refund("15.00")]),
            json!({ "paymentSummary": { "refunds": {} } }),
            no(),
            unsaid,
        ),
        (
            json!([refund("15.00")]),
            no(),
            json!({ "lineItemCost": null }),
            unsaid,
        ),
        (
            json!([refund("15.00")]),
            json!({ "pricingSummary": { "deliveryCost": 7 } }),
            no(),
            unsaid,
        ),
        (json!([]), partly.clone(), no(), unsaid),
        (json!([]), paid(json!(null)), no(), unsaid),
    ] {
        let line = with(line_says, json!({ "refunds": refunds }));
        let read = only(order("11-1", order_says.clone(), line.clone()));
        assert_eq!(read.refunded, refunded, "{order_says} {line}");
    }
    // Another line's refund explains the order's status, and so may a list that is not one.
    for refunds in [json!([refund("15.00")]), json!("?")] {
        let mut whole = order("11-1", partly.clone(), json!({}));
        let second = with(whole["lineItems"][0].clone(), json!({ "refunds": refunds }));
        whole["lineItems"].as_array_mut().unwrap().push(second);
        assert_eq!(only(whole).refunded, not);
    }
}

#[test]
fn a_refund_asks_about_a_sale_once_until_it_is_undone() {
    let links = [Link {
        listing: "123".into(),
        variation: sha256("test"),
        counted_from: at("2026-12-20T08:00:00.000Z"),
        sales_from: at("2026-12-20T09:00:00.000Z"),
    }];
    let says = |refunded| Line { refunded, ..line() };
    let cancels = |refunded| Line {
        cancelled: true,
        ..says(refunded)
    };
    let two = |refunded| Line {
        quantity: Some(2),
        ..says(refunded)
    };
    let (back, paid, unsaid) = (Some(true), Some(false), None);
    let sale = |state, detail: Option<&str>, checked| Stored {
        state,
        detail: detail.map(str::to_owned),
        variation: Some(sha256("test")),
        quantity: Some(1),
        unit_price: Some("15.00".into()),
        cancelled: false,
        checked,
    };
    let over = |stored: Stored| Stored {
        cancelled: true,
        ..stored
    };
    let (changed, refunded) = (Some(QUANTITY_CHANGED), Some(REFUNDED));
    let keeps = |line: Line, stored: &Stored, given_up| {
        let read = plan(&line, &links, Some(stored), given_up);
        assert_eq!(read, Plan::Keep, "{line:?} {stored:?} {given_up}");
    };
    let becomes = |line: Line, stored: &Stored, given_up, after: Stored| {
        let read = plan(&line, &links, Some(stored), given_up);
        assert_eq!(read, Plan::Store(after), "{line:?} {stored:?} {given_up}");
    };
    for state in [State::Recording, State::Recorded] {
        let kept = |detail, checked| sale(state, detail, checked);
        for (detail, checked) in [
            (None, false),
            (None, true),
            (changed, false),
            (changed, true),
        ] {
            becomes(
                says(back),
                &kept(detail, checked),
                false,
                kept(refunded, false),
            );
        }
        becomes(two(back), &kept(None, false), false, kept(refunded, false));
        // Neither the same refund, an unclear answer nor another count asks again.
        for checked in [false, true] {
            for line in [says(back), says(unsaid), two(back), two(unsaid)] {
                keeps(line, &kept(refunded, checked), false);
            }
            // A cancellation is noted, and an answer already given stays.
            let both = over(kept(refunded, checked));
            becomes(cancels(back), &kept(refunded, checked), false, both.clone());
            becomes(cancels(paid), &kept(refunded, checked), false, both.clone());
            keeps(says(paid), &both, false);
            keeps(says(paid), &both, true);
            // The cancellation came first.
            let cancelled = over(kept(None, checked));
            for line in [says(back), says(paid), two(paid)] {
                keeps(line, &cancelled, true);
            }
        }
        becomes(
            cancels(back),
            &kept(None, true),
            false,
            over(kept(None, false)),
        );
        // It did not go through after all.
        becomes(says(paid), &kept(refunded, false), false, kept(None, false));
        for (line, checked, given_up) in [
            (says(paid), true, false),
            (says(paid), false, true),
            (two(paid), false, false),
        ] {
            becomes(
                line,
                &kept(refunded, checked),
                given_up,
                kept(changed, false),
            );
        }
        // Shipping gave the order up for a refund this line never showed.
        for checked in [false, true] {
            becomes(says(paid), &kept(None, checked), true, kept(changed, false));
            keeps(says(paid), &kept(changed, checked), true);
            keeps(says(unsaid), &kept(None, checked), true);
        }
        becomes(says(back), &kept(None, false), true, kept(refunded, false));
        becomes(
            cancels(paid),
            &kept(None, false),
            true,
            over(kept(None, false)),
        );
    }

    // Whether it was sent is not known, so a sale first seen after its refund still leaves
    // stock.
    let pending = |detail| sale(State::Pending, detail, false);
    let read = |line: Line| plan(&line, &links, None, false);
    assert_eq!(read(says(back)), Plan::Store(pending(refunded)));
    assert_eq!(read(says(unsaid)), Plan::Store(pending(None)));
    becomes(says(back), &pending(None), false, pending(refunded));
    becomes(says(paid), &pending(refunded), false, pending(None));
    for line in [says(back), says(unsaid)] {
        keeps(line, &pending(refunded), false);
    }
    keeps(says(paid), &pending(None), true);
    keeps(says(back), &sale(State::Pending, None, true), false);
    let more = Stored {
        quantity: Some(2),
        ..pending(refunded)
    };
    becomes(two(unsaid), &pending(refunded), false, more);
    // Only a sale that is to be recorded notes it.
    let early = Line {
        sold_at: links[0].sales_from - 1,
        ..says(back)
    };
    assert_eq!(
        read(early.clone()),
        Plan::Store(sale(State::InCheck, None, false))
    );
    keeps(early, &sale(State::InCheck, None, false), false);
    let unread = Line {
        quantity: None,
        ..says(back)
    };
    let Plan::Store(refused) = read(unread) else {
        panic!("not kept")
    };
    assert_eq!(refused.detail.as_deref(), Some(AMOUNT_UNREADABLE));
}

/// What no statement says. Read what changed before a pin is moved.
#[test]
fn the_refund_rules_are_the_incumbents() {
    let orders = include_str!("../../../domain/orders.ts");
    let between = |text: &'static str, from: &str, to: &str| {
        let rest = text.split_once(from).unwrap().1;
        rest.split_once(to).unwrap().0
    };
    for (name, text, pin) in [
        (
            "planEbayOrderLine",
            between(
                orders,
                "function classify(",
                "export type EbayOrderProgress",
            ),
            "36109c910cc8fc5ed84c63c768ff36934cd505ceac92c368541181deda1e1f8a",
        ),
        (
            "refunds.ts",
            include_str!("../../../domain/refunds.ts"),
            "62453809d1698c44cee0d7dc61e1ad433dd8ec08a0efb14e729599d25febf3e0",
        ),
        (
            "lineReadiness",
            between(
                include_str!("../../../domain/shipping.ts"),
                "function lineReadiness(",
                "\n}\n",
            ),
            "c634c9f300e384e5700553d727559199ef58da302f819fbf0c1ec51e568d0156",
        ),
        (
            "endedAs",
            between(
                include_str!("../../../read-model/shipping.ts"),
                "function endedAs(",
                "\n}\n",
            ),
            "951fc62fa1723bc06a8fda235269f1a483073eae9f2b0e0b654d3052b1249318",
        ),
    ] {
        assert_eq!(sha256(text), pin, "{name}");
    }
    assert!(orders.contains("refunded: ebayLineRefunded(order, line),"));
}

#[test]
fn a_read_of_a_line_changes_what_the_incumbent_changes() {
    let plan = |line: &Line, links: &[Link], stored: Option<&Stored>| {
        orders::plan(line, links, stored, false)
    };
    let link = Link {
        listing: "123".into(),
        variation: sha256("test"),
        counted_from: at("2026-12-20T08:00:00.000Z"),
        sales_from: at("2026-12-20T09:00:00.000Z"),
    };
    let links = [link.clone()];
    let other = Some(sha256("other"));
    let pending = Stored {
        state: State::Pending,
        detail: None,
        variation: Some(sha256("test")),
        quantity: Some(1),
        unit_price: Some("15.00".into()),
        cancelled: false,
        checked: false,
    };
    assert_eq!(plan(&line(), &links, None), Plan::Store(pending.clone()));
    for other in [
        Line {
            listing: "999".into(),
            ..line()
        },
        Line {
            variation: other.clone(),
            ..line()
        },
        Line {
            sold_at: link.counted_from - 1,
            ..line()
        },
        Line {
            cancelled: true,
            ..line()
        },
    ] {
        assert_eq!(plan(&other, &links, None), Plan::Keep);
    }
    for (asks, state, detail) in [
        (
            Line {
                sold_at: link.sales_from - 1,
                ..line()
            },
            State::InCheck,
            None,
        ),
        (
            Line {
                variation: None,
                ..line()
            },
            State::Unmapped,
            Some(SKU_MISSING),
        ),
        (
            Line {
                unit_price: None,
                ..line()
            },
            State::Refused,
            Some(AMOUNT_UNREADABLE),
        ),
        (
            Line {
                quantity: None,
                ..line()
            },
            State::Refused,
            Some(AMOUNT_UNREADABLE),
        ),
    ] {
        let Plan::Store(stored) = plan(&asks, &links, None) else {
            panic!("{asks:?}")
        };
        assert_eq!((stored.state, stored.detail.as_deref()), (state, detail));
    }

    // eBay names the SKU only later, or another one, or leaves it out again.
    let unnamed = Stored {
        state: State::Unmapped,
        detail: Some(SKU_MISSING.into()),
        variation: None,
        ..pending.clone()
    };
    let without = Line {
        variation: None,
        ..line()
    };
    let elsewhere = Line {
        variation: other.clone(),
        ..line()
    };
    assert_eq!(plan(&without, &links, Some(&unnamed)), Plan::Keep);
    assert_eq!(
        plan(&line(), &links, Some(&unnamed)),
        Plan::Store(pending.clone())
    );
    assert_eq!(plan(&elsewhere, &links, Some(&unnamed)), Plan::Drop);
    assert_eq!(plan(&elsewhere, &links, Some(&pending)), Plan::Drop);
    let two = [
        link.clone(),
        Link {
            variation: sha256("other"),
            ..link
        },
    ];
    assert_eq!(
        plan(&elsewhere, &two, Some(&pending)),
        Plan::Store(Stored {
            variation: other,
            ..pending.clone()
        })
    );
    assert_eq!(plan(&without, &links, Some(&pending)), Plan::Keep);
    assert_eq!(
        plan(
            &Line {
                quantity: Some(2),
                ..without
            },
            &links,
            Some(&pending)
        ),
        Plan::Store(Stored {
            quantity: Some(2),
            ..pending.clone()
        })
    );

    for name in [
        "pending",
        "recording",
        "recorded",
        "unmapped",
        "refused",
        "in-check",
    ] {
        let state = State::named(name).unwrap();
        assert_eq!(state.as_str(), name);
        let stored = Stored {
            state,
            ..pending.clone()
        };
        assert_eq!(plan(&line(), &links, Some(&stored)), Plan::Keep);
    }
    let answered = Stored {
        state: State::Refused,
        checked: true,
        ..pending.clone()
    };
    let more = Line {
        quantity: Some(2),
        unit_price: Some("14.00".into()),
        ..line()
    };
    assert_eq!(plan(&more, &links, Some(&answered)), Plan::Keep);

    // Once Inventory was given a sale, a difference asks the seller.
    let cancelled = Line {
        cancelled: true,
        ..line()
    };
    assert_eq!(plan(&cancelled, &links, Some(&pending)), Plan::Drop);
    for state in [State::Recording, State::Recorded] {
        let answered = Stored {
            state,
            checked: true,
            ..pending.clone()
        };
        let gone = Stored {
            cancelled: true,
            checked: false,
            ..answered.clone()
        };
        assert_eq!(
            plan(&cancelled, &links, Some(&answered)),
            Plan::Store(gone.clone())
        );
        assert_eq!(plan(&cancelled, &links, Some(&gone)), Plan::Keep);
        let recorded = Stored {
            state,
            ..pending.clone()
        };
        let changed = Stored {
            detail: Some(QUANTITY_CHANGED.into()),
            ..recorded.clone()
        };
        assert_eq!(
            plan(&more, &links, Some(&recorded)),
            Plan::Store(changed.clone())
        );
        assert_eq!(plan(&more, &links, Some(&changed)), Plan::Keep);
        let unread = Line {
            quantity: None,
            ..line()
        };
        assert_eq!(plan(&unread, &links, Some(&recorded)), Plan::Keep);
    }
}

#[test]
fn orders_are_read_without_a_gap_and_again_for_a_month() {
    let now = at("2026-12-20T12:00:00Z");
    let first = Progress {
        counted_from: at("2026-12-01T00:00:00Z"),
        read_through: None,
        recheck_through: None,
        recheck_started: None,
    };
    let (mut progress, mut end) = (first, first.counted_from);
    for _ in 0..40 {
        if end >= now {
            break;
        }
        let window = progress.window(now).unwrap();
        assert_eq!(window.kind, Kind::New);
        assert!(window.from <= end && window.to > end && window.to - window.from <= WINDOW);
        end = window.to;
        progress = progress.after(window, now);
    }
    assert_eq!(progress.read_through, Some(now));

    let read = Progress {
        read_through: Some(now - POLL),
        recheck_started: Some(now),
        ..first
    };
    let window = Window {
        kind: Kind::New,
        from: now - POLL - DAY,
        to: now,
    };
    assert_eq!(read.window(now), Some(window));
    assert_eq!(read.window(now - 1), None);

    let counted_from = at("2026-10-01T00:00:00Z");
    let (mut progress, mut end) = (
        Progress {
            counted_from,
            read_through: Some(now),
            ..first
        },
        now - RECHECK_BACK,
    );
    while let Some(window) = progress.window(now) {
        assert_eq!((window.kind, window.from), (Kind::Recheck, end));
        end = window.to;
        progress = progress.after(window, now);
    }
    // The last day belongs to the ordinary read.
    assert_eq!(end, now - DAY);
    let done = Progress {
        counted_from,
        read_through: Some(now),
        recheck_through: None,
        recheck_started: Some(now),
    };
    assert_eq!(progress, done);
    let tomorrow = Progress {
        read_through: Some(now + DAY),
        ..done
    };
    assert_eq!(tomorrow.window(now + DAY).unwrap().kind, Kind::Recheck);
    // Nothing counts yet.
    assert_eq!(
        Progress {
            counted_from: now,
            ..first
        }
        .window(now),
        None
    );

    let waits = [1, 2, 3, 6, 7, 50].map(|failures| orders::retry(failures) / 60_000);
    assert_eq!(waits, [1, 2, 4, 32, 60, 60]);
}

#[test]
fn a_sale_is_known_by_the_incumbent_key() {
    let key = sale_key(Environment::Production, "binding-a", "11-1", "22");
    let line = r#"["ebay-order-line/v1","11-1","22"]"#;
    assert_eq!(
        key,
        json!({
            "version": "v1",
            "providerKey": "ebay",
            "sellerEnvironmentLineage": r#"["ebay-seller/v1","production","binding-a"]"#,
            "orderLineIdentity": line,
        })
    );
    assert_eq!(line_item("11-1", line).as_deref(), Some("22"));
    for (order, identity) in [
        ("11-2", line),
        ("11-1", "line-1"),
        ("11-1", "7"),
        ("11-1", r#"["ebay-order-line/v1","11-1",22]"#),
        ("11-1", r#"["ebay-order-line/v2","11-1","22"]"#),
    ] {
        assert_eq!(line_item(order, identity), None);
    }
}

fn open(changes: Value) -> shipping::Open {
    let page = json!({ "total": 1, "orders": [order("11-1", changes, json!({}))] });
    shipping::parse(&page).unwrap().orders[0].clone()
}

fn instructions(step: Value, instruction: Value) -> Value {
    let mut to = json!({ "shipTo": { "contactAddress": { "countryCode": "US" } } });
    change(&mut to, &step);
    let mut with = json!({ "fulfillmentInstructionsType": "SHIP_TO", "shippingStep": to });
    change(&mut with, &instruction);
    json!({ "fulfillmentStartInstructions": [with] })
}

#[test]
fn an_open_order_stands_where_the_incumbent_has_it() {
    let paid = json!({ "deliveryCost": usd("5.00"), "deliveryDiscount": usd("-1.25") });
    let read = open(json!({ "pricingSummary": paid }));
    assert_eq!(
        read,
        shipping::Open {
            order: "11-1".into(),
            ordered_at: at("2026-12-20T10:00:00.000Z"),
            status: Status::Active,
            standing: Readiness::Ready,
            shipping: "standard",
            label: "tracked",
            lines: vec![line()],
            shipping_amount: "3.75".into(),
        }
    );
    let ship = instructions(json!({}), json!({}));
    let twice = json!([
        ship["fulfillmentStartInstructions"][0],
        ship["fulfillmentStartInstructions"][0]
    ]);
    for (changes, status, standing) in [
        (
            json!({ "cancelStatus": { "cancelState": "CANCELED" } }),
            "cancelled",
            "ready",
        ),
        (
            json!({ "orderPaymentStatus": "FULLY_REFUNDED" }),
            "refunded",
            "waiting",
        ),
        (
            json!({ "cancelStatus": { "cancelState": "IN_PROGRESS" } }),
            "active",
            "cancel-requested",
        ),
        (
            json!({ "orderPaymentStatus": "PENDING" }),
            "active",
            "waiting",
        ),
        (
            json!({ "orderPaymentStatus": "PARTIALLY_REFUNDED" }),
            "active",
            "ready",
        ),
        (
            json!({ "orderFulfillmentStatus": "IN_PROGRESS" }),
            "active",
            "on-ebay",
        ),
        (
            instructions(
                json!({}),
                json!({ "fulfillmentInstructionsType": "PREPARE_FOR_PICKUP" }),
            ),
            "active",
            "on-ebay",
        ),
        (
            json!({ "fulfillmentStartInstructions": null }),
            "active",
            "on-ebay",
        ),
        (
            json!({ "fulfillmentStartInstructions": twice }),
            "active",
            "on-ebay",
        ),
    ] {
        let read = open(changes.clone());
        assert_eq!(
            (read.status.as_str(), read.standing.as_str()),
            (status, standing),
            "{changes}"
        );
    }
    for (service, option, label) in [
        (json!("USPSParcel"), "standard", "tracked"),
        (json!("USPSPriority"), "expedited", "tracked"),
        (json!("UPS3rdDay"), "expedited", "tracked"),
        (json!("UPS2ndDay"), "expedited", "tracked"),
        (json!("US_eBayStandardEnvelope"), "standard", "channel"),
        (json!("USPSExpressMail"), "expedited", "channel"),
        (json!("UPSNextDay"), "standard", "channel"),
        (json!(null), "standard", "tracked"),
    ] {
        let read = open(instructions(
            json!({ "shippingServiceCode": service }),
            json!({}),
        ));
        assert_eq!((read.shipping, read.label), (option, label), "{service}");
    }
    let abroad = json!({ "contactAddress": { "countryCode": "CA" } });
    for changes in [
        instructions(json!({}), json!({ "ebaySupportedFulfillment": true })),
        json!({ "program": { "authenticityVerification": { "status": "PENDING" } } }),
        instructions(json!({ "shipTo": abroad }), json!({})),
        instructions(json!({ "shipTo": null }), json!({})),
    ] {
        assert_eq!(open(changes.clone()).label, "channel", "{changes}");
    }
    assert_eq!(
        open(json!({ "program": { "one": null, "two": "", "three": 0 } })).label,
        "tracked"
    );
    for changes in [
        json!({ "cancelStatus": false }),
        json!({ "program": "x" }),
        json!({ "pricingSummary": [] }),
        json!({ "fulfillmentStartInstructions": [7] }),
        instructions(json!({ "shipTo": 7 }), json!({})),
    ] {
        let page = json!({ "total": 1, "orders": [order("11-1", changes, json!({}))] });
        assert_eq!(shipping::parse(&page), Err(Trouble::Unreadable), "{page}");
    }
}

#[test]
fn an_order_is_prepared_here_only_when_every_sale_agrees() {
    let sale = Sale {
        item: "11-1-line".into(),
        state: State::Recorded,
        detail: None,
        quantity: Some(1),
        cancelled: false,
        checked: false,
        committed: true,
    };
    let kept = |state| Sale {
        state,
        committed: false,
        ..sale.clone()
    };
    for (sale, readiness) in [
        (sale.clone(), "ready"),
        (kept(State::Recording), "waiting"),
        (
            Sale {
                state: State::InCheck,
                ..sale.clone()
            },
            "check-sale",
        ),
        (kept(State::Unmapped), "check-sale"),
        (
            Sale {
                checked: true,
                ..kept(State::Refused)
            },
            "on-ebay",
        ),
        (
            Sale {
                checked: true,
                ..kept(State::Pending)
            },
            "on-ebay",
        ),
        (
            Sale {
                quantity: Some(2),
                ..sale.clone()
            },
            "check-sale",
        ),
        (
            Sale {
                cancelled: true,
                ..sale.clone()
            },
            "check-sale",
        ),
        (
            Sale {
                detail: Some(QUANTITY_CHANGED.into()),
                ..sale.clone()
            },
            "check-sale",
        ),
        (
            Sale {
                detail: Some(REFUNDED.into()),
                ..sale.clone()
            },
            "check-sale",
        ),
        (
            Sale {
                detail: Some(REFUNDED.into()),
                checked: true,
                ..sale.clone()
            },
            "on-ebay",
        ),
        (
            Sale {
                committed: false,
                ..sale.clone()
            },
            "on-ebay",
        ),
        (
            Sale {
                item: "another".into(),
                ..sale.clone()
            },
            "on-ebay",
        ),
    ] {
        let read = shipping::readiness(&open(json!({})), std::slice::from_ref(&sale));
        assert_eq!(read.as_str(), readiness, "{sale:?}");
    }
    let mut mixed = open(json!({}));
    mixed.lines.push(Line {
        item: "elsewhere".into(),
        ..line()
    });
    let sales = [sale];
    assert_eq!(shipping::readiness(&mixed, &sales), Readiness::OnEbay);
    // One that was refunded in full waits, before its sale is read again.
    for (refunded, readiness) in [
        (Some(true), Readiness::CheckSale),
        (Some(false), Readiness::Ready),
        (None, Readiness::Ready),
    ] {
        let mut order = open(json!({ "orderPaymentStatus": "PARTIALLY_REFUNDED" }));
        order.lines[0].refunded = refunded;
        assert_eq!(shipping::readiness(&order, &sales), readiness);
    }
    let cancel = |state: &str| open(json!({ "cancelStatus": { "cancelState": state } }));
    assert_eq!(
        shipping::readiness(&cancel("CANCELED"), &sales),
        Readiness::Closed
    );
    assert_eq!(
        shipping::readiness(&cancel("IN_PROGRESS"), &sales),
        Readiness::CancelRequested
    );
}

/// Answers one request with each status and body in turn, and returns what was sent. None
/// hangs up instead.
async fn answer(listener: TcpListener, replies: Vec<Option<(u16, String)>>) -> Vec<String> {
    let mut requests = Vec::new();
    for reply in replies {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !whole(&request) {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        requests.push(String::from_utf8(request).unwrap());
        if let Some((status, body)) = reply {
            let head = format!(
                "HTTP/1.1 {status} A\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            // One who has read enough may have gone.
            let _ = stream.write_all((head + &body).as_bytes()).await;
        }
        let _ = stream.shutdown().await;
    }
    requests
}

/// Whether all that a request's head announces has come.
fn whole(request: &[u8]) -> bool {
    let request = String::from_utf8_lossy(request);
    request.split_once("\r\n\r\n").is_some_and(|(head, body)| {
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length: "));
        length.map_or(0, |length| length.parse().unwrap()) == body.len()
    })
}

/// The application, and a stand-in for eBay that it asks.
async fn stand_in() -> (Ebay, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let ebay = Ebay::read(Environment::Sandbox, Some("i"), Some("s"), Some("r"), false);
    (ebay.unwrap().unwrap().at(&base).unwrap(), listener)
}

fn ok(body: Value) -> Option<(u16, String)> {
    Some((200, body.to_string()))
}

fn page(total: usize, ids: std::ops::Range<usize>) -> Option<(u16, String)> {
    let orders: Vec<_> = ids.map(|id| plain(&format!("o-{id}"))).collect();
    ok(json!({ "total": total, "orders": orders }))
}

const WINDOW_READ: Window = Window {
    kind: Kind::New,
    // 2026-12-19 and the day after it.
    from: 1_797_638_400_000,
    to: 1_797_724_800_000,
};

#[tokio::test]
async fn every_page_of_a_list_is_asked_for_as_the_incumbent_asks() {
    let (ebay, listener) = stand_in().await;
    let replies = vec![page(201, 0..200), page(201, 200..201)];
    let (read, requests) = tokio::join!(
        provider::created(&ebay, "synthetic-token", WINDOW_READ),
        answer(listener, replies)
    );
    let read = read.unwrap();
    assert_eq!((read.len(), read[200].order.as_str()), (201, "o-200"));
    assert_eq!(requests.len(), 2);
    for (request, offset) in requests.iter().zip(["0", "200"]) {
        // As URLSearchParams writes it.
        let line = format!(
            "GET /sell/fulfillment/v1/order?filter=creationdate%3A%5B2026-12-19T00%3A00%3A00.000Z..\
             2026-12-20T00%3A00%3A00.000Z%5D&limit=200&offset={offset} HTTP/1.1\r\n"
        );
        assert!(request.starts_with(&line), "{request}");
        assert!(request.contains("\r\nauthorization: Bearer synthetic-token\r\n"));
        assert!(request.contains("\r\naccept: application/json\r\n"));
        assert!(request.contains("\r\naccept-language: en-US\r\n"));
        assert!(!request.contains("content-language"));
    }
}

#[tokio::test]
async fn a_list_that_cannot_be_trusted_is_not() {
    let said = |status| Some((status, "private detail".to_owned()));
    for (replies, trouble) in [
        // An order moved to the first page while it was read, and pushed another out of
        // both.
        (
            vec![page(201, 0..200), page(201, 199..200)],
            Trouble::Unavailable,
        ),
        (
            vec![page(201, 0..200), page(200, 0..0)],
            Trouble::Unavailable,
        ),
        (vec![page(2, 0..1)], Trouble::Unavailable),
        (vec![page(10_001, 0..200)], Trouble::TooMany),
        (vec![said(401)], Trouble::Denied),
        (vec![said(403)], Trouble::Denied),
        (vec![said(302)], Trouble::Unavailable),
        (vec![said(429)], Trouble::Unavailable),
        (vec![said(500)], Trouble::Unavailable),
        (vec![None], Trouble::Unavailable),
        (vec![Some((200, "<html>".to_owned()))], Trouble::Unreadable),
        (
            vec![Some((200, " ".repeat(PAGE_BYTES + 1)))],
            Trouble::Unreadable,
        ),
    ] {
        let (ebay, listener) = stand_in().await;
        let (read, _) = tokio::join!(
            provider::created(&ebay, "synthetic-token", WINDOW_READ),
            answer(listener, replies)
        );
        assert_eq!(read, Err(trouble));
    }
}

#[tokio::test]
async fn orders_changed_lately_and_open_orders_are_found() {
    let sold = |id: &str, at: &str| order(id, json!({ "creationDate": at }), json!({}));
    let (ebay, listener) = stand_in().await;
    let now = at("2026-11-05T00:00:00Z") + CHANGED_BACK;
    let recent = sold("recent", "2026-11-05T00:00:00.000Z");
    let old = sold("old", "2026-11-04T23:59:59.999Z");
    let (read, requests) = tokio::join!(
        provider::changed(&ebay, "t", WINDOW_READ, now),
        answer(
            listener,
            vec![ok(json!({ "total": 2, "orders": [recent, old] }))]
        )
    );
    let read: Vec<_> = read.unwrap().into_iter().map(|read| read.order).collect();
    assert_eq!(read, ["recent"]);
    assert!(requests[0].starts_with(
        "GET /sell/fulfillment/v1/order?filter=lastmodifieddate%3A%5B2026-12-19T00%3A00%3A00.000Z.."
    ));

    let (ebay, listener) = stand_in().await;
    let (read, requests) = tokio::join!(
        provider::open(&ebay, "t"),
        answer(
            listener,
            vec![ok(json!({ "total": 1, "orders": [plain("11-1")] }))]
        )
    );
    assert_eq!(read.unwrap().len(), 1);
    assert!(requests[0].starts_with(
        "GET /sell/fulfillment/v1/order?filter=orderfulfillmentstatus%3A%7BNOT_STARTED%7CIN_PROGRESS%7D\
         &limit=200&offset=0 HTTP/1.1\r\n"
    ));
}

fn shipment() -> Shipment {
    Shipment {
        order: "11/12345".into(),
        carrier: "USPS".into(),
        tracking: "9400 1112-0255ab".into(),
        shipped_at: at("2026-12-22T15:00:00Z"),
        lines: json!([{ "lineItemId": "line-1", "quantity": 2.0 }]),
    }
}

fn shipped(tracking: &[&str]) -> Option<(u16, String)> {
    let shipped: Vec<_> = tracking
        .iter()
        .map(|tracking| json!({ "shipmentTrackingNumber": tracking }))
        .collect();
    ok(json!({ "total": shipped.len(), "fulfillments": shipped }))
}

#[tokio::test]
async fn a_shipment_is_sent_unless_ebay_has_it() {
    let (ebay, listener) = stand_in().await;
    let created = Some((201, String::new()));
    let sent = shipment();
    let (told, requests) = tokio::join!(
        provider::tell(&ebay, "synthetic-token", &sent),
        answer(listener, vec![shipped(&["1Z999"]), created])
    );
    assert_eq!(told, Ok(()));
    let path = "/sell/fulfillment/v1/order/11%2F12345/shipping_fulfillment HTTP/1.1\r\n";
    assert!(requests[0].starts_with(&format!("GET {path}")));
    assert!(requests[1].starts_with(&format!("POST {path}")));
    assert!(requests[1].contains("\r\ncontent-type: application/json\r\n"));
    assert!(requests[1].contains("\r\nauthorization: Bearer synthetic-token\r\n"));
    let (_, body) = requests[1].split_once("\r\n\r\n").unwrap();
    assert_eq!(
        body,
        r#"{"lineItems":[{"quantity":2,"lineItemId":"line-1"}],"shippedDate":"2026-12-22T15:00:00.000Z","shippingCarrierCode":"USPS","trackingNumber":"940011120255AB"}"#
    );

    // An earlier answer was lost.
    let (ebay, listener) = stand_in().await;
    let (told, _) = tokio::join!(
        provider::tell(&ebay, "t", &sent),
        answer(listener, vec![shipped(&["1Z999", "9400-1112-0255-AB"])])
    );
    assert_eq!(told, Ok(()));
}

#[tokio::test]
async fn a_shipment_ebay_does_not_take_is_told_from_one_to_send_again() {
    let said = |status| Some((status, "private detail".to_owned()));
    let later = Err(Untold::Later);
    let never = |refusal| Err(Untold::Never(refusal));
    for (reply, told) in [
        (said(400), never(Refusal::Refused)),
        (said(403), never(Refusal::PermissionNeeded)),
        (said(404), never(Refusal::OrderNotFound)),
        (said(401), later),
        (said(408), later),
        (said(409), later),
        (said(429), later),
        (said(500), later),
        (said(503), later),
        (said(302), later),
        (said(308), later),
        (None, later),
    ] {
        for replies in [vec![reply.clone()], vec![shipped(&[]), reply.clone()]] {
            let (ebay, listener) = stand_in().await;
            let sent = shipment();
            let ask = provider::tell(&ebay, "t", &sent);
            let (answered, _) = tokio::join!(ask, answer(listener, replies));
            assert_eq!(answered, told, "{reply:?}");
        }
    }
    // It is never sent over a list that cannot be read.
    for list in [
        "<html>",
        r#"{"fulfillments":7}"#,
        r#"{"fulfillments":null}"#,
        r#"{"fulfillments":[7]}"#,
    ] {
        let (ebay, listener) = stand_in().await;
        let sent = shipment();
        let ask = provider::tell(&ebay, "t", &sent);
        let (answered, _) = tokio::join!(ask, answer(listener, vec![Some((200, list.to_owned()))]));
        assert_eq!(answered, later, "{list}");
    }
}

#[cfg(feature = "native-postgres")]
mod job {
    use super::*;
    use crate::postgres::{added::*, lanes::*, open::*, reads::*, *};
    use std::time::Duration;

    const STORE_TS: &str = include_str!("../../../read-model/store.ts");
    const ADDED_TS: &str = include_str!("../../../read-model/added-cards.ts");
    const ADDED_FROM_TS: &str = include_str!("../../../../ebay-listing-stock/read-model/store.ts");
    const ORIGINS_TS: &str = include_str!("../../../../ebay-card-origins/read-model/store.ts");
    const SHIPPED_TS: &str = include_str!("../../../read-model/shipped.ts");
    const SHIPPING_TS: &str = include_str!("../../../read-model/shipping.ts");
    const RUNTIME_TS: &str = include_str!("../../runtime.ts");
    const CHOSEN_TS: &str =
        include_str!("../../../../order-fulfillment-observations/read-model/schema.ts");
    const TARGET_TS: &str = include_str!("../../../../reconciliation/read-model/sale-target.ts");
    const SOURCE_TS: &str = include_str!("../../../../reconciliation/read-model/source.ts");
    const LISTINGS_TS: &str = include_str!("../../../../ebay-publication/read-model/store.ts");
    const RESUME_TS: &str = include_str!("../../../../ebay-publication/api/runtime.ts");
    const STOCK_TS: &str = include_str!("../../../../ebay-publication/domain/stock.ts");
    const OUTBOUND_TS: &str = include_str!("../../../../outbound-sync/api/store.ts");
    const REPORT_TS: &str =
        include_str!("../../../../outbound-sync/api/report-tracking-writeback.ts");
    const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

    fn flat(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    /// The source with each `${name}` as the text it stands for, which `declared` says it
    /// is given.
    fn filled(source: &str, names: &[(&str, &str, &str)]) -> String {
        let mut source = flat(source);
        for (name, declared, text) in names {
            assert!(source.contains(&flat(declared)), "{declared}");
            source = source.replace(&format!("${{{name}}}"), &flat(text));
        }
        source
    }

    fn found(source: &str, statements: &[&str]) {
        for sql in statements {
            let sql = flat(sql);
            assert!(source.contains(&sql), "{sql}");
        }
    }

    #[test]
    fn it_reads_and_keeps_orders_with_the_incumbent_statements() {
        let since = format!(
            "(ended_at IS NULL OR ended_at>now()-interval '{} seconds')",
            RECHECK_BACK / 1000
        );
        let cards = flat(ADDED_TS)
            .replace("${askBackSql}", "interval '86400 seconds'")
            .replace("${connection}", "reads.connection_id");
        let (_, added) = cards
            .split_once("addedCardsCountFromSql = (connection: string) => `")
            .unwrap();
        let (added, _) = added.split_once('`').unwrap();
        let store = filled(
            STORE_TS,
            &[
                (
                    "leaseSql",
                    "const leaseSql = \"clock_timestamp()+interval '3 minutes'\";",
                    "clock_timestamp()+interval '3 minutes'",
                ),
                (
                    "readLinkSql",
                    "const readLinkSql = `(ended_at IS NULL OR ended_at>now()-interval '${ebayOrderReading.recheckBackMs / 1000} seconds')`;",
                    &since,
                ),
                (
                    "addedCardsCountFromSql(\"reads.connection_id\")",
                    "import { addedCardsCountFromSql, addedCardVariation, findCountedCards, nameSoldCards } from \"./added-cards\";",
                    added,
                ),
            ],
        );
        let claim = reads::CLAIM
            .replace("environment=$1", "environment=$2")
            .replace("lease_id=gen_random_uuid()", "lease_id=$1")
            .replace(",reads.lease_id::text", "");
        found(
            &store,
            &[
                &claim,
                &HOLD.replace("$2::text::uuid", "$2"),
                &reads::FINISH.replace("$2::text::uuid", "$2"),
                &FAIL.replace("$2::text::uuid", "$2"),
                LINKS,
                STORED,
                DROP,
                STORE,
                &TOTALS.replace("$2::text::jsonb", "$2::jsonb"),
                UNRECORDED,
                UNTOLD,
                TOLD,
                &MOVE.replace("$6::text::jsonb", "$6::jsonb"),
                SOON,
            ],
        );
        found(
            &store,
            &[
                "planEbayOrderLine(line, managed.get(line.listingId)!, prior?.line ?? null, prior?.givenUp);",
                "plan.detail, plan.cancelled, plan.checked, ],",
            ],
        );
        // A cancellation is told of after the sales, and settled once Inventory has it.
        found(
            &flat(RUNTIME_TS),
            &[
                "await record(job, sale).catch((error: unknown) => failures.push(error)); for (const line of await readUntoldEbayCancellations(deps.db, job.connectionId)) await cancel(job, line).catch((error: unknown) => failures.push(error));",
                "await deps.channelSaleCanceller({ accountId: job.accountId, saleKey: ebayOrderSaleKey(job.environment, job.bindingId, line), }); await withPgTransaction(deps.db, (db) => settleCancelledEbaySale(db, job, line));",
            ],
        );
        found(&flat(TARGET_TS), &[TARGET]);
        let open = "provider_order_status->>'surface'='ebay' AND provider_order_status->>'value'<>'closed'";
        found(
            &flat(CHOSEN_TS),
            &[&format!("export const openEbayOrderSql = \"{open}\";")],
        );
        let shipping = flat(SHIPPING_TS).replace("${openEbayOrderSql}", open);
        found(
            &shipping,
            &[
                KNOWN,
                SOLD,
                &KEEP.replace("$6::text::jsonb", "$6::jsonb"),
                "prior && prior.status !== \"active\" ? prior.status : (order?.status ?? endedAs(lines));",
            ],
        );
    }

    #[test]
    fn it_takes_down_what_sold_at_ebay_with_the_incumbent_statement() {
        let origins = flat(ORIGINS_TS);
        let (_, managed) = origins.split_once("const managedSql = `").unwrap();
        let (managed, _) = managed.split_once("`;").unwrap();
        let managed = managed.replace("${addedCardVariation}", ADDED);
        found(
            &origins.replace("${managedSql}", &managed),
            &[
                SOLD_THERE,
                "if (!sales.length) return;",
                "[bindingId, sales.map((sale) => sale.listingId), sales.map((sale) => sale.soldAt), searchLagSeconds],",
                "const searchLagSeconds = 60 * 60;",
            ],
        );
        assert_eq!(added::LAG, 3600.0);
        found(
            &flat(STORE_TS),
            &[
                "const observed = await nameSoldCards(db, job, [...found.values()]); await recordOriginSales( db, job.bindingId, observed.filter((line) => !line.cancelled), ); const counted",
            ],
        );
    }

    #[test]
    fn it_finds_sold_cards_with_the_incumbent_statements() {
        let ask_back = "interval '86400 seconds'";
        let flat_rules = flat(include_str!("../../../domain/orders.ts"));
        found(
            &flat_rules,
            &[
                "const minute = 60_000; const day = 24 * 60 * minute;",
                "addedAskBackMs: day,",
            ],
        );
        let stock = flat(ADDED_FROM_TS);
        let (_, draft) = stock.split_once("export const stockDraftSql = `").unwrap();
        let (draft, _) = draft.split_once('`').unwrap();
        let cards = filled(
            ADDED_TS,
            &[
                (
                    "askBackSql",
                    "const askBackSql = `interval '${ebayOrderReading.addedAskBackMs / 1000} seconds'`;",
                    ask_back,
                ),
                (
                    "stockDraftSql",
                    "import { stockDraftSql } from \"../../ebay-listing-stock/read-model/store\";",
                    draft,
                ),
            ],
        );
        found(
            &cards,
            &[
                LINK,
                ONLY,
                COUNTED,
                &format!("export const addedCardVariation = \"{ADDED}\";"),
                "const sold = lines.filter((line) => !line.cancelled); if (!sold.length) return;",
                "sold.map((line) => line.listingId), sold.map((line) => line.soldAt), ],",
                "const cards = lines.filter((line) => line.variation === addedCardVariation); if (!cards.length) return new Map();",
                "cards.map((line) => line.listingId), cards.map((line) => line.orderId), cards.map((line) => line.lineItemId), cards.map((line) => (line.cancelled ? 0 : line.quantity)), cards.map((line) => line.soldAt), ],",
                "return lines.map((line) => (added.has(line.listingId) ? { ...line, variation: addedCardVariation } : line));",
            ],
        );
        found(
            &flat(STORE_TS),
            &[
                "const found = new Map(orders.flatMap((order) => order.lines).map((line) => [lineKey(line), line])); const observed = await nameSoldCards(db, job, [...found.values()]); await recordOriginSales( db, job.bindingId, observed.filter((line) => !line.cancelled), ); const counted = await findCountedCards(db, job, observed);",
                "salesFrom: ( (row.variation === addedCardVariation && counted.get(row.listing_id)) || row.sales_from ).toISOString(),",
                "managed.set(link.listingId, link.variation === addedCardVariation ? [...others, link] : [link, ...others]);",
            ],
        );
    }

    #[test]
    fn it_tells_of_shipments_with_the_incumbent_statements() {
        found(
            &flat(SHIPPED_TS),
            &[shipments::CLAIM, shipments::FINISH, shipments::POSTPONE],
        );
        found(
            &flat(RUNTIME_TS),
            &[
                "kind: \"tracking\", state: refusal ? \"rejected\" : \"applied\", ...(refusal ? { reason: refusal } : {}), occurredAt: new Date().toISOString(),",
                "if (!job.connected) throw new EbayShipmentRefused(\"not-connected\"); if (!job.lines.length) throw new EbayShipmentRefused(\"order-not-found\");",
                "const shipmentMs = 20_000; const shipmentsAtOnce = 5;",
            ],
        );
        found(
            &flat(REPORT_TS),
            &[
                "streamId: `channels.tracking-writeback-${payload.operationId}`, expectedVersion: \"no_stream\",",
                &format!("performedByUserId: \"{USER}\","),
                &format!("eventType: \"{}\"", shipments::REPORTED),
            ],
        );
    }

    #[test]
    fn it_sends_listings_again_with_the_incumbent_statements() {
        let connection = "JOIN channel_connections connection ON connection.connection_id=link.connection_id
            AND connection.provider_key='ebay' AND connection.environment=$1 AND connection.status='active'";
        let pending = |listing: &str| {
            format!(
                "EXISTS (SELECT 1 FROM channel_outbound_operations operation WHERE operation.connection_id={listing}.connection_id
                 AND operation.channel_listing_id={listing}.channel_listing_id AND operation.status='pending')"
            )
        };
        let declared = "const pendingOperation = (listing: string) => `EXISTS (SELECT 1 FROM channel_outbound_operations operation WHERE operation.connection_id=${listing}.connection_id
            AND operation.channel_listing_id=${listing}.channel_listing_id AND operation.status='pending')`;";
        let listings = filled(
            LISTINGS_TS,
            &[
                (
                    "activeConnection",
                    &format!("const activeConnection = `{connection}`;"),
                    connection,
                ),
                ("pendingOperation(\"lane\")", declared, &pending("lane")),
                ("pendingOperation(\"link\")", declared, &pending("link")),
            ],
        );
        found(
            &listings,
            &[
                CARRY,
                STOPPED,
                CHECKS,
                &CHECKED.replace("$4::text::timestamptz", "$4::timestamptz"),
            ],
        );
        let compared = "link.last_desired_state_sequence IS NOT NULL
            AND NOT (link.last_desired_intent='delist' AND link.publish_state='delisted')";
        let declared = format!("const comparedLinkSql = `{compared}`;");
        found(
            &filled(SOURCE_TS, &[("comparedLinkSql", &declared, compared)]),
            &[WANTED],
        );
        let (_, replayed) = REPLAY.split_once("FROM").unwrap();
        found(
            &flat(OUTBOUND_TS),
            &[
                RESUME,
                replayed,
                LANE,
                LANE_LOCK,
                LATEST,
                &REPAIR.replace("$8::text::jsonb", "$8::jsonb"),
                "`reconciliation-repair\\0${input.connectionId}\\0${input.channelListingId}\\0${input.reconciliationRepairId}`,",
            ],
        );
        found(
            &flat(RESUME_TS),
            &[
                "reconciliationRepairId: `ebay-${reason}`,",
                "if (!listing.pending) await sendAgain(listing, `retry-${listing.revision}`);",
                "if (check.send) await sendAgain(check, `check-${check.dueAt}`);",
            ],
        );
    }

    #[test]
    fn it_keeps_the_incumbent_limits_and_ends_within_its_pass() {
        let schedule = Orders::SCHEDULE;
        assert!(schedule.valid());
        found(
            &flat(JOBS_TS),
            &[
                &format!("createScheduledJobRunner(\"{}\", 60_000,", schedule.name),
                &format!("\"{USER}\""),
            ],
        );
        let stock = flat(STOCK_TS);
        for rule in [
            format!("carryAfterDays: {CARRY_AFTER},"),
            format!("carryUpToDays: {CARRY_UP_TO},"),
            "const day = 86_400_000;".into(),
            "retryRefusedMs: day / 4,".into(),
            "stockGoneMarginMs: 10 * 60_000,".into(),
        ] {
            assert!(stock.contains(&rule), "{rule}");
        }
        assert_eq!(RETRY_REFUSED, 86_400.0 / 4.0);
        assert_eq!(STOCK_GONE_MARGIN, 10.0 * 60.0);
        found(
            &flat(LISTINGS_TS),
            &[
                "[environment, ebayStockChecks.retryRefusedMs / 1000, ebayStockChecks.stockGoneMarginMs / 1000],",
            ],
        );
        assert_eq!(shipments::TELLING, Duration::from_secs(20));
        // A shipment claimed last still has its whole time with eBay.
        assert_eq!(CLAIMED + shipments::TELLING, ASKED);
        // What eBay said last is recorded even where that waits its longest for one statement.
        let statement = Duration::from_secs(schedule.statement_seconds.get().into());
        assert!(CLAIMED < OPENED && OPENED < ASKED);
        assert!(ASKED + statement <= RECORDED);
        assert!(RECORDED + 2 * statement <= schedule.pass_timeout);
        // No other pass takes a claim over while this one may still act on it.
        assert!(schedule.pass_timeout < Duration::from_secs(3 * 60));
    }
}

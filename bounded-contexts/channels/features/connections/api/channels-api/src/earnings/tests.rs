use super::{
    channel::{ebay_order, identities, order, taken},
    costs::{Paid, costs},
    own::sales,
    postage::{record, settled, void},
    *,
};
use crate::Row;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn row(value: Value) -> Row {
    value.as_object().unwrap().clone()
}

fn took(event: &str, is_complete: bool) -> Option<Taken> {
    Some(Taken {
        item: format!("item of {event}"),
        event: event.into(),
        is_complete,
    })
}

fn sold(gross: Option<f64>, lines: Vec<Option<Taken>>) -> Sold {
    Sold {
        channel: "tcgplayer",
        number: "A-1".into(),
        sold_at: AT.into(),
        at: 0,
        quantity: 2,
        gross,
        fees: Some(150.0),
        refund: Some(0.0),
        lines,
        is_shipped: true,
        postage: None,
    }
}

fn paid(cents: Option<i128>, is_estimated: bool) -> Paid {
    Paid {
        cents,
        is_estimated,
    }
}

fn known() -> Costs {
    Costs::from([
        ("one".into(), paid(Some(200), false)),
        ("two".into(), paid(Some(35), true)),
        ("unknown".into(), paid(None, false)),
    ])
}

#[test]
fn a_sale_costs_what_all_of_its_lines_took() {
    let cost = |lines: &[Option<Taken>]| {
        let cost = cost_of(lines, &known());
        (cost.cents, cost.is_estimated, cost.uncosted)
    };
    let item = Some("item of unknown".to_owned());
    assert_eq!(cost(&[]), (None, false, None));
    assert_eq!(cost(&[took("one", true)]), (Some(200.0), false, None));
    assert_eq!(
        cost(&[took("one", true), took("two", true)]),
        (Some(235.0), true, None)
    );
    for lines in [
        [took("two", true), None],
        [took("two", true), took("one", false)],
        [took("two", true), took("nowhere", true)],
    ] {
        assert_eq!(cost(&lines), (None, false, None), "{lines:?}");
    }
    let lines = [took("unknown", false), took("one", true)];
    assert_eq!(cost(&lines), (None, false, item));
}

#[test]
fn what_is_left_is_told_with_what_is_not_known() {
    let earned = |sale: Sold, postage| Earned {
        cost: cost_of(&sale.lines, &known()),
        sale,
        postage,
        is_stamped: false,
    };
    let whole = earned(sold(Some(1_205.0), vec![took("one", true)]), Some(78.0));
    let told = whole.told();
    assert_eq!(
        (&told["earned"], &told["cost"]),
        (&json!("7.77"), &json!("2.00"))
    );
    assert_eq!(
        (&told["missing"], &told["estimated"]),
        (&json!([]), &json!(false))
    );
    let loss = earned(sold(Some(100.0), vec![None]), None);
    let told = loss.told();
    assert_eq!(
        (&told["earned"], &told["cost"]),
        (&json!("-0.50"), &json!(null))
    );
    assert_eq!(told["missing"], json!(["postage", "cost"]));
    let unsaid = earned(sold(None, vec![took("one", true)]), Some(0.0));
    assert_eq!(unsaid.told()["earned"], Value::Null);

    let total = summary(&[whole, loss, unsaid]);
    assert_eq!(
        (&total["orderCount"], &total["completeCount"]),
        (&json!(3), &json!(1))
    );
    let missing = json!({ "total": 1, "refund": 0, "fees": 0, "postage": 1, "cost": 1 });
    assert_eq!(total["missing"], missing);
    assert_eq!(
        (&total["gross"], &total["earned"]),
        (&json!("12.05"), &json!("7.77"))
    );
    assert_eq!(summary(&[])["earned"], "0.00");
}

#[test]
fn only_a_small_order_that_was_sent_without_a_label_is_a_letter() {
    let sale = sold(Some(4_999.0), vec![]);
    let none = [Postage::None, Postage::None];
    assert_eq!(posted(&sale, &none), (None, true));
    for (change, labels) in [
        (sold(Some(5_000.0), vec![]), &none[..]),
        (sold(None, vec![]), &none),
        (
            Sold {
                quantity: 21,
                ..sale.clone()
            },
            &none,
        ),
        (
            Sold {
                is_shipped: false,
                ..sale.clone()
            },
            &none,
        ),
        (sale.clone(), &[]),
        (sale.clone(), &[Postage::None, Postage::Unsettled]),
    ] {
        assert_eq!(posted(&change, labels), (None, false), "{change:?}");
    }
    let labels = [Postage::Paid(60), Postage::None, Postage::Paid(7)];
    assert_eq!(posted(&sale, &labels), (Some(67.0), false));
    for postage in [None, Some(80.0)] {
        let own = Sold {
            postage: Some(postage),
            ..sale.clone()
        };
        assert_eq!(posted(&own, &[]), (postage, false));
    }
}

#[test]
fn a_page_is_of_one_of_three_periods() {
    let asked = |query| page(&Query::parse(Some(query)));
    assert_eq!(asked(""), Some((30, 0)));
    assert_eq!(asked("days=7&offset=20"), Some((7, 20)));
    assert_eq!(asked("days=9e1&offset="), Some((90, 0)));
    for wrong in [
        "days=",
        "days=31",
        "offset=-1",
        "offset=10001",
        "offset=0.5",
    ] {
        assert_eq!(asked(wrong), None, "{wrong}");
    }
}

#[test]
fn an_amount_has_no_sign_before_a_zero() {
    let told = [Some(-0.0), Some(-5.0), Some(1_205.0), None].map(dollars);
    let right = [Some("0.00"), Some("-0.05"), Some("12.05"), None];
    assert_eq!(told, right.map(|text| text.map(str::to_owned)));
}

#[test]
fn a_line_of_the_history_is_known_by_its_product_and_its_sku() {
    let line = |product: Value, sku: Value| json!({ "productId": product, "skuId": sku });
    let lines = [
        line(json!("1"), json!("10")),
        line(json!("1"), json!("11")),
        line(json!("1"), json!("11")),
        line(json!("2"), json!(null)),
        json!({}),
    ];
    let one = "[\"tcgplayer-order-line/v1\",\"A-1\",\"1\",\"10\"]";
    assert_eq!(
        identities("A-1", &lines),
        [Some(one.to_owned()), None, None, None, None]
    );

    let facts = json!({
        "orderNumber": "A-1",
        "soldAt": AT,
        "status": "delivered",
        "lines": [{ "productId": "1", "skuId": "10", "quantity": 3 }],
        "gross": 1205,
        "fees": null,
        "refund": null,
    });
    let (sale, lines) = order(&facts).unwrap();
    assert_eq!(lines, [Some(one.to_owned())]);
    assert_eq!((sale.quantity, sale.is_shipped), (3, true));
    assert_eq!(
        (sale.gross, sale.fees, sale.refund),
        (Some(1_205.0), None, Some(0.0))
    );
    assert!(order(&json!({ "orderNumber": "A-1" })).is_err());
}

#[test]
fn a_line_recorded_twice_took_no_known_stock() {
    let recorded = |identity: &str, event: &str, complete: Value| {
        row(
            json!({ "identity": identity, "item_id": "item", "event_id": event, "complete": complete }),
        )
    };
    let known = taken(&[
        recorded("a", "1", json!(true)),
        recorded("b", "2", json!(null)),
        recorded("b", "2", json!(false)),
        recorded("c", "3", json!(true)),
        recorded("c", "4", json!(true)),
        recorded("c", "4", json!(true)),
    ])
    .unwrap();
    assert!(known["a"].as_ref().unwrap().is_complete);
    assert!(!known["b"].as_ref().unwrap().is_complete);
    assert_eq!(known["c"], None);
}

#[test]
fn an_ebay_order_may_have_sold_more_than_its_lines() {
    let told = |totals: Value, has_left: bool| {
        ebay_order(&row(json!({
            "order_id": "12-1",
            "sold_at": AT,
            "quantity": 2,
            "totals": totals,
            "lines": [{ "itemId": "item", "eventId": "one", "complete": true }, null],
            "left_open_list": has_left,
        })))
        .unwrap()
    };
    let whole = told(
        json!({ "gross": 900, "fees": 90, "refund": 0, "quantity": 2 }),
        true,
    );
    assert_eq!((whole.lines.len(), whole.is_shipped), (2, true));
    let more = told(
        json!({ "gross": 900, "fees": 90, "refund": 900, "quantity": 3 }),
        true,
    );
    assert_eq!(
        (more.lines.len(), more.quantity, more.is_shipped),
        (3, 3, false)
    );
    let unsaid = told(json!(null), true);
    assert_eq!(
        (unsaid.lines.len(), unsaid.quantity, unsaid.is_shipped),
        (3, 2, false)
    );
    assert_eq!((unsaid.gross, unsaid.refund), (None, None));
}

#[test]
fn the_oldest_stock_goes_first() {
    let moved = |event: &str, quantity: i64, receipt: Value| {
        row(json!({
            "event_id": event,
            "event_type": if event == "made" { "inventory.item.created" } else { "inventory.item.adjusted" },
            "item_id": "item",
            "account_id": if event == "made" { json!("acc_1") } else { json!(null) },
            "quantity": quantity,
            "receipt_id": null,
            "receipt": receipt,
        }))
    };
    let receipt = |status: &str, parts: &[(i64, &str)]| {
        let part =
            |(quantity, cents): &(i64, &str)| json!({ "quantity": quantity, "unitCents": cents });
        let parts: Vec<Value> = parts.iter().map(part).collect();
        json!({ "status": status, "currencyCode": "USD", "allocation": parts })
    };
    let mut rows = vec![
        moved("made", 3, receipt("known", &[(1, "100"), (2, "101")])),
        moved("lost", -1, json!(null)),
        moved("first", -1, json!(null)),
        moved("more", 2, receipt("estimated", &[(2, "50")])),
        moved("second", -2, json!(null)),
        moved("free", 1, json!(null)),
        moved("third", -2, json!(null)),
        moved("none", 0, json!(null)),
        moved("last", -1, json!(null)),
    ];
    let told =
        |rows: &[Row], account: &str| costs(rows, account, |_, event| event != "lost").unwrap();
    let found = told(&rows, "acc_1");
    let right = Costs::from([
        ("first".into(), paid(Some(101), false)),
        ("second".into(), paid(Some(151), true)),
        ("third".into(), paid(None, false)),
        ("last".into(), paid(None, false)),
    ]);
    assert_eq!(found, right);
    assert_eq!(told(&rows, "acc_2"), Costs::new());

    let correction = |receipt: Value| {
        row(json!({
            "event_id": "corrected",
            "event_type": "inventory.receipt.cost-corrected",
            "item_id": "item",
            "account_id": null,
            "quantity": null,
            "receipt_id": "free",
            "receipt": receipt,
        }))
    };
    rows.push(correction(receipt("known", &[(1, "9")])));
    rows.push(correction(receipt("known", &[(1, "10")])));
    assert_eq!(told(&rows, "acc_1")["third"], paid(Some(60), true));
}

#[test]
fn a_label_is_shared_by_the_orders_in_its_package() {
    let ids = ["a", "b", "c", "d", "e", "f"].map(String::from);
    let label = |lead: &str, orders: Value, cents: Value, voided: Value| {
        row(
            json!({ "lead": lead, "orders": orders, "cents": cents, "voided": voided, "returned": null }),
        )
    };
    let labels = [
        label("a", json!(["a", "b", "c"]), json!(500), json!(null)),
        label("b", json!([]), json!(null), json!(null)),
        label("d", json!(null), json!(70), json!("refused")),
        label("e", json!(null), json!(70), json!("asked")),
        label("f", json!(null), json!(70), json!("returned")),
    ];
    let answer = |purchase: &str, status: &str| {
        row(json!({ "key_digest": void(purchase), "status": status }))
    };
    let voids = [
        answer("refused", "failed-safe"),
        answer("returned", "effect-applied"),
    ];
    let right = [
        Postage::Paid(167),
        Postage::Paid(167),
        Postage::Paid(166),
        Postage::Paid(70),
        Postage::Unsettled,
        Postage::None,
    ];
    assert_eq!(settled(&ids, &labels, &voids), Ok(right.to_vec()));
}

#[test]
fn a_return_label_adds_to_what_an_order_was_sent_with() {
    let ids = ["kept", "refused", "refunded", "asked", "buying", "alone"].map(String::from);
    let label = |lead: &str, cents: Value, returned: Value| {
        row(
            json!({ "lead": lead, "orders": null, "cents": cents, "voided": null, "returned": returned }),
        )
    };
    let mut labels: Vec<Row> = ids[..5]
        .iter()
        .map(|id| label(id, json!(100), json!(null)))
        .collect();
    for id in &ids {
        let cents = if id == "buying" {
            json!(null)
        } else {
            json!(40)
        };
        labels.push(label(id, cents, json!(id)));
    }
    labels.push(label("kept", json!(7), json!("second")));
    let voids = [
        ("refused", "failed-safe"),
        ("refunded", "effect-applied"),
        ("asked", "ambiguous"),
    ]
    .map(|(purchase, status)| row(json!({ "key_digest": void(purchase), "status": status })));
    let right = [
        Postage::Paid(147),
        Postage::Paid(140),
        Postage::Paid(100),
        Postage::Unsettled,
        Postage::Unsettled,
        Postage::None,
    ];
    assert_eq!(settled(&ids, &labels, &voids), Ok(right.to_vec()));
}

#[test]
fn a_record_is_named_by_its_connection_and_its_order() {
    // sha256 of `["chn_1","ebay","12-1"]`, and of the purchase under the name of what asks for it back.
    let own = record("chn_1", "ebay", "12-1");
    assert_eq!(
        own,
        "cfr_bee04db35263ecdb09f9f99b529ef4b44edf1ec0138cd452a4185475978815ba"
    );
    assert_eq!(
        void("op_1"),
        "38e98efa0a9544b6cb0e77d23fa8cf2b0f60875ffc6419a56b4ca283b6ef7a8e"
    );
}

#[test]
fn a_sale_here_waits_for_all_of_its_stock() {
    let order = |id: &str, quantity: i64| {
        row(json!({
            "order_id": id,
            "order_number": format!("No. {id}"),
            "paid_at": AT,
            "quantity": quantity,
            "gross": 1000,
            "fees": 90,
        }))
    };
    let charge = |id: &str, cents: Value| row(json!({ "order_id": id, "cents": cents }));
    let stock = |id: &str, quantity: i64| {
        row(json!({ "order_id": id, "item_id": "item", "event_id": "one", "quantity": quantity }))
    };
    let told = sales(
        &[order("a", 2), order("b", 2)],
        &[charge("a", json!(250))],
        &[charge("a", json!(80)), charge("b", json!(null))],
        &[stock("a", 2), stock("b", 1)],
    )
    .unwrap();
    assert_eq!(
        (told[0].refund, told[0].postage, told[0].lines.len()),
        (Some(250.0), Some(Some(80.0)), 1)
    );
    assert_eq!(
        (told[1].refund, told[1].postage, told[1].lines.len()),
        (Some(0.0), Some(None), 2)
    );
}

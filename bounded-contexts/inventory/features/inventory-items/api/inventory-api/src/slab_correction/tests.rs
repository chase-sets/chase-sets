use super::*;

fn events(told: &[(&str, Value)]) -> Vec<Stored> {
    let told = told.iter().zip(1..);
    told.map(|((kind, payload), version)| Stored {
        stream: "inventory.item-inv_1".into(),
        version,
        head: None,
        kind: format!("inventory.item.{kind}"),
        payload: payload.clone(),
        recorded: 0,
        ours: true,
        tenant: "tnt_1".into(),
        account: "acc_1".into(),
    })
    .collect()
}

fn with(mut one: Value, more: &Value) -> Value {
    let fields = one.as_object_mut().unwrap();
    fields.extend(more.as_object().unwrap().clone());
    one
}

fn made(more: &Value) -> Value {
    let made = json!({
        "itemId": "inv_1", "accountId": "acc_1", "catalogItemId": "cat_1", "productId": "cat_1::a",
        "storageLocationId": "loc_1", "totalQuantity": 1,
        "gradedCard": { "gradingCompany": "PSA", "grade": "9", "certificationNumber": "12" },
    });
    with(made, more)
}

fn adjusted(by: i64, more: &Value) -> Value {
    with(
        json!({ "itemId": "inv_1", "quantityDelta": by, "reason": "x" }),
        more,
    )
}

#[test]
fn details_are_two_options_and_maybe_a_number() {
    let read = |body: Value| Details::read(&body);
    let details = |number: Option<&str>| {
        Some(Details {
            company: "a".into(),
            grade: "b".into(),
            number: number.map(str::to_owned),
        })
    };
    let bare = json!({ "companyOptionId": "a", "gradeOptionId": "b" });
    let given = |number: Value| with(bare.clone(), &json!({ "certificationNumber": number }));
    assert_eq!(read(given(json!("1"))), details(Some("1")));
    assert_eq!(read(given(json!(null))), details(None));
    assert_eq!(read(bare.clone()), details(None));
    let longest = "\u{1f0cf}".repeat(100);
    assert_eq!(read(given(json!(longest))), details(Some(&longest)));
    for body in [
        given(json!(1)),
        given(json!(format!("{longest}1"))),
        json!({ "companyOptionId": "a" }),
        json!({ "companyOptionId": "a", "gradeOptionId": null }),
        with(bare.clone(), &json!({ "itemId": "inv_1" })),
        json!(["a", "b"]),
        json!(null),
    ] {
        assert_eq!(read(body.clone()), None, "{body}");
    }
}

#[test]
fn an_item_is_what_its_events_make_of_it() {
    let read = |told: &[(&str, Value)]| Loaded::read(&events(told), "acc_1", "inv_1");
    let item = read(&[
        ("created", made(&json!({ "correctedFromItemId": "inv_0" }))),
        ("adjusted", adjusted(1, &json!({}))),
    ]);
    let item = item.unwrap().unwrap();
    assert_eq!((item.version, item.total, item.is_sound), (2, 2, true));
    assert_eq!(item.earlier.as_deref(), Some("inv_0"));
    assert_eq!(item.later, None);
    let moved = adjusted(-1, &json!({ "correctedToItemId": "inv_2" }));
    let gone = [("created", made(&json!({}))), ("adjusted", moved)];
    let item = read(&gone).unwrap().unwrap();
    assert_eq!((item.total, item.earlier), (0, None));
    assert_eq!(item.later.as_deref(), Some("inv_2"));
    assert!(read(&[]).unwrap().is_none());
    let foreign = [("created", made(&json!({ "accountId": "acc_2" })))];
    assert!(read(&foreign).unwrap().is_none());
    // Such a history is read, but nobody can say what is held of it.
    let below = [
        ("created", made(&json!({}))),
        ("adjusted", adjusted(-2, &json!({}))),
    ];
    assert!(!read(&below).unwrap().unwrap().is_sound);
    let odd = [("created", made(&json!({}))), ("moved", json!({}))];
    assert!(matches!(read(&odd), Err(Stop::Failed(_))));
    let half = [("created", made(&json!({ "totalQuantity": 0.5 })))];
    assert!(matches!(read(&half), Err(Stop::Refused(why)) if why == UNREADABLE));
    let mut gap = events(&gone);
    gap.remove(0);
    let gap = Loaded::read(&gap, "acc_1", "inv_1");
    assert!(matches!(gap, Err(Stop::Failed(_))));
}

fn carried(event: Value, receipt: Option<Value>) -> Result<Carried, Stop> {
    let Value::Object(event) = event else {
        panic!("an event is an object")
    };
    Carried::of(&Last {
        event,
        receipt,
        entry: None,
        corrections: 0,
    })
}

#[test]
fn a_card_keeps_what_it_cost() {
    let usd = || "USD".to_owned();
    let bought = |cents| {
        let currency = usd();
        let price = Price { cents, currency };
        let currency = usd();
        (Some(price), Cost::Unit { currency, cents })
    };
    let cost = |receipt: Value| {
        let carried = carried(json!({}), Some(receipt)).unwrap();
        (carried.price, carried.cost)
    };
    let lot = |status: &str, lots: Value| json!({ "quantity": 2, "status": status, "currencyCode": "USD", "allocation": lots });
    // The last copy of a lot is its cheapest.
    let lots =
        json!([{ "quantity": 1, "unitCents": "151" }, { "quantity": 1, "unitCents": "150" }]);
    assert_eq!(cost(lot("actual", lots.clone())), bought(150));
    let total = |is_actual, cents| {
        let currency = usd();
        let total = Cost::Total {
            is_actual,
            currency,
            cents,
        };
        (None, total)
    };
    assert_eq!(cost(lot("estimated", lots)), total(false, 150));
    let below = json!([{ "quantity": 2, "unitCents": "-5" }]);
    assert_eq!(cost(lot("actual", below)), total(true, -5));
    let unknown =
        json!({ "quantity": 1, "status": "unknown", "currencyCode": null, "allocation": [] });
    assert_eq!(cost(unknown), (None, Cost::Unknown));
    let estimate = json!({ "estimate": {
        "preset": "market-rate-v2", "marketUnitAmount": "10.00", "rateBps": 7500, "deductionCents": 30,
    } });
    let rate = lot("estimated", json!([{ "quantity": 2, "unitCents": "720" }]));
    let rated = Cost::MarketRate {
        cents: 1000,
        rate_bps: 7500,
        deduction_cents: 30,
    };
    assert_eq!(cost(with(rate, &estimate)), (None, rated));
    // An item from before receipts has its cost beside the quantity.
    let old = json!({ "acquisitionCostAmount": "1.50", "acquisitionCostCurrencyCode": "USD" });
    let old = carried(old, None).unwrap();
    assert_eq!((old.price, old.cost), bought(150));
    let half = carried(json!({ "acquisitionCostAmount": "1.50" }), None).unwrap();
    assert_eq!((half.price, half.cost), (None, Cost::Unknown));
}

#[test]
fn a_card_keeps_the_day_it_was_bought() {
    let at = "2026-02-01T10:00:00Z";
    let bought = |occurrence: Value| {
        carried(json!({ "acquisitionOccurrence": occurrence }), None)
            .map(|carried| (carried.acquired, carried.source))
    };
    let known =
        bought(json!({ "kind": "occurred", "occurredAt": at, "source": "import-supplied" }));
    let source = Some(json!("import-supplied"));
    assert_eq!(known, Ok((Acquired::read(Some(at)).unwrap(), source)));
    let none = || Ok((Acquired::read(None).unwrap(), None));
    assert_eq!(bought(json!({ "kind": "unknown" })), none());
    let untold = carried(json!({}), None);
    assert_eq!(
        untold.map(|carried| (carried.acquired, carried.source)),
        none()
    );
    let odd = bought(json!({ "kind": "occurred" }));
    assert!(matches!(odd, Err(Stop::Failed(_))));
}

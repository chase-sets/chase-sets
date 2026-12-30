use super::*;

#[test]
fn a_request_is_read_as_javascript_reads_it() {
    let write = |way: Way, body: Value| way.write(&body, " sll_1 ");
    let told = write(
        Way::Add,
        json!({
            "attemptId": ["a"], "lineType": "selected-offer", "offerId": 7, "listingId": null, "quantity": "2",
            "offerStreamVersion": true, "offerPriceAmount": 7.5, "fallbackMode": "create-listing",
            "selectedOptions": [{ "dimensionId": "form", "optionId": 3 }, null],
        }),
    );
    let told = told.unwrap();
    assert_eq!(told.attempt, "a");
    assert_eq!((told.kind, told.target.as_str()), (LINE, TARGET));
    let [Command::Add(add)] = &told.commands[..] else {
        panic!("one line");
    };
    assert_eq!(add.offer.as_deref(), Some("7"));
    assert_eq!((add.quantity, add.offered.version), (Some(2.0), Some(1.0)));
    assert_eq!(add.offered.amount.as_deref(), Some("7.5"));
    assert_eq!(add.options, [("form".to_owned(), "3".to_owned())]);
    assert!(add.is_offer && add.is_listed_else && add.listing.is_none());

    let told = write(Way::Remove, json!([])).unwrap();
    assert_eq!((told.attempt.as_str(), told.target.as_str()), ("", "sll_1"));
    let told = write(Way::RemoveMany, json!({ "lineIds": ["sll_1", ["sll_2 "]] }));
    let lines = ["sll_1", "sll_2"].map(|line| Command::Remove(line.into()));
    assert_eq!(told.unwrap().commands, lines);
    let told = write(Way::RemoveMany, json!({ "lineIds": "sll_1" }));
    assert!(told.unwrap().commands.is_empty());
    for way in [Way::Add, Way::Remove, Way::RemoveMany] {
        let told = write(way, Value::Null);
        assert!(matches!(told, Err(Stop::Failed(_))), "{way:?}");
        assert_eq!(body(way, b"{").is_ok(), way == Way::Remove);
    }
    let odd = json!({ "itemTitle": { "toString": 1 } });
    assert!(matches!(write(Way::Add, odd), Err(Stop::Failed(_))));
    let Err(Stop::Told(answer)) = write(Way::RemoveMany, json!({ "lineIds": [null] })) else {
        panic!("a refusal");
    };
    assert_eq!(answer.status, StatusCode::BAD_REQUEST);
    let detail = &answer.body["error"]["details"][0];
    assert_eq!(detail["code"], "invalid_id_prefix");
}

#[test]
fn a_result_is_told_as_each_route_tells_it() {
    let result = |outcome: &str, message: Value| {
        json!({
            "ownerStatus": "committed", "commitReceipt": { "eventId": "evt_1", "globalPosition": "7" },
            "vector": [{ "outcome": outcome, "lineId": "sll_9", "status": "merged", "version": 3, "message": message }],
        })
    };
    let named = |told: &Answer, id: &str, status: &str| {
        assert_eq!(told.body["id"], id);
        assert_eq!(told.body["status"], status);
        assert_eq!(told.body["version"], 3);
    };
    let done = result("succeeded", Value::Null);
    let told = Way::Add.told("acc_1", TARGET, done.clone());
    assert_eq!(told.status, StatusCode::CREATED);
    named(&told, "sll_9", "merged");
    let position = &told.body["commandReceipt"]["commitPositions"][0];
    assert_eq!(position["maxGlobalPosition"], "7");
    named(
        &Way::Remove.told("acc_1", "sll_1", done.clone()),
        "sll_1",
        "removed",
    );
    named(
        &Way::RemoveMany.told("acc_1", TARGET, done),
        "acc_1",
        "committed",
    );

    let error = |told: Answer| {
        let error = &told.body["error"];
        let said = |name: &str| error[name].as_str().unwrap().to_owned();
        (told.status, said("code"), said("message"))
    };
    let told = Way::Add.told("acc_1", TARGET, result("error", "No.".into()));
    let unresolved = "checkout_attempt_unresolved".to_owned();
    assert_eq!(
        error(told),
        (StatusCode::BAD_REQUEST, unresolved, "No.".to_owned())
    );
    let conflict = json!({ "ownerStatus": "conflict" });
    let told = Way::Add.told("acc_1", TARGET, conflict.clone());
    let code = "checkout_attempt_conflict".to_owned();
    assert_eq!(
        error(told),
        (StatusCode::CONFLICT, code, UNAPPLIED.to_owned())
    );
    let told = Way::RemoveMany.told("acc_1", TARGET, conflict);
    assert_eq!(told.status, StatusCode::CONFLICT);
    assert_eq!(told.body["version"], 0);
    let unsure = json!({ "ownerStatus": "ambiguous", "reason": "history-incomplete" });
    let told = Way::RemoveMany.told("acc_1", TARGET, unsure);
    assert_eq!(told.status, StatusCode::OK);
}

#[test]
fn a_price_somebody_saw_is_the_one_there_is() {
    let price = Price {
        amount: Some("7.50".into()),
        currency: Some("USD".into()),
        version: Some(3),
    };
    assert!(Said::default().is(&price));
    let said = |amount: &str, currency: &str, version| Said {
        amount: Some(amount.into()),
        currency: Some(currency.into()),
        version: Some(version),
    };
    assert!(said("7.50", "usd", 3.0).is(&price));
    for other in [
        said("7.5", "usd", 3.0),
        said("7.50", "eur", 3.0),
        said("7.50", "usd", 4.0),
        said("7.50", "usd", f64::NAN),
    ] {
        assert!(!other.is(&price), "{other:?}");
    }
}

#[test]
fn a_guest_has_no_more_than_fifty_lines() {
    let mut decided = Decided {
        list: List::default(),
        version: 0,
        events: Vec::new(),
    };
    let sale = |n: usize| Sale {
        item: "cat_1".into(),
        product: format!("cat_1::{n}"),
        title: "Weedle".into(),
        terms: Terms {
            quantity: 1.0,
            ..Terms::default()
        },
        ..Sale::default()
    };
    for n in 0..MOST_GUEST_LINES {
        assert_eq!(decided.add("anon_1", true, &sale(n)).unwrap().1, "added");
    }
    assert_eq!(decided.add("anon_1", true, &sale(50)), Err(FULL.into()));
    assert_eq!(decided.add("anon_1", true, &sale(1)).unwrap().1, "merged");
    assert_eq!(decided.add("anon_1", false, &sale(50)).unwrap().1, "added");
    assert_eq!(decided.events.len(), 52);
}

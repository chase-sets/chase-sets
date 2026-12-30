use super::*;

fn asked(body: &Value) -> Result<Asked, Stop> {
    Asked::of(body, &EnglishOfferCollation::try_new().unwrap())
}

fn event(kind: &str, payload: Value) -> Stored {
    Stored {
        id: "evt_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        metadata: json!({}),
        performed_by_user_id: "usr_1".into(),
        for_account_id: "acc_1".into(),
    }
}

/// The ids are those the TypeScript gives the same requests.
#[test]
fn an_attempt_s_alert_is_the_one_the_typescript_names() {
    let attempt = "chkentry_01JZ0000000000000000000000";
    let whole = json!({
        "marketSide": "offer",
        "catalogItemId": " cat_1 ",
        "productId": "cat_1::dim_form:chc_raw",
        "selectedOptions": [
            { "optionId": "chc_raw", "dimensionId": " dim_form" },
            { "optionId": "\u{e9}\"", "dimensionId": "dim_a" },
        ],
        "thresholdAmount": "300",
        "thresholdCurrencyCode": "usd",
    });
    let bare = json!({ "catalogItemId": "cat_1", "productId": "cat_1::" });
    for (body, id) in [
        (whole, "pal_6PYM7ECX17X4F3JREY3MSSKX3T"),
        (bare, "pal_6AGN8S9ATWRN1TA2FF294BJB7C"),
    ] {
        let asked = asked(&body).unwrap();
        assert_eq!(id_of("acc_buyer", attempt, &asked), Ok(id.to_owned()));
    }
}

#[test]
fn a_body_says_what_it_says_and_the_usual_for_the_rest() {
    let usual = Asked {
        side: "listing",
        item: String::new(),
        product: String::new(),
        options: Vec::new(),
        amount: None,
        currency: None,
    };
    for body in [json!([]), json!({}), json!("offer"), json!(5)] {
        assert_eq!(asked(&body).as_ref(), Ok(&usual), "{body}");
    }
    let told = asked(&json!({
        "marketSide": ["offer"],
        "catalogItemId": 5,
        "selectedOptions": [
            { "dimensionId": 2, "optionId": true },
            { "dimensionId": null, "optionId": "x" },
            { "dimensionId": "a" },
            null,
            "text",
            [],
        ],
        "thresholdAmount": 1.5,
        "thresholdCurrencyCode": "",
    }));
    let told = told.unwrap();
    assert_eq!((told.side, told.item.as_str()), ("listing", "5"));
    assert_eq!(
        options(&told.options).to_string(),
        r#"[{"dimensionId":"2","optionId":"true"}]"#
    );
    assert_eq!(told.amount.as_deref(), Some("1.5"));
    assert_eq!(told.currency.as_deref(), Some(""));
    for name in [
        "catalogItemId",
        "productId",
        "productSummary",
        "thresholdAmount",
        "thresholdCurrencyCode",
    ] {
        let odd = json!({ name: { "toString": 1 } });
        assert!(asked(&odd).is_err(), "{name}");
    }
}

#[test]
fn a_threshold_has_both_halves_or_neither() {
    let of = |amount: Value, currency: Value| {
        let body = json!({ "thresholdAmount": amount, "thresholdCurrencyCode": currency });
        threshold(&asked(&body).unwrap())
    };
    let price = |amount: &str| Ok((Some(amount.to_owned()), Some("USD".to_owned())));
    assert_eq!(of(json!(null), json!(" ")), Ok((None, None)));
    for (amount, told) in [
        ("300", "300.00"),
        (" 007.5 ", "7.50"),
        ("0", "0.00"),
        ("9999999999.99", "9999999999.99"),
    ] {
        assert_eq!(of(json!(amount), json!(" usd ")), price(told), "{amount}");
    }
    for amount in [
        "-1",
        "+1",
        ".5",
        "5.",
        "1.001",
        "1e3",
        "1,000",
        "1.2.3",
        "10000000000",
        "99999999999999999999999",
        "\u{663}",
    ] {
        let refused = Err(Stop::said(NO_MONEY));
        assert_eq!(of(json!(amount), json!("USD")), refused, "{amount}");
    }
    assert_eq!(of(json!("1"), json!(null)), Err(Stop::said(HALF)));
    assert_eq!(of(json!(null), json!("dollars")), Err(Stop::said(HALF)));
    for currency in ["US", "USDT", "U1D", "\u{20ac}"] {
        let refused = Err(Stop::said(NO_ISO));
        assert_eq!(of(json!("1"), json!(currency)), refused, "{currency}");
    }
    // Three letters once they are in capitals, as in JavaScript.
    let sharp = of(json!("1"), json!("\u{df}d")).unwrap();
    assert_eq!(sharp.1.as_deref(), Some("SSD"));
}

#[test]
fn an_attempt_has_letters_enough_and_no_others() {
    for (attempt, is_one) in [
        ("a".repeat(21), false),
        ("a".repeat(22), true),
        ("Z9_-".repeat(32), true),
        ("a".repeat(129), false),
        (format!("{}.", "a".repeat(22)), false),
        (format!("{}\n", "a".repeat(22)), false),
    ] {
        assert_eq!(is_attempt(&attempt), is_one, "{attempt}");
    }
}

#[test]
fn a_change_is_made_once_and_never_to_what_is_deleted() {
    let created = event(CREATED, json!({ "alertId": "pal_1", "accountId": "acc_1" }));
    let then = |kinds: &[&str]| {
        let later = kinds
            .iter()
            .map(|kind| event(&format!("discovery.product-alert.{kind}"), json!({})));
        let history: Vec<Stored> = std::iter::once(created.clone()).chain(later).collect();
        Alert::follow(&history).unwrap()
    };
    let (set, paused) = (then(&[]), then(&["paused"]));
    assert_eq!(set.id.as_deref(), Some("pal_1"));
    assert_eq!(set.status, Some("active"));
    assert_eq!(then(&["paused", "resumed"]), set);
    let deleted = then(&["paused", "deleted"]);
    let made = |kind: &'static str| Ok(Some(kind));
    for (change, alert, told) in [
        (Change::Pause, &set, made("discovery.product-alert.paused")),
        (Change::Pause, &paused, Ok(None)),
        (
            Change::Resume,
            &paused,
            made("discovery.product-alert.resumed"),
        ),
        (Change::Resume, &set, Ok(None)),
        (
            Change::Delete,
            &paused,
            made("discovery.product-alert.deleted"),
        ),
        (Change::Delete, &deleted, Ok(None)),
        (Change::Pause, &deleted, Err(Stop::said(DELETED))),
        (Change::Resume, &deleted, Err(Stop::said(DELETED))),
    ] {
        assert_eq!(change.decide(alert), told, "{change:?}");
    }
    for change in [Change::Pause, Change::Resume, Change::Delete] {
        assert_eq!(
            change.decide(&Alert::default()),
            Err(Stop::said(NOT_MADE)),
            "{change:?}"
        );
    }
    assert!(Alert::follow(&[event("discovery.other", json!({}))]).is_err());
}

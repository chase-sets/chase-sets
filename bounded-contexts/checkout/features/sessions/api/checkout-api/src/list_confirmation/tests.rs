use super::*;

const ID: &str = "slc_1";

fn stored(told: &[(&str, Value)]) -> Vec<Stored> {
    let stored = |(at, (kind, payload)): (usize, &(&str, Value))| Stored {
        id: format!("evt_{at}"),
        version: at as i64 + 1,
        position: at as i64 + 1,
        kind: format!("checkout.sell-list.{kind}"),
        payload: payload.clone(),
        metadata: json!({}),
        performed_by_user_id: String::new(),
        for_account_id: String::new(),
    };
    told.iter().enumerate().map(stored).collect()
}

fn line(id: &str) -> (&'static str, Value) {
    let line =
        json!({ "sellerAccountId": "acc_1", "lineId": id, "lineType": "product", "quantity": 3 });
    ("line-added", line)
}

fn confirmed() -> Value {
    json!({
        "sellerAccountId": "acc_1",
        "confirmationId": ID,
        "confirmedAt": "2026-12-01T10:00:00.000Z",
        "completedLineIds": ["sll_1"],
        "remainingLineQuantities": [{ "lineId": "sll_2", "quantity": 2 }],
        "readinessEvidence": { "snapshotId": "x" },
        "sellerEvidence": {
            "shipFrom": { "status": "ready", "country": "US", "region": "TX", "postalCode": "78701" },
            "payout": { "status": "ready", "readinessStatus": "ready" },
            "label": { "status": "ready" },
            "risk": { "status": "clear" },
            "provider": { "status": "ready" },
            "freshness": { "status": "current" },
        },
        "handoffSummary": { "acceptedOfferCount": 1, "publishedListingCount": 0 },
    })
}

/// What is told of a confirmation of a list of two lines.
fn read_of(confirmation: Value) -> Result<Option<Row>, Failed> {
    let history = [
        line("sll_1"),
        line("sll_2"),
        ("checkout-confirmed", confirmation),
    ];
    told(&stored(&history), "acc_1", ID)
}

#[test]
fn a_confirmation_is_told_as_it_was_stored() {
    let row = read_of(confirmed()).unwrap().unwrap();
    assert_eq!(row["confirmation_id"], ID);
    assert_eq!(row["handoff_summary"], confirmed()["handoffSummary"]);
    let mut hashed = confirmed();
    hashed["requestHash"] = "a".repeat(64).into();
    let hash = hash(&hashed);
    hashed["resultHash"] = hash.into();
    assert!(read_of(hashed.clone()).is_ok_and(|row| row.is_some()));
    hashed["handoffSummary"]["acceptedOfferCount"] = 2.into();
    assert!(read_of(hashed).is_err());
}

#[test]
fn a_confirmation_the_list_did_not_allow_is_not_told() {
    for (at, (path, value)) in [
        ("/sellerAccountId", json!("acc_2")),
        ("/confirmedAt", json!("2026-02-30T10:00:00.000Z")),
        ("/confirmedAt", json!(" 2026-12-01T10:00:00.000Z")),
        ("/completedLineIds", json!(["sll_1", "sll_1"])),
        ("/completedLineIds", json!(["sll_3"])),
        ("/completedLineIds", json!(["sll_1", "sll_2"])),
        ("/remainingLineQuantities/0/quantity", json!(4)),
        ("/remainingLineQuantities/0/quantity", json!(0)),
        ("/remainingLineQuantities/0", json!({ "lineId": "sll_2" })),
        ("/readinessEvidence", json!(null)),
        ("/sellerEvidence/risk/status", json!("hold")),
        ("/sellerEvidence/payout/readinessStatus", json!("pending")),
        ("/sellerEvidence/shipFrom/region", json!("")),
    ]
    .into_iter()
    .enumerate()
    {
        let mut odd = confirmed();
        *odd.pointer_mut(path).unwrap() = value;
        assert!(read_of(odd).is_err(), "{at}");
    }
    for name in ["note", "requestHash", "resultHash"] {
        let mut more = confirmed();
        more[name] = "".into();
        assert!(read_of(more).is_err(), "{name}");
    }
}

#[test]
fn a_sale_may_leave_no_line_behind() {
    let sale = |offers: i64| {
        let mut sale = confirmed();
        sale["completedLineIds"] = json!([]);
        sale["remainingLineQuantities"] = json!([]);
        sale["handoffSummary"]["acceptedOfferCount"] = offers.into();
        sale
    };
    assert!(read_of(sale(1)).is_ok_and(|row| row.is_some()));
    assert!(read_of(sale(0)).is_err());
}

#[test]
fn a_confirmation_is_one_of_the_seller_s_own_list() {
    let once = [
        line("sll_1"),
        line("sll_2"),
        ("checkout-confirmed", confirmed()),
    ];
    let history = stored(&once);
    assert_eq!(told(&history, "acc_1", "slc_2"), Ok(None));
    assert_eq!(told(&[], "acc_1", ID), Ok(None));
    assert!(told(&history, "acc_2", ID).is_err());
    let mut again = confirmed();
    again["completedLineIds"] = json!([]);
    let twice = [&once[..], &[("checkout-confirmed", again)]].concat();
    assert!(told(&stored(&twice), "acc_1", ID).is_err());
    // Whatever the list cannot read, no confirmation is told of.
    let odd = [&once[..], &[("noted", json!({}))]].concat();
    assert!(told(&stored(&odd), "acc_1", "slc_2").is_err());
}

#[test]
fn a_time_is_of_the_calendar() {
    for (text, is_so) in [
        ("2026-12-01T10:00:00Z", true),
        ("2026-12-01T10:00:00.1Z", true),
        ("2024-02-29T23:59:59.999Z", true),
        ("2026-02-29T10:00:00Z", false),
        ("2026-12-01T24:00:00Z", false),
        ("2026-12-01T10:00:00.Z", false),
        ("2026-12-01T10:00:00.1234Z", false),
        ("2026-12-01T10:00:00", false),
        ("2026-12-01 10:00:00Z", false),
        ("2026-12-01T10:00:00+00:00", false),
    ] {
        assert_eq!(is_time(text), is_so, "{text}");
    }
}

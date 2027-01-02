use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use super::AT;
use crate::{
    Product,
    private_curve::{Evidence, Name, Policies, build},
};

/// A time so many hours before the capture, in milliseconds.
fn before(hours: i64) -> i64 {
    1_797_595_200_000 - hours * 3_600_000
}

/// What a seller's connection read of a card's market two hours before the
/// capture, and two sales of their own.
fn evidence() -> Value {
    let sales = [
        ("Near Mint", "Foil", 480, 1, 900, 0, 1),
        ("Near Mint", "Foil", 144, 1, 3000, 0, 1),
        ("Damaged", "Foil", 120, 1, 400, 131, 1),
        ("Near Mint", "Foil", 96, 2, 1100, 131, 1),
        ("Near Mint", "Foil", 72, 1, 1000, 130, 2),
        ("Near Mint", "Normal", 60, 1, 700, 0, 1),
        ("Near Mint", "Foil", 48, 1, 499, 500, 1),
        ("Near Mint", "Foil", 24, 1, 1200, 0, 1),
        ("Near Mint", "Foil", 6, 0, 1250, 100, 1),
    ];
    let mut sales = sales.map(sold).to_vec();
    // Another card, maybe, under this one's name.
    let mut photo = sold(("Near Mint", "Foil", 12, 1, 100, 0, 1));
    photo["listingType"] = "ListingWithPhotos".into();
    sales.push(photo);
    let asks = [
        ("Near Mint", "Foil", 1, 1160),
        ("Damaged", "Foil", 2, 410),
        ("Lightly Played", "Foil", 1, 1190),
        ("Unopened", "Foil", 3, 100),
        ("Near Mint", "Normal", 4, 100),
    ];
    let asks = asks.map(|(condition, variant, seller, cents)| {
        json!({
            "condition": condition,
            "variant": variant,
            "language": "English",
            "deliveredCents": cents,
            "seller": seller,
        })
    });
    json!({
        "sales": sales,
        "ownSales": [
            { "quantity": 1, "unitCents": 1000, "soldAt": before(96) },
            { "quantity": 1, "unitCents": 1200, "soldAt": before(49) },
        ],
        "salesWindows": [[before(2400), before(2)]],
        "supply": { "capturedAt": before(2), "complete": true, "asks": asks },
    })
}

/// A condition and variant, the hours since, a quantity, the cents of a unit and
/// of the shipping, and how many alike there were.
type Sold = (&'static str, &'static str, i64, i64, i64, i64, usize);

fn sold((condition, variant, hours, quantity, unit, shipping, occurrences): Sold) -> Value {
    json!({
        "condition": condition,
        "variant": variant,
        "language": "English",
        "listingType": "ListingWithoutPhotos",
        "quantity": quantity,
        "unitCents": unit,
        "shippingCents": shipping,
        "soldAt": before(hours),
        "occurrences": occurrences,
    })
}

/// The private curve of the foil in a condition from its latest sales, and what it
/// was built from.
fn private_curve(evidence: &Value, condition: &str, sales: usize) -> Option<Value> {
    let evidence: Evidence = serde_json::from_value(evidence.clone()).unwrap();
    let policies = json!({
        "demandCurve": {
            "conditionOrder": ["Near Mint", "Lightly Played", "Damaged"],
            "decayHalfLifeDays": 7,
            "historyDays": 90,
            "salesLimit": sales,
            "hopelessHorizonDays": 3,
            "freshForHours": 48,
            "minimumObservationsPerCondition": 2,
            "percentiles": [5, 50, 95],
            "siblingRatioReachLimit": 25,
            "zipfExponentBounds": { "minimum": 0, "maximum": 2 },
        },
        "providerObservation": { "freeShippingThreshold": "5.00" },
    });
    let product = Product {
        catalog_item_id: "cat_1".to_owned(),
        product_id: "prd_1".to_owned(),
    };
    let name = Name {
        condition: condition.to_owned(),
        variant: "Foil".to_owned(),
        language: "English".to_owned(),
    };
    let policies = Policies::try_from(policies).unwrap();
    let own = build(&evidence, &product, &name, "USD", AT, &policies)?;
    Some(json!({ "curve": own.curve, "source": own.source }))
}

/// A percentile, its price in cents and before it is rounded, the days between its
/// buyers, its sellers, its median wait and its sales.
type Point = (i32, &'static str, f64, f64, i32, f64, i32);

fn point((percentile, price, exact, interval, sellers, days, sales): Point) -> Value {
    json!({
        "percentile": percentile,
        "priceAmount": price,
        "exactPrice": exact,
        "buyerArrivalIntervalDays": interval,
        "competingSellerCount": sellers,
        "storeWinShare": 1.0 / (f64::from(sellers) + 1.0),
        "medianSellDays": days,
        "qualifyingSaleCount": sales,
        "historyCapped": true,
        "hopeless": days > 3.0,
        "supplyStatus": "observed",
        "salesCoverage": "complete",
    })
}

/// Every number is what `buildSellerMarketCurve` makes of the same evidence.
#[test]
fn a_private_curve_is_the_one_the_incumbent_builds() {
    let points = [
        (
            5,
            "4.99",
            4.99,
            0.8166907297689858,
            0,
            0.5660868767288167,
            6,
        ),
        (
            50,
            "11.66",
            11.655,
            1.2202521814783232,
            1,
            1.6916287183276448,
            4,
        ),
        (
            95,
            "13.14",
            13.136584364437853,
            3.957309074889465,
            2,
            8.228992883591754,
            1,
        ),
    ];
    let mut expected = json!({
        "curve": {
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "version": 0,
            "providerCondition": "Near Mint",
            "providerVariant": "Foil",
            "providerLanguage": "English",
            "fingerprint": "seller-market:2026-12-18T10:00:00.000Z:6",
            "modelVersion": "seller-market-evidence-v2",
            "policyRevisionId": "seller-market-evidence-launch-policy",
            "ladderMethod": "sibling-market-ratio",
            "anchorCondition": null,
            "exposureStartReason": "sales-cap",
            "salesCoverage": "complete",
            "supplyStatus": "observed",
            "ownSellerExclusionApplied": true,
            "builtAt": AT,
            "currencyCode": "USD",
            "freshUntil": "2026-12-20T10:00:00.000Z",
            "points": points.map(point),
        },
        "source": {
            "kind": "seller-tcgplayer",
            "capturedAt": "2026-12-18T10:00:00.000Z",
            "saleCount": 6,
            "ownSalesExcluded": 1,
        },
    });
    let mut own = evidence();
    let built = |own: &Value| js::identity(&private_curve(own, "Near Mint", 6).unwrap());
    assert_eq!(built(&own), js::identity(&expected));

    // Asks are only counted, so their order changes nothing.
    own["supply"]["asks"].as_array_mut().unwrap().reverse();
    assert_eq!(built(&own), js::identity(&expected));

    // A read that did not see every ask knows the sellers below the last it saw,
    // and that there are no fewer above it.
    own["supply"]["complete"] = false.into();
    let unread = &mut expected["curve"]["points"][2];
    for member in ["competingSellerCount", "storeWinShare", "medianSellDays"] {
        unread[member] = Value::Null;
    }
    unread["storeWinShareAtMost"] = json!(1.0 / 3.0);
    unread["hopeless"] = false.into();
    unread["supplyStatus"] = "truncated".into();
    assert_eq!(built(&own), js::identity(&expected));
}

/// As above, for other evidence.
#[test]
fn only_the_days_that_were_read_count_and_every_condition_does() {
    let built = |own: &Value, condition: &str| {
        let own = private_curve(own, condition, 100).unwrap();
        let members = ["ladderMethod", "exposureStartReason"];
        (
            members.map(|member| own["curve"][member].as_str().unwrap().to_owned()),
            own["source"]["saleCount"].as_u64().unwrap(),
            js::identity(&own["curve"]["points"]),
        )
    };
    let told = |method: &str, reason: &str, sales: u64, points: &[Value]| {
        (
            [method, reason].map(str::to_owned),
            sales,
            js::identity(&json!(points)),
        )
    };
    let mut parts = evidence();
    parts["salesWindows"] = json!([[before(40), before(2)], [before(130), before(60)]]);
    let mut dearest = point((95, "21.90", 21.904420741894686, 1.0, 2, 1.0, 0));
    dearest["buyerArrivalIntervalDays"] = Value::Null;
    dearest["medianSellDays"] = Value::Null;
    let expected = [
        point((
            5,
            "4.99",
            4.99,
            0.8782682021363196,
            0,
            0.6087691280862421,
            5,
        )),
        point((
            50,
            "11.66",
            11.655,
            1.0845281943693634,
            1,
            1.5034753203297853,
            4,
        )),
        dearest,
    ];
    assert_eq!(
        built(&parts, "Near Mint"),
        told("sibling-market-ratio", "sales-cap", 8, &expected)
    );
    parts["salesWindows"] = json!([]);
    assert_eq!(private_curve(&parts, "Near Mint", 100), None);

    let mut worn = evidence();
    worn["sales"].as_array_mut().unwrap().extend(
        [
            ("Lightly Played", "Foil", 30, 1, 1000, 0, 1),
            ("Lightly Played", "Foil", 100, 1, 950, 0, 1),
            ("Damaged", "Foil", 20, 1, 500, 0, 1),
        ]
        .map(sold),
    );
    let points = |prices: [(&'static str, f64); 3]| {
        let rest = [
            (5, 1.2703251295836078, 0, 0.8805222819653249, 11),
            (50, 2.5169495434710583, 2, 5.233849439005817, 5),
            (95, 18.140764164246807, 2, 37.7226586009517, 1),
        ];
        let points = prices.into_iter().zip(rest);
        points
            .map(
                |((price, exact), (percentile, interval, sellers, days, sales))| {
                    let mut own = point((percentile, price, exact, interval, sellers, days, sales));
                    own["historyCapped"] = false.into();
                    own
                },
            )
            .collect::<Vec<_>>()
    };
    for (condition, prices) in [
        (
            "Near Mint",
            [
                ("4.99", 4.99),
                ("11.88", 11.882275753440249),
                ("20.90", 20.904183450747045),
            ],
        ),
        (
            "Lightly Played",
            [
                ("2.89", 2.890888836512503),
                ("6.88", 6.883835336269259),
                ("12.11", 12.110555225285381),
            ],
        ),
    ] {
        assert_eq!(
            built(&worn, condition),
            told(
                "time-controlled-zipf",
                "history-window",
                11,
                &points(prices)
            ),
            "{condition}"
        );
    }
}

#[test]
fn a_condition_that_sold_for_nothing_takes_the_price_of_the_nearest() {
    let ladder = |own: &Value| {
        let own = private_curve(own, "Near Mint", 6).unwrap();
        ["ladderMethod", "anchorCondition"].map(|member| own["curve"][member].clone())
    };
    let mut own = evidence();
    for place in [0, 1, 3, 4] {
        own["sales"][place]["unitCents"] = 0.into();
    }
    let damaged = [json!("sibling-market-ratio"), json!("Damaged")];
    assert_eq!(ladder(&own), damaged);
    own["sales"].as_array_mut().unwrap().remove(2);
    let neutral = [json!("neutral-condition-fallback"), Value::Null];
    assert_eq!(ladder(&own), neutral);
}

#[test]
fn evidence_that_is_old_or_too_little_builds_no_curve() {
    let own = evidence();
    let read_at = |ms: i64| {
        let mut own = own.clone();
        own["supply"]["capturedAt"] = ms.into();
        private_curve(&own, "Near Mint", 6)
    };
    assert!(read_at(before(48)).is_some());
    assert_eq!(read_at(before(48) - 1), None);
    let mut unseen = own.clone();
    unseen["supply"] = Value::Null;
    assert_eq!(private_curve(&unseen, "Near Mint", 6), None);

    let first = |sales: usize| {
        let mut own = own.clone();
        own["sales"].as_array_mut().unwrap().truncate(sales);
        private_curve(&own, "Near Mint", 6)
    };
    assert!(first(2).is_some());
    assert_eq!(first(1), None);

    // A condition that never sold has the curve of the others, unless its policy
    // does not order it.
    let unsold = private_curve(&own, "Lightly Played", 6).unwrap();
    assert_eq!(unsold["curve"]["anchorCondition"], "Near Mint");
    assert_eq!(private_curve(&own, "Unopened", 6), None);
}

#[test]
fn asks_of_another_printing_or_language_alone_build_no_curve() {
    let whole = private_curve(&evidence(), "Near Mint", 6);
    let asked = |variant: Option<&str>, language: Option<&str>| {
        let mut own = evidence();
        own["supply"]["variant"] = json!(variant);
        own["supply"]["language"] = json!(language);
        private_curve(&own, "Near Mint", 6)
    };
    for (variant, language) in [
        (None, None),
        (Some("Foil"), None),
        (None, Some("English")),
        (Some("Foil"), Some("English")),
    ] {
        assert_eq!(asked(variant, language), whole, "{variant:?} {language:?}");
    }
    for (variant, language) in [
        (Some("Normal"), None),
        (None, Some("Japanese")),
        (Some("Foil"), Some("Japanese")),
        (Some("Normal"), Some("English")),
        (Some("foil"), None),
    ] {
        assert_eq!(asked(variant, language), None, "{variant:?} {language:?}");
    }
}

#[test]
fn as_many_sales_are_taken_for_the_sellers_own_as_can_be() {
    let excluded = |market: &[(i64, i64, i64)], own: &[(i64, i64, i64)]| {
        let sold = |&(hours, quantity, cents): &(i64, i64, i64)| {
            json!({
                "condition": "Near Mint",
                "variant": "Normal",
                "language": "English",
                "listingType": "ListingWithoutPhotos",
                "quantity": quantity,
                "unitCents": cents,
                "shippingCents": 0,
                "soldAt": before(-hours),
                "occurrences": 1,
            })
        };
        let sales: Vec<_> = market.iter().map(sold).collect();
        let own: Vec<_> = own.iter().map(sold).collect();
        let rows = json!({
            "sales": sales,
            "ownSales": own,
            "salesWindows": [],
            "supply": null,
        });
        let evidence: Evidence = serde_json::from_value(rows).unwrap();
        evidence.own_sales_excluded
    };
    // The hours of either.
    let cases: [(&[i64], &[i64], usize); 9] = [
        // The nearest first would leave the second of their own none within a day.
        (&[-23, 1], &[0, 23], 2),
        (&[0], &[0, 1], 1),
        (&[0, 0], &[0], 1),
        (&[-24, 24], &[0], 1),
        (&[-25, 25], &[0], 0),
        (&[-30, -20, -10, 0, 10, 20, 30], &[-5, 5, 15, 25, 35, 45], 6),
        (&[-23, 1, 30], &[0, 23, 50], 3),
        (&[-40, -10, 5, 47], &[-20, 0, 24, 30], 4),
        (&[0, 1, 2], &[-24, 26], 2),
    ];
    for (market, own, expected) in cases {
        let alike = |hours: &[i64]| -> Vec<_> { hours.iter().map(|own| (*own, 1, 425)).collect() };
        assert_eq!(excluded(&alike(market), &alike(own)), expected, "{own:?}");
    }
    let market = [(0, 1, 425), (0, 2, 425), (0, 1, 426)];
    assert_eq!(excluded(&market, &[(1, 2, 425)]), 1);
    assert_eq!(excluded(&market, &[(1, 3, 425), (1, 1, 427)]), 0);
}

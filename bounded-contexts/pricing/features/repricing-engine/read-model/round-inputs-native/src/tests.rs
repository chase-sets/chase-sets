use std::collections::HashMap;

use chase_sets_pricing_repricing_round_planner as planner;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

use crate::{
    Product,
    opening::{Opening, currency, market, ruled, unlimited},
    policy::Policy,
    private_curve::{Evidence, Name, build},
    shipping::Order,
};

const QUERIES: &str = include_str!("../../queries.ts");

/// The order of `net-shipping.test.ts`: two lines in one package, for which the
/// seller paid 201 cents and was paid 100.
fn order() -> Value {
    json!({
        "lines": [
            { "lineId": "b", "sku": "sku2", "shipmentId": "shipment", "unitCents": 200, "quantity": 2 },
            { "lineId": "a", "sku": "sku1", "shipmentId": "shipment", "unitCents": 100, "quantity": 1 },
        ],
        "facts": [
            { "kind": "order", "seller": "seller", "subtotal": 500, "buyerShipping": 105, "lines": 2 },
            { "kind": "payout", "seller": "seller", "currency": "USD", "shipping": 100 },
            package("shipment", &[("a", 1), ("b", 2)]),
        ],
        "postage": [
            label("shipment", "first", 201, 3),
            { "kind": "count", "shipmentId": "shipment", "count": 1 },
        ],
    })
}

fn package(shipment: &str, members: &[(&str, i64)]) -> Value {
    let members = members
        .iter()
        .map(|(line, quantity)| json!({ "lineId": line, "quantity": quantity }));
    json!({
        "kind": "package",
        "seller": "seller",
        "shipmentId": shipment,
        "packageId": "pack",
        "members": members.collect::<Vec<_>>(),
    })
}

fn label(shipment: &str, label: &str, cents: i64, version: i64) -> Value {
    json!({
        "kind": "label",
        "shipmentId": shipment,
        "label": label,
        "currency": "USD",
        "cents": cents,
        "version": version,
    })
}

fn refund(label: &str, refunded: bool) -> Value {
    json!({ "kind": "refund", "shipmentId": "shipment", "label": label, "refunded": refunded })
}

fn void(version: i64) -> Value {
    json!({ "kind": "void", "shipmentId": "shipment", "version": version })
}

fn net_cents(order: Value, seller: &str, currency: &str) -> Option<i64> {
    let order: Order = serde_json::from_value(order).unwrap();
    let own = order.net_shipping(seller, currency)?;
    assert_eq!(own.subtotal, 500);
    Some(own.net_cents)
}

#[test]
fn the_postage_of_an_order_is_that_of_the_label_on_its_package() {
    let (first, second) = (
        label("shipment", "first", 201, 3),
        label("shipment", "second", 198, 5),
    );
    for (postage, expected) in [
        (json!([first]), Some(101)),
        (json!([first, first]), Some(101)),
        (json!([]), None),
        // Only a refund tells which of two labels was not used.
        (json!([first, second]), None),
        (json!([refund("first", true), first]), None),
        (json!([refund("first", true), first, second]), Some(98)),
        (json!([second, refund("first", false), first]), Some(299)),
        (json!([first, refund("first", false)]), Some(101)),
        (json!([first, refund("unknown", true)]), None),
        (
            json!([first, refund("first", true), refund("first", false), second]),
            None,
        ),
        (json!([first, label("shipment", "first", 198, 5)]), None),
        // A label bought before the last void is not on the package.
        (json!([void(4), first]), None),
        (
            json!([second, refund("first", true), void(4), first]),
            Some(98),
        ),
        (
            json!([second, refund("first", true), void(6), first, void(4)]),
            None,
        ),
        (json!([label("shipment", "", 201, 3)]), None),
        (json!([label("shipment", "first", 0, 3)]), None),
        (json!([label("shipment", "first", 1 << 53, 3)]), None),
        (json!([first, label("elsewhere", "first", 201, 3)]), None),
        (
            json!([first, label("elsewhere", "other", 201, 3)]),
            Some(101),
        ),
        (
            json!([first, { "kind": "count", "shipmentId": "shipment", "count": 2 }]),
            None,
        ),
        (
            json!([first, { "kind": "excluded", "shipmentId": "shipment" }]),
            None,
        ),
    ] {
        let mut order = order();
        order["postage"] = postage;
        assert_eq!(
            net_cents(order.clone(), "seller", "USD"),
            expected,
            "{}",
            order["postage"]
        );
    }
}

#[test]
fn an_order_whose_facts_disagree_has_no_net_shipping() {
    let facts = |own: Value| json!({ "facts": own });
    let [sale, payout, packed] = [0, 1, 2].map(|at| order()["facts"][at].clone());
    let sold = |member: &str, value: Value| {
        let mut sale = sale.clone();
        sale[member] = value;
        facts(json!([sale, payout, packed]))
    };
    let paid = |member: &str, value: Value| {
        let mut payout = payout.clone();
        payout[member] = value;
        facts(json!([sale, payout, packed]))
    };
    let lines = |member: &str, value: Value| {
        let mut lines = order()["lines"].clone();
        lines[0][member] = value;
        json!({ "lines": lines })
    };
    let mut unpacked = packed.clone();
    unpacked["packageId"] = Value::Null;
    for change in [
        facts(json!([payout, packed])),
        facts(json!([sale, packed])),
        facts(json!([sale, payout])),
        facts(json!([sale, sale, payout, packed])),
        facts(json!([sale, payout, payout, packed])),
        facts(json!([sale, payout, packed, packed])),
        facts(json!([sale, payout, packed, { "kind": "excluded" }])),
        facts(json!([sale, payout, unpacked])),
        facts(json!([sale, payout, package("shipment", &[("a", 1)])])),
        facts(json!([
            sale,
            payout,
            package("shipment", &[("a", 1), ("b", 1)])
        ])),
        facts(json!([
            sale,
            payout,
            package("elsewhere", &[("a", 1), ("b", 2)])
        ])),
        sold("seller", json!("other")),
        sold("subtotal", json!(501)),
        sold("lines", json!(1)),
        sold("buyerShipping", json!(99)),
        paid("seller", json!("other")),
        paid("currency", json!("CAD")),
        paid("shipping", json!(-1)),
        lines("sku", json!("")),
        lines("sku", Value::Null),
        lines("quantity", json!(1)),
        lines("shipmentId", json!("elsewhere")),
    ] {
        let mut order = order();
        for (member, value) in change.as_object().unwrap() {
            order[member] = value.clone();
        }
        assert_eq!(net_cents(order, "seller", "USD"), None, "{change}");
    }
    assert_eq!(net_cents(order(), "other", "USD"), None);
    assert_eq!(net_cents(order(), "seller", "CAD"), None);
}

#[test]
fn each_package_is_charged_its_own_label_once() {
    let mut order = order();
    order["lines"][0]["shipmentId"] = "two".into();
    order["facts"][2] = package("shipment", &[("a", 1)]);
    let facts = order["facts"].as_array_mut().unwrap();
    facts.push(package("two", &[("b", 2)]));
    order["postage"] = json!([label("shipment", "a", 198, 5), label("two", "b", 198, 5)]);
    assert_eq!(net_cents(order.clone(), "seller", "USD"), Some(296));
    order["postage"][1]["label"] = "a".into();
    assert_eq!(net_cents(order, "seller", "USD"), None);
}

/// The capture of the private curves below.
const AT: &str = "2026-12-18T12:00:00.000Z";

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
    let sales = sales.map(
        |(condition, variant, hours, quantity, unit, shipping, occurrences)| {
            json!({
                "condition": condition,
                "variant": variant,
                "language": "English",
                "quantity": quantity,
                "unitCents": unit,
                "shippingCents": shipping,
                "soldAt": before(hours),
                "occurrences": occurrences,
            })
        },
    );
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
        "supply": { "capturedAt": before(2), "complete": true, "asks": asks },
    })
}

/// The private curve of the foil in a condition, and what it was built from.
fn private_curve(evidence: &Value, condition: &str) -> Option<Value> {
    let evidence: Evidence = serde_json::from_value(evidence.clone()).unwrap();
    let policies = json!({
        "demandCurve": {
            "conditionOrder": ["Near Mint", "Lightly Played", "Damaged"],
            "decayHalfLifeDays": 7,
            "historyDays": 90,
            "salesLimit": 6,
            "hopelessHorizonDays": 3,
            "freshForHours": 48,
            "percentiles": [5, 50, 95],
            "siblingRatioReachLimit": 25,
        },
        "marketEstimate": {
            "sourceWeights": { "externalComp": 0.4 },
            "minimumEffectiveSampleSize": 2,
        },
        "statHygiene": { "minimumTradeSample": 3, "outlierTrimPercentile": 20 },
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
    let policies = serde_json::from_value(policies).unwrap();
    let own = build(&evidence, &product, &name, "USD", AT, &policies)?;
    Some(json!({ "curve": own.curve, "source": own.source }))
}

/// Every number is what `buildSellerMarketCurve` makes of the same evidence.
#[test]
fn a_private_curve_is_the_one_the_incumbent_builds() {
    let points = [
        (5, "11.30", 1.3720165097290318, 0, 0.9510093754003751, 4),
        (50, "11.74", 2.404670307308615, 1, 3.3335808873743673, 2),
        (95, "13.25", 4.637226130972813, 2, 9.642840654908127, 1),
    ];
    let points = points.map(|(percentile, price, interval, sellers, days, sales)| {
        json!({
            "percentile": percentile,
            "priceAmount": price,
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
    });
    let mut expected = json!({
        "curve": {
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "version": 0,
            "providerCondition": "Near Mint",
            "providerVariant": "Foil",
            "providerLanguage": "English",
            "fingerprint": "seller-market:2026-12-18T10:00:00.000Z:6",
            "modelVersion": "seller-market-evidence-v1",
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
            "points": points,
        },
        "source": {
            "kind": "seller-tcgplayer",
            "capturedAt": "2026-12-18T10:00:00.000Z",
            "saleCount": 6,
            "ownSalesExcluded": 1,
        },
    });
    let mut own = evidence();
    let built = |own: &Value| js::identity(&private_curve(own, "Near Mint").unwrap());
    assert_eq!(built(&own), js::identity(&expected));

    // Asks are only counted, so their order changes nothing.
    own["supply"]["asks"].as_array_mut().unwrap().reverse();
    assert_eq!(built(&own), js::identity(&expected));

    // A read that did not see every ask cannot say how many sellers compete.
    own["supply"]["complete"] = false.into();
    expected["curve"]["supplyStatus"] = "truncated".into();
    for point in expected["curve"]["points"].as_array_mut().unwrap() {
        for member in ["competingSellerCount", "storeWinShare", "medianSellDays"] {
            point[member] = Value::Null;
        }
        point["hopeless"] = false.into();
        point["supplyStatus"] = "truncated".into();
    }
    assert_eq!(built(&own), js::identity(&expected));
}

#[test]
fn a_condition_that_sold_for_nothing_takes_the_price_of_the_nearest() {
    let ladder = |own: &Value| {
        let own = private_curve(own, "Near Mint").unwrap();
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
        private_curve(&own, "Near Mint")
    };
    assert!(read_at(before(48)).is_some());
    assert_eq!(read_at(before(48) - 1), None);
    let mut unseen = own.clone();
    unseen["supply"] = Value::Null;
    assert_eq!(private_curve(&unseen, "Near Mint"), None);

    let first = |sales: usize| {
        let mut own = own.clone();
        own["sales"].as_array_mut().unwrap().truncate(sales);
        private_curve(&own, "Near Mint")
    };
    assert!(first(4).is_some());
    assert_eq!(first(3), None);
    assert_eq!(private_curve(&own, "Lightly Played"), None);

    // Nor does a condition that its policy does not order.
    let unordered = own.to_string().replace("Near Mint", "Unopened");
    let unordered = serde_json::from_str(&unordered).unwrap();
    assert_eq!(private_curve(&unordered, "Unopened"), None);
}

#[test]
fn as_many_sales_are_taken_for_the_sellers_own_as_can_be() {
    let excluded = |market: &[(i64, i64, i64)], own: &[(i64, i64, i64)]| {
        let sold = |&(hours, quantity, cents): &(i64, i64, i64)| {
            json!({
                "condition": "Near Mint",
                "variant": "Normal",
                "language": "English",
                "quantity": quantity,
                "unitCents": cents,
                "shippingCents": 0,
                "soldAt": before(-hours),
                "occurrences": 1,
            })
        };
        let sales: Vec<_> = market.iter().map(sold).collect();
        let own: Vec<_> = own.iter().map(sold).collect();
        let rows = json!({ "sales": sales, "ownSales": own, "supply": null });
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

#[test]
fn the_policy_is_read_within_its_bounds() {
    let launch = json!({
        "productRoundCooldownMinutes": 30, "pauseResumeStableHours": 12,
        "repauseCooldownHours": 1, "lastSoldFreshForDays": 30, "shippingBasketHistoryDays": 90,
        "hardAskOutlierPriceRatio": 10, "spiralBreakerRounds": 3,
        "spiralBreakerFreezeMinutes": 120,
    });
    assert_eq!(Policy::decode(&launch), Some(Policy::LAUNCH));
    let mut early = launch.clone();
    for name in [
        "shippingBasketHistoryDays",
        "spiralBreakerRounds",
        "spiralBreakerFreezeMinutes",
    ] {
        early.as_object_mut().unwrap().remove(name);
    }
    assert_eq!(Policy::decode(&early), Some(Policy::LAUNCH));
    for refused in [
        json!({ "productRoundCooldownMinutes": 14 }),
        json!({ "pauseResumeStableHours": 73 }),
        json!({ "repauseCooldownHours": -1 }),
        json!({ "lastSoldFreshForDays": 0 }),
        json!({ "shippingBasketHistoryDays": 1.5 }),
        json!({ "hardAskOutlierPriceRatio": "ten" }),
        json!({ "spiralBreakerRounds": 2.5 }),
        json!({ "spiralBreakerFreezeMinutes": 1441 }),
    ] {
        let mut own = launch.clone();
        let refused = refused.as_object().unwrap().clone();
        own.as_object_mut().unwrap().extend(refused);
        assert_eq!(Policy::decode(&own), None);
    }
    assert_eq!(Policy::decode(&json!([])), None);
}

/// A policy's only rule, with what a case changes of it.
fn rules(change: Value) -> Value {
    let mut directive = json!({
        "currencyCode": "USD",
        "anchorChain": [{ "source": "market-estimate" }],
        "offset": { "mode": "percent", "percent": 0 },
        "floor": { "mode": "absolute", "amount": "1.00" },
        "ceiling": null,
        "tolerance": { "mode": "absolute", "amount": "0.05" },
        "rounding": { "mode": "none" },
        "maxMovePercent": 5,
        "terminal": { "kind": "hold" },
    });
    for (member, value) in change.as_object().unwrap() {
        directive[member] = value.clone();
    }
    json!([{ "conditions": [], "directive": directive }])
}

fn estimate(amount: &str, fresh_until: &str) -> Value {
    json!({ "amount": amount, "currencyCode": "USD", "freshUntil": fresh_until })
}

/// A round of one item of unlisted stock under some rules, or of none.
fn round(rules: Option<Value>, cost: Value, estimate: Value, asks: Value) -> planner::Round {
    let listing = rules.map(|rules| {
        json!({
            "listingId": "lst_own",
            "sellerAccountId": "acc_own",
            "priceAmount": "0.01",
            "priceCurrencyCode": currency(&rules),
            "quantityCap": 1,
            "listingVersion": 1,
            "categoryIds": [],
            "grading": "raw",
            "createdAt": AT,
            "costBasisAmount": cost,
            "costBasisCurrencyCode": cost.as_str().map(|_| "USD"),
            "policyId": "rpp_own",
            "rules": unlimited(rules),
        })
    });
    serde_json::from_value(json!({
        "listings": listing.into_iter().collect::<Vec<_>>(),
        "competingAsks": asks,
        "marketEstimate": estimate,
        "recentSales": [],
        "demandCurve": null,
    }))
    .unwrap()
}

fn opened(round: &planner::Round) -> Opening {
    let mut own = ruled(round, AT, &Policy::LAUNCH.planned()).unwrap();
    own.remove("lst_own").unwrap()
}

fn priced(amount: &str, basis: &'static str) -> Opening {
    Opening::Priced {
        amount: amount.to_owned(),
        currency_code: "USD".to_owned(),
        basis,
    }
}

/// The cases of `opening-prices.test.ts`.
#[test]
fn stock_opens_at_what_its_policy_sets_without_a_move_limit() {
    let later = "2026-12-19 00:00:00+00";
    let margin = |percent: u32| {
        json!({ "floor": {
            "mode": "cost-basis-plus-margin",
            "marginPercent": percent,
            "absoluteFallbackAmount": "1.00",
        } })
    };
    for (change, cost, amount, expected) in [
        (
            json!({ "offset": { "mode": "absolute", "amount": "-0.25" } }),
            Value::Null,
            "2.00",
            "1.75",
        ),
        (
            json!({ "offset": { "mode": "percent", "percent": 10 } }),
            Value::Null,
            "20.00",
            "22.00",
        ),
        (margin(25), "12.00".into(), "10.00", "15.00"),
        (margin(25), Value::Null, "900.00", "900.00"),
        (margin(150), "2.00".into(), "3.00", "5.00"),
        (
            json!({ "floor": { "mode": "absolute", "amount": "8.00" } }),
            Value::Null,
            "2.00",
            "8.00",
        ),
    ] {
        let own = round(
            Some(rules(change)),
            cost,
            estimate(amount, later),
            json!([]),
        );
        assert_eq!(opened(&own), priced(expected, "rules"));
    }
    let own = round(Some(rules(json!({}))), Value::Null, Value::Null, json!([]));
    assert_eq!(currency(&rules(json!({ "currencyCode": " usd " }))), "USD");
    assert_eq!(currency(&json!([])), Value::Null);
    let held = Opening::Unpriced {
        currency_code: Some("USD".to_owned()),
        reason: "rules-set-no-price",
    };
    assert_eq!(opened(&own), held);
}

/// A listing that no evidence prices keeps its current amount, which says where it
/// started.
#[test]
fn stock_starts_from_the_first_amount_the_market_has_in_its_currency() {
    let ask = |seller: &str, amount: &str, code: Value| {
        json!({
            "sellerAccountId": seller,
            "amount": amount,
            "currencyCode": code,
            "pricingMode": "hard",
        })
    };
    let none = Value::Null;
    let dated = |amount: &str| estimate(amount, "2026-12-19 00:00:00+00");
    let (own, cad) = (
        ask("acc_own", "3.00", "USD".into()),
        ask("a", "4.00", "CAD".into()),
    );
    let (unknown, usd) = (ask("a", "5.00", Value::Null), ask("b", "6", "usd".into()));
    for (estimate, asks, expected) in [
        (dated("2.00"), json!([usd]), "2.00"),
        // One that is worth nothing ends the search.
        (dated("0.00"), json!([usd]), "0.01"),
        (none.clone(), json!([own, cad, unknown, usd]), "6"),
        (
            none.clone(),
            json!([ask("a", "-1.00", "USD".into()), usd]),
            "0.01",
        ),
        (none, json!([own, cad, unknown]), "0.01"),
    ] {
        let stock = round(Some(rules(json!({}))), Value::Null, estimate, asks);
        let start = crate::opening::start(&stock, &stock.listings[0]);
        assert_eq!(start, expected);
    }
}

#[test]
fn stock_that_no_policy_covers_opens_at_a_fresh_estimate() {
    let unpriced = Opening::Unpriced {
        currency_code: None,
        reason: "no-market-price",
    };
    for (estimate, expected) in [
        (
            estimate("2.5", "2026-12-18 12:00:00+00"),
            priced("2.50", "market"),
        ),
        (
            estimate("2.50", "2026-12-18 11:59:59.999+00"),
            unpriced.clone(),
        ),
        (estimate("0.00", "2026-12-19 00:00:00+00"), unpriced.clone()),
        (estimate("2.50", "infinity"), unpriced.clone()),
        (Value::Null, unpriced.clone()),
    ] {
        let own = round(None, Value::Null, estimate, json!([]));
        assert_eq!(market(&own, AT), expected);
        assert_eq!(
            ruled(&own, AT, &Policy::LAUNCH.planned()),
            Ok(HashMap::new())
        );
    }
}

/// FNV-1a, enough to notice a changed source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn between<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    let start = source.find(from).unwrap_or_else(|| panic!("no {from}"));
    until(&source[start..], to)
}

fn until<'a>(source: &'a str, end: &str) -> &'a str {
    &source[..source.find(end).unwrap_or_else(|| panic!("no {end}"))]
}

/// What the TypeScript runs to load a page of rounds, by length and hash. A
/// change to any of these must be read against this port before its pin moves.
/// The planner and the Economics resolver pin their own.
#[test]
fn the_incumbent_sources_are_the_ones_ported() {
    for (name, text, length, hash) in [
        (
            "page",
            between(
                QUERIES,
                "const productKeysCte = `",
                "export async function listCandidateRepricingProducts(",
            ),
            23452,
            0xd59b_caed_8b3a_5451,
        ),
        (
            "candidate",
            between(
                QUERIES,
                "export const repricingCandidateCte = `",
                "const productKeysCte = `",
            ),
            680,
            0x08a8_f7c3_bfd1_dce5,
        ),
        (
            "candidate products",
            between(
                QUERIES,
                "export async function listCandidateRepricingProducts(",
                "export async function getRepricingProductForListing(",
            ),
            1005,
            0x78ae_3ae9_422d_f902,
        ),
        (
            "candidate assignment",
            between(
                include_str!("../../../../repricing-policies/read-model/schema.ts"),
                "export function scopeMatchSql(",
                "export function repricingPolicyAssignmentsSql(",
            ),
            1306,
            0x8282_d2ea_0084_4fdb,
        ),
        (
            "policy",
            include_str!("../../../domain/policy.ts"),
            3525,
            0xe0a4_25f1_02a0_f5f6,
        ),
        (
            "opening prices",
            include_str!("../../../api/opening-prices.ts"),
            10801,
            0x59ec_be20_0116_5b9b,
        ),
        (
            "errors",
            between(
                QUERIES,
                "/** A curve read that throws",
                "/** The instant a round captures",
            ),
            695,
            0xef97_f885_098e_f662,
        ),
        (
            "curves",
            include_str!("../../../../market-estimates/read-model/demand-curve-queries.ts"),
            8360,
            0x569e_4486_9592_a35d,
        ),
        (
            "shipping evidence",
            include_str!("../../../../market-trades/read-model/shipping-evidence.ts"),
            3706,
            0xc3c3_7881_49fd_b10c,
        ),
        (
            "net shipping",
            until(
                include_str!("../../../../market-trades/domain/net-shipping.ts"),
                "export type ShippingObservation",
            ),
            5823,
            0x85d8_e81e_d2e9_c589,
        ),
        (
            "private curve",
            include_str!("../../seller-market-curve.ts"),
            7176,
            0x291a_d517_4591_120a,
        ),
        (
            "market names",
            include_str!("../../seller-market-names.ts"),
            4713,
            0xf9b6_3330_fdba_c8e8,
        ),
        (
            "matched names",
            between(
                include_str!(
                    "../../../../../../inventory/features/channel-sku-links/read-model/store.ts"
                ),
                "export async function readMatchedChannelSkuNames(",
                "/**\n * The Product each matched SKU is",
            ),
            1226,
            0x0767_b3fa_e603_50df,
        ),
        (
            "market evidence",
            include_str!("../../../../price-signals/read-model/seller-market-evidence-queries.ts"),
            9838,
            0x469b_c207_8bf6_d699,
        ),
        (
            "answer coverage",
            include_str!("../../../../price-signals/domain/answer-coverage.ts"),
            565,
            0xf686_282e_403b_5692,
        ),
        (
            "unit price",
            between(
                include_str!("../../../../price-signals/domain/effective-sale-price.ts"),
                "export type EffectiveSaleInput",
                "/** Chase money boundary",
            ),
            514,
            0x34db_a692_6084_fa3d,
        ),
        (
            "demand curve",
            include_str!("../../../../market-estimates/domain/demand-curve/curve.ts"),
            8266,
            0x5835_f2c0_0489_9707,
        ),
        (
            "condition ladder",
            include_str!(
                "../../../../market-estimates/domain/condition-ladder/condition-ladder.ts"
            ),
            7863,
            0xa36a_1f44_8cd3_91c1,
        ),
        // It caps no sale without a participant, as none of a private curve has one.
        (
            "participant weights",
            between(
                include_str!("../../../../market-estimates/domain/blended-estimate.ts"),
                "export function capParticipantWeights<",
                "function countDistinctParticipants(",
            ),
            1028,
            0xb040_c7e9_a33d_0006,
        ),
    ] {
        assert_eq!((text.len(), fnv(text)), (length, hash), "{name}");
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_wrapped_product_overrides_a_raw_grading_from_an_older_projector() {
    let mut listing = json!({
        "productId": "item::dim_seed_form:chc_seed_form_wrapped",
        "grading": "raw"
    });
    crate::postgres::correct_grading(&mut listing);
    assert_eq!(listing["grading"], "sealed-wrapper");
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_policy_from_before_it_said_how_long_baskets_count_has_the_launch_value() {
    let policy = include_str!("../../../domain/policy.ts");
    let days = crate::postgres::launch_basket_days();
    assert!(policy.contains(&format!("  shippingBasketHistoryDays: {days},")));
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_rules_of_a_policy_are_known_whole_or_not_at_all() {
    let rules = |source: &str| {
        let directive = json!({
            "currencyCode": "USD",
            "anchorChain": [{ "source": "market-estimate" }, { "source": source }],
            "offset": { "mode": "percent", "percent": 5 },
            "floor": { "mode": "absolute", "amount": "1.00" },
            "ceiling": null,
            "tolerance": { "mode": "absolute", "amount": "0.05" },
            "rounding": { "mode": "none" },
            "maxMovePercent": null,
            "terminal": { "kind": "hold" },
        });
        json!([{ "conditions": [], "directive": directive }])
    };
    let known = crate::postgres::known_rules;
    let own = rules("last-sold");
    // A policy may be stored as a JSON text within its JSON.
    for stored in [own.clone(), own.to_string().into()] {
        assert_eq!(known(&stored), Some(own.clone()));
    }
    let unknown = rules("unknown");
    for stored in [
        unknown.to_string().into(),
        unknown,
        json!("not a rule"),
        json!([{}]),
        json!({}),
        Value::Null,
    ] {
        assert_eq!(known(&stored), None, "{stored}");
    }
}

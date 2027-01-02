//! What a dry run says of a round and of a seller's Pricing Health, without a database.
use crate::{
    health::{Contribution, Costs, Horizons, Modeled, Risk, Summary},
    trace::traced,
};
use chase_sets_pricing_economics_resolver::{Evidence, Request};
use chase_sets_pricing_repricing_round_planner::{
    DemandCurve, Document, ForecastStatus, Listing, Policy, Round,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

const DRY_RUN_TS: &str = include_str!("../../dry-run.ts");
const HEALTH_TS: &str = include_str!("../../health-summary.ts");
const ROUND_TS: &str = include_str!("../../../domain/round.ts");
const CYCLE_TS: &str =
    include_str!("../../../../repricing-policies/domain/portfolio/capital-cycle.ts");
const GRADING_TS: &str = include_str!("../../../../forecast-ledger/domain/grading.ts");
const ECONOMICS: &str = include_str!("../../../../economics/tests/recorded-economics.ndjson");

const AT: &str = "2030-01-15T10:00:00.000Z";
/// `AT` in milliseconds.
const AT_MS: i64 = 1_894_701_600_000;
const BUILT_BY: &str = "pol_1:2030-01-01T00:00:00.000Z";

fn with(mut value: Value, changes: Value) -> Value {
    let fields = value.as_object_mut().unwrap();
    fields.extend(changes.as_object().unwrap().clone());
    value
}

/// A listing at 10.00 priced by `anchor`, or left to `terminal` without its evidence.
fn listing(id: &str, anchor: Value, terminal: &str) -> Value {
    json!({
        "listingId": id,
        "sellerAccountId": "acc_1",
        "catalogItemId": "cat_1",
        "productId": "cat_1::",
        "priceAmount": "10.00",
        "priceCurrencyCode": "USD",
        "quantityCap": 2,
        "listingVersion": 4,
        "listingStatus": "active",
        "pauseReason": null,
        "categoryIds": [],
        "grading": null,
        "createdAt": null,
        "costBasisAmount": null,
        "costBasisCurrencyCode": null,
        "policyId": "repricing-candidate",
        "policyRevision": "2030-01-15 10:00:00+00",
        "rules": [{
            "conditions": [],
            "directive": {
                "currencyCode": "USD",
                "anchorChain": [anchor],
                "guardrails": [],
                "offset": { "mode": "absolute", "amount": "0.00" },
                "floor": { "mode": "absolute", "amount": "1.00" },
                "ceiling": null,
                "tolerance": { "mode": "percent", "percent": 1.5 },
                "rounding": { "mode": "none" },
                "maxMovePercent": null,
                "terminal": { "kind": terminal },
            },
        }],
        "maxChangesPerDay": 5,
        "economics": null,
    })
}

/// The product's curve, fresh, with one point at 10.00 that sells in four days.
fn curve() -> Value {
    json!({
        "version": 3,
        "currencyCode": "usd",
        "builtAt": "2030-01-14T10:00:00.000Z",
        "freshUntil": "2030-01-16T10:00:00.000Z",
        "policyRevisionId": BUILT_BY,
        "points": [{
            "percentile": 50,
            "priceAmount": "10.00",
            "buyerArrivalIntervalDays": null,
            "competingSellerCount": null,
            "storeWinShare": null,
            "medianSellDays": 4,
            "qualifyingSaleCount": 1,
            "historyCapped": false,
            "hopeless": false,
            "supplyStatus": "observed",
        }],
    })
}

fn document<T: serde::de::DeserializeOwned>(value: Value) -> Document<T> {
    Document::new(value).unwrap()
}

#[test]
fn each_listing_is_traced_with_what_would_become_of_it() {
    let estimate = || json!({ "source": "market-estimate" });
    let sold = || json!({ "source": "last-sold" });
    let round = document::<Round>(json!({
        "listings": [
            listing("lst_1", estimate(), "hold"),
            with(listing("lst_2", estimate(), "hold"), json!({ "priceAmount": "12.10" })),
            listing("lst_3", sold(), "pause"),
            listing("lst_4", sold(), "hold"),
            listing("lst_5", sold(), "notify-only"),
            with(listing("lst_6", estimate(), "hold"), json!({ "priceCurrencyCode": "EUR" })),
        ],
        "competingAsks": [],
        "marketEstimate": {
            "amount": "12.00", "currencyCode": "USD", "freshUntil": "2030-01-16T00:00:00.000Z",
        },
        "recentSales": [],
        "demandCurve": null,
    }));
    let policy = Policy {
        hard_ask_outlier_price_ratio: 10.0,
    };
    let traced = traced(&round, AT, &policy).unwrap();
    let said = traced.iter().map(|own| {
        let trace = &own.trace;
        let text = |name: &str| trace[name].as_str().unwrap_or("-").to_owned();
        assert_eq!(trace.get("action"), None);
        assert_eq!(trace.get("tolerance"), None);
        assert_eq!(trace.get("marketSource"), None);
        (
            text("outcome"),
            text("skipReason"),
            own.delta,
            own.effective.as_str(),
        )
    });
    let said: Vec<_> = said.collect();
    let expected = [
        ("changed", "-", Some(200), "12.00"),
        ("skipped", "within-tolerance", Some(-10), "12.10"),
        ("pause-requested", "terminal-pause", None, "10.00"),
        ("skipped", "terminal-hold", None, "10.00"),
        ("notify-only", "terminal-notify-only", None, "10.00"),
        (
            "skipped",
            "currency-input-incomplete-or-mismatched",
            None,
            "10.00",
        ),
    ];
    let expected = expected.map(|(outcome, reason, delta, price)| {
        (outcome.to_owned(), reason.to_owned(), delta, price)
    });
    assert_eq!(said, expected);
}

/// A listing's part in Pricing Health at a price, or why it has none.
fn part(changes: Value, price: &str, curve: Option<Value>) -> (Contribution, Option<String>) {
    let listing = with(
        listing("lst_1", json!({ "source": "last-sold" }), "hold"),
        changes,
    );
    let listing = Listing::deserialize(&listing).unwrap();
    let curve = curve.map(document::<DemandCurve>);
    let known = Horizons {
        slow: 90.0,
        hopeless: 365.0,
    };
    let horizons = HashMap::from([(BUILT_BY.to_owned(), known)]);
    let own = Contribution::new(&listing, price, curve.as_ref(), &horizons, AT_MS).unwrap();
    let reason = own.modeled_reason.clone();
    assert_eq!(own.modeled.is_none(), reason.is_some());
    (own, reason)
}

#[test]
fn a_price_without_a_wait_says_why() {
    let reason = |listing: Value, change: Option<Value>| {
        let curve = change.map(|change| with(curve(), change));
        let (own, reason) = part(listing, "10.00", curve);
        assert_eq!(own.risk, Risk::Unknown);
        reason.unwrap()
    };
    let as_is = || Some(json!({}));
    let currency = |code: Value| json!({ "priceCurrencyCode": code });
    assert_eq!(reason(currency(Value::Null), as_is()), "no-currency");
    assert_eq!(reason(currency(json!(" ")), as_is()), "no-currency");
    assert_eq!(
        reason(json!({ "quantityCap": 0 }), as_is()),
        "zero-quantity"
    );
    assert_eq!(reason(json!({}), None), "no-curve");
    assert_eq!(reason(currency(json!("EUR")), as_is()), "currency-mismatch");
    let none = json!({ "currencyCode": null });
    assert_eq!(reason(json!({}), Some(none)), "currency-mismatch");
    assert_eq!(
        reason(json!({}), Some(json!({ "freshUntil": AT }))),
        "stale-curve"
    );
    assert_eq!(
        reason(json!({}), Some(json!({ "freshUntil": null }))),
        "stale-curve"
    );
    assert_eq!(
        reason(json!({}), Some(json!({ "points": [] }))),
        "supply-unavailable"
    );
}

#[test]
fn a_wait_is_judged_by_the_policy_its_curve_was_built_by() {
    let waits = |days: Value, by: &str| {
        let mut curve = with(curve(), json!({ "policyRevisionId": by }));
        curve["points"][0]["medianSellDays"] = days;
        let (own, _) = part(
            json!({ "priceCurrencyCode": " usd " }),
            "10.00",
            Some(curve),
        );
        assert_eq!(own.currency_code.as_deref(), Some("USD"));
        own.risk
    };
    assert_eq!(waits(json!(90), BUILT_BY), Risk::None);
    assert_eq!(waits(json!(90.5), BUILT_BY), Risk::Slow);
    assert_eq!(waits(json!(365), BUILT_BY), Risk::Slow);
    assert_eq!(waits(json!(366), BUILT_BY), Risk::Hopeless);
    assert_eq!(waits(json!(366), "fallback"), Risk::Unknown);
}

#[test]
fn a_sale_is_costed_by_its_economics() {
    #[derive(Deserialize)]
    struct Page {
        at: String,
        requests: Vec<Request>,
        evidence: Evidence,
    }
    let own = || part(json!({}), "10.00", Some(curve())).0;
    let mut nameless = own();
    nameless.cost(None, "10.00").unwrap();
    assert_eq!(
        nameless.economics_reason.as_deref(),
        Some("inventory-item-missing")
    );
    let (mut costed, mut without) = (0, 0);
    for line in ECONOMICS.lines() {
        let mut line: Value = serde_json::from_str(line).unwrap();
        let page = Page::deserialize(line["page"].take()).unwrap();
        for resolution in page.evidence.resolve(&page.at, &page.requests) {
            let Ok(resolution) = resolution else {
                continue;
            };
            let mut own = own();
            own.cost(Some(&resolution), "8.00").unwrap();
            let answer = resolution.json();
            if answer["kind"] == "unavailable" {
                without += 1;
                assert_eq!(own.economics, None);
                assert_eq!(own.economics_reason.as_deref(), answer["reason"].as_str());
                continue;
            }
            costed += 1;
            assert_eq!(own.economics_reason, None);
            let costs = own.economics.unwrap();
            let facts = &answer["economics"]["facts"];
            assert_eq!(costs.resolution, "resolved");
            assert_eq!(
                Some(costs.turnaround_days),
                facts["turnaroundDays"]["effectiveValue"].as_f64()
            );
            assert_eq!(costs.cost_basis_source_kinds.len(), 2);
            let share = facts["costBasisShareOfMarketBps"]["effectiveValue"].as_f64();
            let off = &facts["costBasisDiscountPerUnitAmount"]["effectiveValue"]["amount"];
            let off: f64 = off.as_str().unwrap().parse().unwrap();
            let unit: f64 = costs.unit_cost_amount.parse().unwrap();
            assert!((unit - (8.0 * share.unwrap() / 10_000.0 - off)).abs() < 0.0051);
            let net: f64 = costs.net_proceeds_amount.parse().unwrap();
            assert!(net < 10.0, "a sale costs something");
        }
    }
    assert!(costed > 0 && without > 0);
}

/// `modeled` of the TypeScript's tests: a listing with a wait and its costs.
fn modeled(id: &str, currency: &str, quantity: i64) -> Contribution {
    Contribution {
        listing_id: id.into(),
        quantity,
        current_price_amount: "10.00".into(),
        effective_price_amount: "12.00".into(),
        currency_code: Some(currency.into()),
        modeled: Some(Modeled {
            median_days: 4.0,
            curve_version: 1,
            built_at: "2030-01-14T10:00:00.000Z".into(),
            policy_revision_id: "policy-1".into(),
            forecast_status: ForecastStatus::Interpolated,
        }),
        modeled_reason: None,
        economics: Some(Costs {
            resolution: "resolved".into(),
            unit_cost_amount: "5.00".into(),
            turnaround_days: 2.0,
            daily_return_hurdle: 0.01,
            cost_basis_source_kinds: vec!["inventory-observation".into(), "policy-owned".into()],
            daily_return_hurdle_source_kind: "pricing-observation".into(),
            net_proceeds_amount: "10.00".into(),
        }),
        economics_reason: None,
        risk: Risk::None,
    }
}

fn without_a_wait(id: &str, currency: Option<&str>, reason: &str) -> Contribution {
    Contribution {
        currency_code: currency.map(str::to_owned),
        modeled: None,
        modeled_reason: Some(reason.into()),
        economics: None,
        risk: Risk::Unknown,
        ..modeled(id, "USD", 1)
    }
}

fn summary(items: &[Contribution]) -> Value {
    let mut summary = Summary::default();
    for item in items {
        // As the end of a dry run reads them.
        let stored = serde_json::from_value(json!(item)).unwrap();
        assert_eq!(item, &stored);
        summary.add(&stored, AT_MS).unwrap();
    }
    summary.json(AT)
}

#[test]
fn a_summary_keeps_the_population_the_currencies_and_the_costs_apart() {
    let mut items: Vec<_> = (0..501)
        .map(|at| modeled(&format!("usd-{at}"), "USD", if at % 3 == 0 { 2 } else { 1 }))
        .collect();
    items.push(modeled("eur-1", "EUR", 3));
    items.push(without_a_wait("usd-stale", Some("USD"), "stale-curve"));
    items.push(without_a_wait("undenominated", None, "no-currency"));
    let summary = summary(&items);
    assert_eq!(summary["capturedAt"], AT);
    assert_eq!(
        summary["population"],
        json!({ "listingCount": 504, "unitCount": 673 })
    );
    let usd = &summary["currencies"]["USD"];
    assert_eq!(usd["coverage"]["listingTotal"], 502);
    assert_eq!(usd["coverage"]["listingCount"], 501);
    assert_eq!(
        usd["coverage"]["missingReasons"],
        json!({ "stale-curve": 1 })
    );
    assert_eq!(usd["curveAge"]["staleCount"], 1);
    assert_eq!(usd["curveAge"]["oldestAgeDays"], 1.0);
    assert_eq!(usd["expectedWait"]["medianDays"], 4.0);
    assert_eq!(usd["profitPerDay"]["economicsListingCount"], 501);
    assert_eq!(
        usd["profitPerDay"]["costBasisSourceKinds"],
        json!({ "inventory-observation": 501, "policy-owned": 501 })
    );
    assert_eq!(
        usd["capitalTurn"]["dailyReturnHurdleSourceKinds"],
        json!({ "pricing-observation": 501 })
    );
    let eur = &summary["currencies"]["EUR"];
    assert_eq!(eur["coverage"]["listingCount"], 1);
    // Three units bring 30.00 for 15.00 over six days.
    assert_eq!(eur["profitPerDay"]["value"], 2.5);
    assert_eq!(eur["capitalTurn"]["value"], 2f64.ln() / 6.0);
    assert_eq!(
        summary["uncategorized"],
        json!({ "listingCount": 1, "unitCount": 1, "reasons": { "no-currency": 1 } })
    );
}

#[test]
fn waits_are_weighed_by_units_and_cents_stay_whole() {
    let own = |id: &str, quantity, price: &str, days| {
        let mut own = modeled(id, "USD", quantity);
        own.current_price_amount = price.into();
        own.effective_price_amount = price.into();
        own.modeled.as_mut().unwrap().median_days = days;
        own
    };
    let summary = summary(&[
        own("z", 1, "0.10", 1.0),
        own("a", 9, "0.20", 10.0),
        own("A", 2, "0.20", 10.0),
        own("last", 1, "0.10", 100.0),
    ]);
    let usd = &summary["currencies"]["USD"];
    assert_eq!(
        usd["expectedWait"],
        json!({ "medianDays": 10.0, "p90Days": 10.0 })
    );
    assert_eq!(usd["listedValueAmount"], "2.40");
    assert_eq!(usd["modeledValueAmount"], "2.40");
    assert_eq!(usd["modeledValueDeltaAmount"], "0.00");
}

#[test]
fn a_figure_that_cannot_be_given_says_why() {
    let costed = |change: fn(&mut Costs)| {
        let mut own = modeled("lst_1", "USD", 1);
        change(own.economics.as_mut().unwrap());
        let summary = summary(&[own]);
        let usd = &summary["currencies"]["USD"];
        let of = |name: &str| {
            (
                usd[name]["value"].clone(),
                usd[name]["unavailableReason"].clone(),
            )
        };
        (of("profitPerDay"), of("capitalTurn"))
    };
    let none = |reason: &str| (Value::Null, json!(reason));
    let loss = costed(|own| own.net_proceeds_amount = "-1.00".into());
    assert_eq!(loss.0, (json!(-1.0), Value::Null));
    assert_eq!(loss.1, none("non-positive-net-proceeds"));
    let free = costed(|own| own.unit_cost_amount = "0.00".into());
    assert_eq!(free.1, none("non-positive-cost"));
    let still = costed(|own| own.turnaround_days = -4.0);
    assert_eq!(still.0, none("non-positive-cycle"));
    assert_eq!(still.1, none("non-positive-cycle"));

    let mut own = modeled("lst_1", "USD", 1);
    own.economics = None;
    own.economics_reason = Some("missing-terms".into());
    let usd = &summary(&[own])["currencies"]["USD"];
    assert_eq!(usd["profitPerDay"]["unavailableReason"], "no-economics");
    assert_eq!(usd["capitalTurn"]["unavailableReason"], "no-economics");
    let reasons = &usd["profitPerDay"]["economicsUnavailableReasons"];
    assert_eq!(reasons, &json!({ "missing-terms": 1 }));
    let usd = &summary(&[without_a_wait("lst_1", Some("USD"), "no-curve")])["currencies"]["USD"];
    let reason = &usd["profitPerDay"]["unavailableReason"];
    assert_eq!(reason, "no-modeled-listings");
}

#[test]
fn a_wait_at_risk_is_counted_by_its_kind() {
    let own = |id: &str, risk| Contribution {
        risk,
        ..modeled(id, "USD", 2)
    };
    let summary = summary(&[
        own("lst_1", Risk::Hopeless),
        own("lst_2", Risk::Slow),
        own("lst_3", Risk::Slow),
        own("lst_4", Risk::Unknown),
        own("lst_5", Risk::None),
        without_a_wait("lst_6", Some("USD"), "no-curve"),
    ]);
    assert_eq!(
        summary["currencies"]["USD"]["valueAtRisk"],
        json!({
            "hopeless": { "listingCount": 1, "unitCount": 2, "valueAmount": "24.00" },
            "slow": { "listingCount": 2, "unitCount": 4, "valueAmount": "48.00" },
            "unknownPolicyListingCount": 1,
        })
    );
}

#[cfg(feature = "native-postgres")]
#[test]
fn what_ends_a_dry_run_is_in_the_incumbents_words() {
    use crate::postgres::{DryRuns, EXHAUST, EXHAUSTED, GONE};
    use chase_sets_projection_runner::postgres::lane::Lane;
    let plain = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    for text in [EXHAUST, EXHAUSTED] {
        assert!(plain(DRY_RUN_TS).contains(&plain(text)), "{text}");
    }
    for words in [DryRuns::FAILED, GONE] {
        assert!(DRY_RUN_TS.contains(&format!("\"{words}\"")), "{words}");
    }
}

/// The incumbent's text this port was made from, by its hash. A change must be read
/// against the port before its pin moves.
#[test]
fn the_incumbent_sources_are_the_ones_ported() {
    let pins = [
        (
            DRY_RUN_TS,
            "  const store = createPostgresDurableJobStore<",
            "\n  const getDryRun = ",
            0x0a2e_a854_c0da_60b3,
        ),
        (
            DRY_RUN_TS,
            "function isPassingError(",
            "\n}\n",
            0x0b36_adf9_947c_7e30,
        ),
        (
            DRY_RUN_TS,
            "const processNextDryRunJob = async (",
            "\n  return {\n",
            0x27f9_ec2a_4b04_4bd1,
        ),
        (
            HEALTH_TS,
            "export type RepricingHealthContribution",
            "}>;\n",
            0xb4bd_44ed_efcf_8b6b,
        ),
        (
            HEALTH_TS,
            "export async function buildHealthContributions(",
            "\n}\n",
            0x91cb_681d_d8a3_a639,
        ),
        (
            HEALTH_TS,
            "export function summarizeHealth(",
            "\n}\n",
            0xf36c_20df_7239_4613,
        ),
        (
            HEALTH_TS,
            "function summarizeCurrency(",
            "\n}\n",
            0x7dd9_1a15_9475_62d5,
        ),
        (
            CYCLE_TS,
            "export function capitalCycle(",
            "\n}\n",
            0x5aeb_4c21_29a8_180e,
        ),
        (
            GRADING_TS,
            "export function saleProbability(",
            "\n}\n",
            0x28e2_cd41_11b5_0526,
        ),
        (
            ROUND_TS,
            "export function traceFromEvaluation(",
            "\n}\n",
            0xbc82_f1b3_57cb_ead0,
        ),
    ];
    for (source, from, to, pin) in pins {
        let source = source.replace('\r', "");
        let text = &source[source.find(from).expect(from)..];
        let text = &text[..text.find(to).expect(from)];
        let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        assert_eq!(hash, pin, "{from}");
    }
}

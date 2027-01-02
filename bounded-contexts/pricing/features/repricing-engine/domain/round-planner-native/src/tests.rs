use std::{collections::BTreeMap, iter::zip};

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::*;
use crate::{
    curve::Curve,
    goals::LONGEST_HORIZON_DAYS,
    matching::in_window,
    money::{Rounding::Ceil, cents, divide, exact_percent_of, margin, percent_of, signed_cents},
    portfolio::{Constraint, Member, Portfolio},
    preview::{HorizonModel, HorizonSample},
};

const ROUND: &str = include_str!("../../round.ts");
const DOMAIN: &str = include_str!("../../../../repricing-policies/domain/domain.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const RECORDED: &str = include_str!("../../../tests/recorded-rounds.ndjson");
/// The curves both of the pinned app's oracles were recorded on.
const CURVES: &str =
    include_str!("../../../../repricing-policies/tests/fixtures/goal-parity-curve.json");

fn read(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

/// A recorded round, as the parity spec writes one, and the TypeScript's answer.
#[derive(Deserialize)]
struct Recorded {
    plan: Request,
    answer: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    round: Round,
    captured_at: String,
    policy: Policy,
}

/// The parity spec checks the same rounds against the TypeScript, and that
/// together they reach every outcome it names.
#[test]
fn recorded_rounds_are_planned_as_the_typescript_plans_them() {
    for (index, line) in RECORDED.lines().enumerate() {
        let Recorded { plan, answer } = serde_json::from_str(line).unwrap();
        let Request {
            round,
            captured_at,
            policy,
        } = &plan;
        let answered = match plan_round(round, captured_at, policy) {
            Ok(Planned { evaluations, plans }) => {
                let (needs_economics, reads_curve): (Vec<_>, Vec<_>) = round
                    .listings
                    .iter()
                    .map(|listing| {
                        (
                            requires_goal_economics(round, listing, captured_at, policy).unwrap(),
                            reads_demand_curve(&listing.rules),
                        )
                    })
                    .unzip();
                json!({
                    "evaluations": evaluations,
                    "plans": plans,
                    "needsEconomics": needs_economics,
                    "readsCurve": reads_curve,
                })
            }
            Err(Refusal::Thrown(message)) => json!({ "thrown": message }),
            Err(unread) => panic!("line {}: {unread}", index + 1),
        };
        assert_eq!(
            js::identity(&answered),
            js::identity(&answer),
            "line {}",
            index + 1
        );
    }
}

fn terms(fees: &Value, hurdle: &Value) -> Terms {
    let mut terms = json!({ "currency": "usd", "dailyReturnHurdle": { "effectiveValue": hurdle } });
    for (name, fee) in fees.as_object().unwrap() {
        terms[name] = match fee {
            Value::String(amount) => json!({ "amount": amount }),
            _ => fee.clone(),
        };
    }
    Terms::deserialize(&terms).unwrap()
}

#[test]
fn listing_goals_decide_as_the_pinned_app_did() {
    let curves = read(CURVES);
    let oracle = read(include_str!(
        "../../../../repricing-policies/tests/fixtures/app-recorded-goal-oracle.json"
    ));
    for case in oracle["cases"].as_array().unwrap() {
        let named = |key: &str| case[key].as_str().unwrap();
        let served = DemandCurve::deserialize(&curves["curves"][named("curve")]).unwrap();
        let economics = case["economics"].as_object().map(|own| {
            let fees = &oracle["feeTermSets"][own["feeTerms"].as_str().unwrap()];
            terms(fees, &own["dailyReturnHurdle"])
        });
        let decision = Goal::find(named("goalId"), 1.0)
            .unwrap()
            .solve(
                &Curve::new(&served).unwrap(),
                economics.as_ref(),
                case["parameters"].as_object().unwrap(),
                0,
            )
            .unwrap();
        let recorded = &case["decision"];
        assert_eq!(decision.is_err(), recorded.is_null(), "{case}");
        let Ok(decision) = decision else {
            continue;
        };
        assert_eq!(
            (
                decision.selected_price_amount.parse().ok(),
                decision.unconstrained_price_amount.parse().ok(),
                Some(decision.equivalent_percentile),
                decision.forecast.median_sell_days,
                json!(decision.forecast.status),
                json!(decision.unprofitable),
            ),
            (
                recorded["selectedPrice"].as_f64(),
                recorded["unconstrainedPrice"].as_f64(),
                recorded["equivalentPercentile"].as_f64(),
                recorded["estimatedMedianSellDays"].as_f64(),
                recorded["forecastStatus"].clone(),
                recorded["unprofitable"].clone(),
            ),
            "{case}"
        );
    }
}

/// The cases of `goal-registry.test.ts`.
#[test]
fn a_price_beside_an_unread_one_that_may_earn_more_is_no_price() {
    let free = json!({
        "platformFeeRelativeBps": 0,
        "platformFeeFixedPerUnitAmount": "0.00",
        "platformFeeCapPerUnitAmount": null,
        "sellerHandlingRelativeBps": 0,
        "sellerHandlingFixedPerUnitAmount": "0.00",
        "sellerHandlingCapPerUnitAmount": null,
    });
    let economics = terms(&free, &json!(0.005));
    let point = |percentile: i32, price: &str, exact: Option<f64>, days: f64, unread: bool| {
        let mut point = json!({
            "percentile": percentile,
            "priceAmount": price,
            "buyerArrivalIntervalDays": days * 0.5 / std::f64::consts::LN_2,
            "competingSellerCount": 1,
            "storeWinShare": 0.5,
            "medianSellDays": if unread { None } else { Some(days) },
            "qualifyingSaleCount": 10,
            "historyCapped": false,
            "hopeless": false,
            "supplyStatus": "observed",
        });
        if let Some(exact) = exact {
            point["exactPrice"] = exact.into();
        }
        if unread {
            point["competingSellerCount"] = Value::Null;
            point["storeWinShare"] = Value::Null;
            point["storeWinShareAtMost"] = json!(0.5);
            point["supplyStatus"] = "truncated".into();
        }
        point
    };
    let solved = |points: &[Value]| {
        let served = json!({ "currencyCode": "USD", "version": 1, "points": points });
        let served = DemandCurve::deserialize(&served).unwrap();
        let goal = Goal::find("profit-per-day", 1.0).unwrap();
        let curve = Curve::new(&served).unwrap();
        let solved = goal
            .solve(&curve, Some(&economics), &Map::new(), 0)
            .unwrap();
        solved.map_or_else(
            |reason| reason.reason().to_owned(),
            |decision| decision.selected_price_amount,
        )
    };
    let beside = |days: f64| {
        solved(&[
            point(40, "10.00", None, 2.0, false),
            point(60, "11.00", None, 24.0, false),
            point(80, "30.00", None, days, true),
        ])
    };
    // $10 after 2 days is worth $9.90 and $30 after 224 days $9.79, but $20.50 after
    // 124 days would be worth $11.03.
    assert_eq!(beside(224.0), "curve-feature-missing:storeWinShare");
    assert_eq!(beside(2_240.0), "10.02");
    // Of the cents between $0.11 and $0.16 only $0.13 is worth more than the best
    // read price.
    let cents = [
        point(40, "0.10", Some(0.099), 2.0, false),
        point(60, "0.11", Some(0.106), 25.0, false),
        point(80, "0.16", Some(0.156), 99.0, true),
    ];
    assert_eq!(solved(&cents), "curve-feature-missing:storeWinShare");
}

/// The TypeScript's own answers on x86-64 Linux, for weeks on either side of
/// every edge: one begins after the price, one straddles the start of each window,
/// and one ends on the day each window starts.
#[test]
fn a_goals_price_has_the_forecasts_the_typescript_gave_it() {
    const DAY: i64 = 86_400_000;
    let priced_at = 1_787_227_200_000;
    let midnight = priced_at - DAY / 2;
    let sales = [(-1, 50), (0, 1), (91, 2), (98, 4), (364, 8), (371, 16)].map(|(days, count)| {
        ConditionSales {
            week_start: midnight - days * DAY,
            transactions: count,
        }
    });
    let goal = |days, status| GoalTrace {
        goal_id: "fixed-percentile",
        goal_version: 1,
        curve_version: 1,
        equivalent_percentile: 50.0,
        forecast_median_sell_days: days,
        forecast_status: status,
        unprofitable: false,
    };
    let interpolated = goal(Some(12.5), ForecastStatus::Interpolated);
    let of_curve = json!({ "medianSellDays": 12.5, "model": "m1" });
    let of_sales = json!({
        "buyer-choice": { "medianSellDays": 38.15941404752415, "model": "2026-08-11-cohort" },
        "condition-rate": { "medianSellDays": 37.37860351464001, "model": "annual-buckets-v1" },
    });
    let mut all = of_sales.clone();
    all["curve"] = of_curve.clone();

    let curves = read(CURVES);
    let observed = DemandCurve::deserialize(&curves["curves"]["observed"]).unwrap();
    let truncated = DemandCurve::deserialize(&curves["curves"]["truncated-supply"]).unwrap();
    for (curve, goal, expected) in [
        (&observed, &interpolated, &all),
        (&truncated, &interpolated, &json!({ "curve": of_curve })),
        (
            &observed,
            &goal(Some(12.5), ForecastStatus::Unavailable),
            &of_sales,
        ),
        (
            &observed,
            &goal(Some(0.0), ForecastStatus::LowerBound),
            &of_sales,
        ),
    ] {
        let curve = ForecastCurve {
            model: "m1",
            points: &curve.points,
            sales: &sales,
        };
        let answered = forecasts(goal, "4.60", priced_at, Some(&curve)).unwrap();
        assert_eq!(&json!(answered), expected);
    }
    assert!(
        forecasts(&interpolated, "4.60", priced_at, None)
            .unwrap()
            .is_empty()
    );
}

fn scaled(amount: &str, scale: &Value) -> String {
    js::to_fixed_2(amount.parse::<f64>().unwrap() * scale.as_f64().unwrap())
}

/// `rescaledParityCurve`: a listing's curve, with its own prices and sell times.
fn rescaled(curves: &Value, listing: &Value) -> DemandCurve {
    let mut curve =
        DemandCurve::deserialize(&curves["curves"][listing["curve"].as_str().unwrap()]).unwrap();
    let time_scale = listing["timeScale"].as_f64().unwrap();
    for point in &mut curve.points {
        point.price_amount = scaled(&point.price_amount, &listing["priceScale"]);
        for days in [
            &mut point.buyer_arrival_interval_days,
            &mut point.median_sell_days,
        ] {
            *days = days.map(|days| days * time_scale);
        }
        if let Some(count) = listing["qualifyingSaleCount"].as_f64() {
            point.qualifying_sale_count = count;
        }
        if let Some(capped) = listing["historyCapped"].as_bool() {
            point.history_capped = capped;
        }
    }
    curve
}

const PORTFOLIO_ORACLE: &str = include_str!(
    "../../../../repricing-policies/tests/fixtures/app-recorded-portfolio-oracle.json"
);

/// `scenarioListings`: the portfolio of a scenario the pinned app recorded.
fn with_scenario<T>(name: &str, run: impl FnOnce(Vec<Member>) -> T) -> T {
    let curves = read(CURVES);
    let fixture = read(include_str!(
        "../../../../repricing-policies/tests/fixtures/portfolio-parity-fixture.json"
    ));
    let scenario = &fixture["scenarios"][name];
    let listings: Vec<_> = fixture["listings"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|listing| {
            let ids = scenario["listingIds"].as_array();
            ids.is_none_or(|ids| ids.contains(&listing["listingId"]))
        })
        .collect();
    let served: Vec<_> = listings
        .iter()
        .map(|listing| rescaled(&curves, listing))
        .collect();
    let curves: Vec<_> = served
        .iter()
        .map(|served| Curve::new(served).unwrap())
        .collect();
    let members = zip(&listings, &curves)
        .map(|(listing, curve)| Member {
            listing_id: listing["listingId"].as_str().unwrap(),
            current: listing["currentPriceAmount"].as_str().map_or(0, |price| {
                cents(&scaled(price, &scenario["currentPriceScale"])).unwrap()
            }),
            curve: Some(curve),
            constraint: listing["floorAmount"].as_str().map(|floor| {
                let least = cents(floor).unwrap();
                Constraint {
                    identity: format!("floor:{floor}"),
                    apply: Box::new(move |price| Ok(price.max(least))),
                }
            }),
        })
        .collect();
    run(members)
}

#[test]
fn a_listing_whose_dearer_competitors_were_not_all_read_is_held() {
    let plan = with_scenario("matched", |mut members| {
        let held = members
            .iter_mut()
            .find(|own| own.listing_id == "lst_portfolio_06")
            .unwrap();
        let mut served = held.curve.unwrap().served.clone();
        let mut unread = served.points.last().unwrap().clone();
        unread.competing_seller_count = None;
        unread.store_win_share = None;
        unread.median_sell_days = None;
        unread.store_win_share_at_most = Some(0.1);
        unread.price_amount = "99.00".to_owned();
        unread.supply_status = SupplyStatus::Truncated;
        served.points.push(unread);
        let curve = Curve::new(&served).unwrap();
        let held = Member {
            listing_id: "lst_portfolio_06",
            current: held.current,
            curve: Some(&curve),
            constraint: None,
        };
        let goal = Goal::find("hold-value", 1.0).unwrap();
        goal.plan_portfolio("USD", vec![held], &Map::new())
    });
    let held = &plan.unwrap().outcome.listings[0];
    assert_eq!(held.plan_price_amount.is_some(), true);
    assert_eq!(
        held.decision.as_ref().unwrap_err().reason(),
        "curve-feature-missing:storeWinShare"
    );
}

#[test]
fn hold_value_plans_as_the_pinned_app_did() {
    for (name, recorded) in read(PORTFOLIO_ORACLE)["scenarios"].as_object().unwrap() {
        let (count, plan) = with_scenario(name, |members| {
            let hold_value = Goal::find("hold-value", 1.0).unwrap();
            let count = members.len();
            let plan = hold_value.plan_portfolio("USD", members, &Map::new());
            (count, plan)
        });
        let plan = plan.unwrap().outcome;

        let expected = &recorded["plan"];
        let amount = |key: &str| js::to_fixed_2(expected[key].as_f64().unwrap());
        assert_eq!(
            Some(plan.resolved_horizon_days),
            expected["resolvedHorizonDays"].as_f64(),
            "{name}"
        );
        assert_eq!(
            json!({
                "status": plan.status,
                "target": plan.target_value_amount,
                "resolved": plan.resolved_value_amount,
                "difference": plan.value_difference_amount,
                "tolerance": plan.value_tolerance_amount,
                "range": plan.reachable_value_range,
                "counts": plan.counts,
            }),
            json!({
                "status": expected["matchStatus"],
                "target": amount("baselineValue"),
                "resolved": amount("selectedOneCopyValue"),
                "difference": amount("valueDifference"),
                "tolerance": amount("valueTolerance"),
                "range": {
                    "minimumAmount": amount("minimumReachableValue"),
                    "maximumAmount": amount("maximumReachableValue"),
                },
                "counts": {
                    "listings": count,
                    "modeled": expected["modeledSkuCount"],
                    "unavailableBaseline": expected["unavailableBaselineSkuCount"],
                    "raised": expected["raisedCount"],
                    "lowered": expected["loweredCount"],
                    "held": expected["heldCount"],
                    "sparse": expected["sparseDecisionCount"],
                    "capped": expected["cappedHistoryCount"],
                },
            }),
            "{name}"
        );
        let planned: BTreeMap<_, _> = plan
            .listings
            .into_iter()
            .filter_map(|listing| Some((listing.listing_id, listing.plan_price_amount?)))
            .collect();
        let prices = recorded["decisions"].as_object().unwrap().iter();
        let prices: BTreeMap<_, _> = prices
            .map(|(id, price)| (id.clone(), js::to_fixed_2(price.as_f64().unwrap())))
            .collect();
        assert_eq!(planned, prices, "{name}");
    }
}

#[test]
fn a_portfolio_has_the_horizon_model_of_the_pinned_app() {
    let model = |name: &str| {
        with_scenario(name, |members| {
            let hold_value = Goal::find("hold-value", 1.0).unwrap();
            preview::model(&Portfolio::new(hold_value, members).unwrap()).unwrap()
        })
    };
    let recorded = &read(PORTFOLIO_ORACLE)["horizonModel"];
    let samples: Vec<_> = recorded["samples"]
        .as_array()
        .unwrap()
        .iter()
        .map(|sample| HorizonSample {
            horizon_days: sample["horizonDays"].as_f64().unwrap(),
            value_amount: js::to_fixed_2(sample["value"].as_f64().unwrap()),
        })
        .collect();
    let matched = model("matched");
    assert_eq!(matched.samples, samples);
    assert_eq!(matched.knee_days, recorded["kneeDays"].as_f64());
    // No listing of it has an observed sell time.
    assert_eq!(model("infeasible"), HorizonModel::default());
}

#[test]
fn numbers_and_ids_compare_as_javascript_compares_them() {
    for (x, rounded) in [
        (2.5, 3.0),
        (-2.5, -2.0),
        (0.49999999999999994, 0.0),
        (4_503_599_627_370_497.0, 4_503_599_627_370_497.0),
    ] {
        assert_eq!(number::round(x), rounded, "{x}");
    }
    for choose in [number::max, number::min] {
        assert!(choose(f64::NAN, 1.0).is_nan() && choose(1.0, f64::NAN).is_nan());
    }
    assert!(number::max(-0.0, 0.0).is_sign_positive());
    assert!(number::min(0.0, -0.0).is_sign_negative());
    // A letter beyond the surrogates sorts after a card of the supplementary
    // plane, which bytes and code points order the other way.
    let (letter, card) = ("lst_\u{ff21}", "lst_\u{1f0a1}");
    assert!(letter < card && number::text_order(letter, card).is_gt());
}

#[test]
fn money_rounds_in_whole_cents() {
    assert_eq!(cents(" 0012.5 "), Ok(1_250));
    assert_eq!(signed_cents("-0.05"), Ok(-5));
    for amount in ["", ".5", "5.", "1.234", "1e3", "-1", "+1", "10000000000"] {
        assert!(cents(amount).is_err(), "{amount}");
    }
    // 12.345 percent is 1,235 basis points before it is a share.
    assert_eq!(percent_of(100_000, 12.345), Ok(12_350));
    // An evidence floor keeps every digit and rounds up.
    assert_eq!(exact_percent_of(1_000, 33.31), Ok(334));
    assert_eq!(divide(1, 3, Ceil), Ok(1));
    // A margin may be more than its cost.
    assert_eq!(margin("12.34", 10_005.0), Ok(1_235));
    assert_eq!(margin("12.34", 100_000.0), Ok(12_340));
}

#[test]
fn a_window_past_midnight_names_both_of_its_days() {
    let (thursday, friday) = (4.0, 5.0);
    let open =
        |at: &str, days: &[f64]| in_window(number::date(at).unwrap(), days, "22:00", "02:00");
    assert!(open("2026-12-24T23:30:00.000Z", &[thursday]));
    assert!(!open("2026-12-25T01:59:59.999Z", &[thursday]));
    assert!(open("2026-12-25T01:59:59.999Z", &[thursday, friday]));
    assert!(!open("2026-12-25 02:00:00+00", &[thursday, friday]));
}

/// The TypeScript answers from some of these forms. The port refuses them all
/// rather than guess.
#[test]
fn a_form_the_port_does_not_know_is_refused() {
    let unread = |refusal| matches!(refusal, Err(Refusal::Unread(_)));
    assert!(unread(number::date("24 Dec 2026")));
    assert!(unread(number::decimal("1e3")));
    assert!(Anchor::deserialize(&json!({ "source": "crystal-ball" })).is_err());
    assert!(Condition::deserialize(&json!({ "type": "moon-phase" })).is_err());

    let mut point = read(CURVES)["curves"]["observed"]["points"][0].take();
    assert!(CurvePoint::deserialize(&point).is_ok());
    point["weight"] = json!(1);
    assert!(CurvePoint::deserialize(&point).is_err());

    let directive = json!({
        "currencyCode": "USD",
        "anchorChain": [{ "source": "last-sold" }],
        "offset": { "mode": "percent", "percent": 0 },
        "floor": { "mode": "absolute", "amount": "1.00" },
        "ceiling": null,
        "tolerance": { "mode": "percent", "percent": 0 },
        "rounding": { "mode": "none" },
        "maxMovePercent": null,
        "terminal": { "kind": "hold" },
    });
    assert!(Directive::deserialize(&directive).is_ok());
    for absent in ["ceiling", "maxMovePercent"] {
        let mut directive = directive.clone();
        directive.as_object_mut().unwrap().remove(absent);
        assert!(Directive::deserialize(&directive).is_err(), "{absent}");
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
    let end = source[start..]
        .find(to)
        .unwrap_or_else(|| panic!("no {to}"));
    &source[start..start + end]
}

fn from<'a>(source: &'a str, start: &str) -> &'a str {
    &source[source.find(start).unwrap_or_else(|| panic!("no {start}"))..]
}

/// What the TypeScript planner runs, by length and hash. A change to any of
/// these must be read against this port before its pin moves.
#[test]
fn the_incumbent_sources_are_the_ones_ported() {
    for (name, text, length, hash) in [
        (
            "round",
            between(
                ROUND,
                "export function planRepricingRound(",
                "/** Live-only evidence, separate",
            ),
            2597,
            0x60d1_5325_4283_4034,
        ),
        (
            "round inputs",
            between(
                ROUND,
                "/** A curve-objective anchor or any enabled guardrail",
                "/**\n * Records the listing beside its evaluation",
            ),
            2743,
            0xea96_3c58_9ae1_06af,
        ),
        (
            "evaluation",
            from(
                include_str!("../../evaluate.ts"),
                "export type RepricingInputState",
            ),
            38332,
            0x04cc_6bcd_0d09_98aa,
        ),
        (
            "last sold",
            from(
                include_str!("../../last-sold.ts"),
                "export type RepricingRecentSale",
            ),
            2431,
            0xa48d_02d6_2717_a139,
        ),
        (
            "outliers",
            from(
                include_str!("../../competing-ask-outliers.ts"),
                "export function filterCompetingAskOutliers",
            ),
            992,
            0x72e6_8b38_20b9_9d99,
        ),
        (
            "round shapes",
            between(
                include_str!("../../../read-model/queries.ts"),
                "export type RepricingRoundListing = ",
                "type ListingRow = ",
            ),
            1969,
            0x9f36_ad8a_5733_9bb6,
        ),
        (
            "registries",
            between(DOMAIN, "const pricingGoals = ", "function assert("),
            626,
            0x9059_1171_b968_cd8d,
        ),
        (
            "rules",
            between(
                DOMAIN,
                "export type RepricingAnchor =",
                "function normalizeAnchorChain(",
            ),
            2837,
            0x1545_3f4f_f3b7_abb0,
        ),
        (
            "floor",
            between(
                include_str!("../../../../repricing-policies/domain/floor-resolution.ts"),
                "export function resolveRepricingFloorAmount(",
                "/**\n * The floor amount used to validate",
            ),
            521,
            0x9799_02d0_c951_2cd7,
        ),
        (
            "goals",
            between(
                include_str!("../../../../repricing-policies/domain/goals/registry.ts"),
                "export type GoalCurveFeature",
                "const GOAL_ID_PATTERN",
            ),
            9757,
            0xea0f_fb02_7ade_9e38,
        ),
        (
            "curve math",
            include_str!("../../../../repricing-policies/domain/goals/curve-math.ts"),
            13512,
            0x2680_0837_2443_65e5,
        ),
        (
            "fixed-percentile",
            include_str!("../../../../repricing-policies/domain/goals/fixed-percentile.ts"),
            976,
            0x34cf_87ce_acc2_5a6e,
        ),
        (
            "target-horizon",
            include_str!("../../../../repricing-policies/domain/goals/target-horizon.ts"),
            1214,
            0xa9fd_0ad0_2b83_7d54,
        ),
        (
            "profit-per-day",
            include_str!("../../../../repricing-policies/domain/goals/profit-per-day.ts"),
            3391,
            0xd676_27cb_cbdc_3df2,
        ),
        (
            "portfolio goal",
            include_str!("../../../../repricing-policies/domain/goals/portfolio-goal.ts"),
            3496,
            0x946b_3716_803a_cdfe,
        ),
        (
            "hold-value",
            include_str!("../../../../repricing-policies/domain/goals/hold-value.ts"),
            2193,
            0xd355_7142_d017_030e,
        ),
        (
            "cash-target",
            include_str!("../../../../repricing-policies/domain/goals/cash-target.ts"),
            3578,
            0xddd8_b55e_e574_691b,
        ),
        (
            "guardrails",
            include_str!("../../../../repricing-policies/domain/guardrails/registry.ts"),
            3171,
            0xd817_ea42_42d6_310b,
        ),
        (
            "market-evidence-floor",
            include_str!(
                "../../../../repricing-policies/domain/guardrails/market-evidence-floor.ts"
            ),
            2479,
            0xb95f_9747_0452_aced,
        ),
        (
            "hopeless-forecast-hold",
            include_str!(
                "../../../../repricing-policies/domain/guardrails/hopeless-forecast-hold.ts"
            ),
            985,
            0xd0a9_050e_9ba5_aa4a,
        ),
        (
            "shipping-threshold-snap",
            include_str!(
                "../../../../repricing-policies/domain/guardrails/shipping-threshold-snap.ts"
            ),
            8484,
            0x73a2_3e88_5093_5232,
        ),
        (
            "solver policy",
            include_str!("../../../../repricing-policies/domain/portfolio/policy.ts"),
            1613,
            0x8e27_6e8e_fba8_8f1f,
        ),
        (
            "portfolio",
            include_str!("../../../../repricing-policies/domain/portfolio/portfolio.ts"),
            13325,
            0xb085_44cf_71b3_eb6c,
        ),
        (
            "searches",
            include_str!("../../../../repricing-policies/domain/portfolio/search.ts"),
            5336,
            0x2ca1_fbf5_b501_ff96,
        ),
        (
            "preview",
            include_str!("../../../../repricing-policies/domain/portfolio/preview.ts"),
            6930,
            0x05f0_cc18_214b_5a39,
        ),
        (
            "horizon value curve",
            include_str!("../../../../repricing-policies/domain/portfolio/horizon-value-curve.ts"),
            4810,
            0x6daf_54ed_da42_dcda,
        ),
        (
            "shipping bands",
            between(
                include_str!("../../../../market-trades/domain/net-shipping.ts"),
                "function meanCents(",
                "/** The largest order subtotal scanned",
            ),
            662,
            0x0f30_a35d_af36_c105,
        ),
        (
            "curve point",
            between(
                include_str!("../../../../market-estimates/domain/demand-curve/curve.ts"),
                "export type SupplyStatus",
                "export type CurveSupply",
            ),
            716,
            0x5d20_e4a9_ae67_79bc,
        ),
        (
            "served curve",
            between(
                include_str!("../../../../market-estimates/read-model/demand-curve-queries.ts"),
                "export type DemandCurveIdentity",
                "type VersionRow",
            ),
            844,
            0xaba4_ec08_559d_e1b1,
        ),
        (
            "sale probability",
            between(
                include_str!("../../../../forecast-ledger/domain/grading.ts"),
                "export function saleProbability(",
                "/**\n * The parity app's `gradeForecast`",
            ),
            140,
            0x404c_ff72_9b5b_772b,
        ),
        (
            "buyer choice forecast",
            from(
                include_str!("../../../../forecast-ledger/domain/buyer-choice.ts"),
                "export const BUYER_CHOICE_CALIBRATION",
            ),
            1890,
            0x61be_bab4_743b_99aa,
        ),
        (
            "condition rate forecast",
            include_str!("../../../../forecast-ledger/domain/condition-rate.ts"),
            2222,
            0xeb5b_e29c_5cb1_e233,
        ),
        (
            "forecast kinds",
            from(
                include_str!("../../../../forecast-ledger/domain/forecast-kinds.ts"),
                "export function withForecasts<",
            ),
            2696,
            0x65f5_d119_9a26_cfa2,
        ),
        (
            "economics",
            between(
                include_str!("../../../../economics/domain/resolution.ts"),
                "export type EconomicsForPricingGoal =",
                "/** Pure goal-facing adapter",
            ),
            445,
            0xfd57_3b74_ea9b_6ea1,
        ),
        (
            "overhead",
            between(
                include_str!("../../../../economics/domain/overhead.ts"),
                "export type SellerOverheadTerms",
                "export type SellerOverheadQuote",
            ),
            297,
            0x777c_780c_c8f5_24ea,
        ),
        (
            "amounts",
            between(
                MONEY,
                "export const MONEY_AMOUNT_MAX_CENTS",
                "export function normalizeMoneyAmount(",
            ),
            2744,
            0x9551_2869_e34d_b905,
        ),
        (
            "sums",
            between(
                MONEY,
                "export function addMoneyAmounts(",
                "export function addSignedMoneyAmounts(",
            ),
            150,
            0x758f_574c_e1d2_7e1d,
        ),
        (
            "ratios",
            between(
                MONEY,
                "export function applyMoneyRatio(",
                "export function allocateMoneyByLargestRemainder(",
            ),
            660,
            0x6734_fb0e_9a95_21ab,
        ),
        (
            "rounding",
            between(
                MONEY,
                "export function roundRational(",
                "function assertBasisPoints(",
            ),
            832,
            0xcc7f_1f97_ba39_2904,
        ),
        (
            "cents",
            from(MONEY, "function formatCents("),
            221,
            0x0da2_6b76_084f_ff95,
        ),
    ] {
        assert_eq!((text.len(), fnv(text)), (length, hash), "{name}");
    }
    let policy = include_str!("../../../../market-estimates/domain/demand-curve-policy.ts");
    let longest = format!("  hopelessHorizonDays: {LONGEST_HORIZON_DAYS},\n");
    assert_eq!(policy.matches(&longest).count(), 1);
}

use super::closer::{NOW, fnv};
use super::*;
use crate::postgres::DemandCurves;
use crate::postgres::curve::*;
use crate::postgres::demand_curve_closer::*;
use crate::postgres::estimate::{self, HOUR_MS};
use chase_sets_projection_runner::js;
use chase_sets_projection_runner::postgres::job::Job;
use std::collections::HashMap;

const CLOSER: &str = include_str!("../../../../api/demand-curve-closer.ts");
const WRITES: &str = include_str!("../../../demand-curve-writes.ts");
const POLICY_SOURCE: &str = include_str!("../../../../domain/demand-curve-policy.ts");

/// What the closer runs, as it stood when it was ported: the pass, its
/// candidates and writes, the policy, the arithmetic and the evidence it reads.
#[test]
fn the_pass_and_the_arithmetic_are_the_ones_ported() {
    let lf = |text: &str| text.replace("\r\n", "\n");
    let queries = lf(include_str!(
        "../../../../../price-signals/read-model/provider-observation-queries.ts"
    ));
    let query = |name: &str| {
        let from = queries.find(&format!("function {name}(")).unwrap();
        let length = queries[from..].find("\n}\n").unwrap() + 3;
        queries[from..from + length].to_owned()
    };
    let pinned = [
        lf(CLOSER),
        lf(include_str!("../../../demand-curve-candidates.ts")),
        lf(WRITES),
        lf(POLICY_SOURCE),
        lf(include_str!("../../../../domain/demand-curve/curve.ts")),
        lf(include_str!(
            "../../../../domain/demand-curve/curve-builder-registry.ts"
        )),
        lf(include_str!(
            "../../../../domain/condition-ladder/condition-ladder.ts"
        )),
        lf(include_str!(
            "../../../../../price-signals/domain/effective-sale-price.ts"
        )),
        query("listProviderSaleEvidence"),
        query("listProviderWeeklySaleBuckets"),
        query("listProviderListingSnapshots"),
        query("askEvidence"),
        query("latestProviderMarketCapture"),
        lf(include_str!(
            "../../../../../price-signals/domain/answer-coverage.ts"
        )),
    ];
    assert_eq!(
        pinned.map(|text| (text.len(), fnv(&text))),
        [
            (15786, 0x87fd_b699_ba86_aaa0),
            (4905, 0x3f58_8b80_5151_bc26),
            (11347, 0x18e3_d1ac_c8b2_f639),
            (4560, 0x78dd_f92d_0c09_e030),
            (10898, 0xc89e_56f3_1770_2d87),
            (1986, 0xf6ea_1c94_5c7c_b23c),
            (7863, 0xa36a_1f44_8cd3_91c1),
            (1755, 0x190a_b304_86e9_4d71),
            (2385, 0xdc6b_802a_28fa_4ddf),
            (1547, 0xa228_13c2_3ee0_539e),
            (2233, 0x19bc_3ee3_f30c_1e63),
            (1168, 0x2451_54e1_3566_8a6c),
            (2099, 0x5316_3e25_9b8d_cbd4),
            (565, 0xf686_282e_403b_5692),
        ],
        "the demand curve closer changed: revisit the port"
    );
}

#[test]
fn the_cursor_stays_before_a_product_with_tuples_left() {
    let place = |product: &str| (1, "cat".to_owned(), product.to_owned());
    let page = ["a", "b", "b", "b", "c"].map(place);
    assert_eq!(settled(&page), ["a", "a", "a", "b", "c"].map(place));
    // The first product is passed even with tuples left, so every pass moves on.
    assert_eq!(
        settled(&["a", "a", "b"].map(place)),
        ["a", "a", "b"].map(place)
    );
    assert!(settled(&[]).is_empty());
}

#[test]
fn the_job_its_policies_and_its_fact_carry_the_incumbents_names() {
    let jobs = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
    let name = DemandCurves::SCHEDULE.name;
    assert!(jobs.contains(&format!("\"{name}\"")));
    assert!(jobs.contains(&format!("runDemandCurveCloser({{ limit: {LIMIT} }})")));
    assert!(DemandCurves::SCHEDULE.valid());
    let hygiene = include_str!("../../../../../market-trades/domain/stat-hygiene-policy.ts");
    let observation =
        include_str!("../../../../../price-signals/domain/provider-observation-policy.ts");
    for (source, key) in [
        (POLICY_SOURCE, CURVE_POLICY),
        (hygiene, HYGIENE_POLICY),
        (observation, OBSERVATION_POLICY),
    ] {
        assert!(source.contains(&format!("policyKey: \"{key}\"")), "{key}");
    }
    assert!(CLOSER.contains(&format!("const PROVIDER = \"{PROVIDER}\";")));
    assert!(WRITES.contains(&format!("liquidityEstimatedEventType = \"{BUILT}\"")));
    assert!(WRITES.contains(&format!("demandCurveModelVersion = \"{MODEL}\"")));
    for actor in [
        "tenantId: \"tnt_identity\"",
        "performedByUserId: \"usr_pricing_system\"",
        "forAccountId: \"acc_pricing_system\"",
    ] {
        assert!(WRITES.contains(actor), "{actor}");
    }
    // Two streams' names as the incumbent digests them.
    assert_eq!(
        stream_of("cat_1", "prd_\"1"),
        format!("{STREAM}40dac234cca3bfc0a70a5d1cfc966dd83d9203bb49ba0f6ffd86709e7488b8d2")
    );
}

/// \`JSON.stringify(DEMAND_CURVE_LAUNCH_POLICY_VALUE)\`.
const LAUNCH: &str = r#"{"conditionOrder":["Near Mint","Lightly Played","Moderately Played","Heavily Played","Damaged"],"decayHalfLifeDays":7,"historyDays":90,"salesLimit":100,"hopelessHorizonDays":365,"freshForHours":48,"minimumObservationsPerCondition":2,"percentiles":[5,10,15,20,25,30,35,40,45,50,55,60,65,70,75,80,85,90,95],"siblingRatioReachLimit":25,"zipfExponentBounds":{"minimum":0,"maximum":2}}"#;

fn dial(path: &str, value: Value) -> Option<Policy> {
    let mut dials: Value = serde_json::from_str(LAUNCH).unwrap();
    *dials.pointer_mut(path).unwrap() = value;
    Policy::decode(&dials)
}

#[test]
fn a_curve_policy_decodes_as_the_incumbents_does() {
    let launch: Value = serde_json::from_str(LAUNCH).unwrap();
    assert_eq!(Policy::decode(&launch), Some(Policy::launch()));
    let mut first = launch.clone();
    first.as_object_mut().unwrap().remove("freshForHours");
    assert_eq!(Policy::decode(&first), Some(Policy::launch()));
    assert_eq!(
        dial("/decayHalfLifeDays", json!(7.5))
            .unwrap()
            .half_life_days,
        7.5
    );
    assert_eq!(dial("/historyDays", json!(30.0)).unwrap().history_days, 30);
    for (path, refused) in [
        ("/conditionOrder", json!(["Near Mint"])),
        ("/conditionOrder", json!(["Near Mint", "Near Mint"])),
        ("/conditionOrder", json!(["Near Mint", " Damaged"])),
        ("/conditionOrder", json!(["Near Mint", ""])),
        ("/conditionOrder", json!(["Near Mint", 1])),
        ("/decayHalfLifeDays", json!(0.5)),
        ("/decayHalfLifeDays", json!("7")),
        ("/historyDays", json!(30.5)),
        ("/salesLimit", json!(1001)),
        ("/hopelessHorizonDays", json!(null)),
        ("/freshForHours", json!(null)),
        ("/freshForHours", json!(337)),
        ("/minimumObservationsPerCondition", json!(0)),
        ("/percentiles", json!([])),
        ("/percentiles", json!([5, 5])),
        ("/percentiles", json!([50, 25])),
        ("/percentiles", json!([0])),
        ("/percentiles", json!([100])),
        ("/percentiles", json!([2.5])),
        ("/siblingRatioReachLimit", json!(0)),
        ("/zipfExponentBounds", json!([0, 2])),
        ("/zipfExponentBounds/maximum", json!(5.1)),
        ("/zipfExponentBounds/minimum", json!(2.1)),
    ] {
        assert_eq!(dial(path, refused.clone()), None, "{path} {refused}");
    }
    for (holder, member) in [("", "other"), ("/zipfExponentBounds", "other")] {
        let mut more = launch.clone();
        more.pointer_mut(holder).unwrap()[member] = json!(1);
        assert_eq!(Policy::decode(&more), None, "{holder} {member}");
    }
    for (holder, member) in [("", "salesLimit"), ("/zipfExponentBounds", "minimum")] {
        let mut less = launch.clone();
        let holder = less.pointer_mut(holder).unwrap();
        holder.as_object_mut().unwrap().remove(member);
        assert_eq!(Policy::decode(&less), None, "{member}");
    }
    for refused in [json!(null), json!([]), json!({})] {
        assert_eq!(Policy::decode(&refused), None, "{refused}");
    }
}

#[test]
fn the_other_policies_give_the_members_the_curve_reads() {
    let hygiene = |sample: Value, trim: Value| {
        hygiene_dials(&json!({ "minimumTradeSample": sample, "outlierTrimPercentile": trim }))
    };
    assert_eq!(hygiene(json!(3), json!(5)), Some((3, 5.0)));
    assert_eq!(hygiene(json!("4"), json!(null)), Some((4, 0.0)));
    for (sample, trim) in [
        (json!(0), json!(5)),
        (json!(51), json!(5)),
        (json!(2.5), json!(5)),
        (json!(3), json!(26)),
        (json!(3), json!("five")),
    ] {
        assert_eq!(
            hygiene(sample.clone(), trim.clone()),
            None,
            "{sample} {trim}"
        );
    }
    let threshold = |value: Value| free_shipping(&json!({ "freeShippingThreshold": value }));
    assert_eq!(threshold(json!("5.00")), Some(5.0));
    for refused in [
        json!(5),
        json!("5"),
        json!("5.0"),
        json!(".50"),
        json!("-5.00"),
        json!("5.000"),
        json!(null),
    ] {
        assert_eq!(threshold(refused.clone()), None, "{refused}");
    }
}

/// How it was sold (a verified trade, another trade, a provider's sale, or one
/// of a truncated capture), its price, its age in hours, the place of its
/// condition and its buyer.
type Row = (char, f64, i64, usize, &'static str);

fn condition(rank: usize) -> String {
    let known = Policy::launch().conditions.get(rank).cloned();
    known.unwrap_or_else(|| "Unopened".into())
}

fn sale((kind, price, hours, rank, buyer): (char, f64, i64, usize, &str)) -> Sale {
    let at = NOW - hours * HOUR_MS;
    Sale {
        price,
        currency: "USD".into(),
        sold_at: chase_sets_projection_runner::time::iso(at).unwrap(),
        at,
        condition: condition(rank),
        source: match kind {
            'v' | 'p' => Source::Trade {
                verified: kind == 'v',
                buyer: buyer.into(),
            },
            _ => Source::External,
        },
        complete: kind != 't',
    }
}

/// A case's dials, prices of other conditions and asks.
struct Case {
    dials: Dials,
    siblings: Vec<(usize, f64)>,
    status: &'static str,
    asks: Vec<(usize, f64, i32)>,
}

impl Default for Case {
    fn default() -> Self {
        Self {
            dials: Dials {
                curve: Policy {
                    percentiles: vec![25.0, 50.0, 75.0],
                    ..Policy::launch()
                },
                estimate: estimate::Policy::LAUNCH,
                minimum_sample: 3,
                trim_percentile: 5.0,
                free_shipping: 5.0,
            },
            siblings: Vec::new(),
            status: OBSERVED,
            asks: Vec::new(),
        }
    }
}

/// A number as the recorded answers have it.
fn eight_digits(value: f64) -> String {
    format!("{value:.8e}")
}

impl Case {
    /// The curve in the text the recorded answers have.
    fn answer(self, sales: &[Sale], target: usize, digits: fn(f64) -> String) -> String {
        let siblings: HashMap<_, _> = self
            .siblings
            .into_iter()
            .map(|(rank, price)| (condition(rank), price))
            .collect();
        let asks = self.asks.into_iter().map(|(rank, amount, seller)| Ask {
            condition: condition(rank),
            amount,
            seller,
        });
        let supply = Supply {
            status: self.status,
            asks: asks.collect(),
            own_seller_excluded: Some(false),
            read_through: None,
        };
        let curve = calculate(&self.dials, sales, None, &siblings, target, &supply, NOW);
        let Some(curve) = curve else {
            return "-".into();
        };
        let double = |value: Option<f64>| value.map_or("-".into(), digits);
        let mut text = format!(
            "{} {} {} {}",
            curve.method,
            curve.anchor.as_deref().unwrap_or("-"),
            curve.exposure_start,
            if curve.complete {
                "complete"
            } else {
                TRUNCATED
            },
        );
        for point in curve.points {
            text += &format!(
                " | {} {} {} {} {} {} {} {} {}",
                point.percentile,
                point.price,
                double(point.interval_days),
                point.sellers.map_or("-".into(), |count| count.to_string()),
                double(point.win_share),
                double(point.sell_days),
                point.qualifying,
                if point.capped { "capped" } else { "whole" },
                if point.hopeless { "hopeless" } else { "sells" },
            );
        }
        text
    }
}

/// Every expected answer is `calculateDemandCurve`'s own.
#[test]
fn the_curve_is_the_incumbents() {
    let four: Vec<Row> = vec![
        ('v', 10.0, 24, 0, "a"),
        ('p', 12.0, 48, 0, "b"),
        ('x', 15.0, 72, 0, ""),
        ('x', 11.0, 100, 0, ""),
    ];
    let beside = |rows: &[Row]| four.iter().chain(rows).copied().collect::<Vec<_>>();
    let spread: Vec<Row> = (0..12_i32)
        .map(|i| {
            let price = 20.0 / f64::from(1 + i % 3) + f64::from(i % 4) / 10.0;
            ('x', price, i64::from(10 + i * 31), (i % 3) as usize, "")
        })
        .collect();
    let asks = || {
        vec![
            (0, 11.0, 1),
            (0, 11.5, 1),
            (0, 12.0, 2),
            (1, 9.0, 3),
            (9, 1.0, 4),
        ]
    };
    let asked = || Case {
        asks: asks(),
        ..Case::default()
    };
    let beneath = |siblings: &[(usize, f64)]| Case {
        siblings: siblings.to_vec(),
        ..Case::default()
    };
    let mut capped = Case::default();
    capped.dials.curve.sales_limit = 8;
    let neutral = "neutral-condition-fallback - history-window complete";
    let whole = "25 10.00 3.22501822e0 0 1.00000000e0 2.23541228e0 4 whole sells | 50 11.10 6.45896135e0 0 1.00000000e0 4.47701085e0 2 whole sells | 75 11.81 6.45896135e0 0 1.00000000e0 4.47701085e0 2 whole sells";
    for (name, rows, target, case, expected) in [
        ("none", vec![], 0, Case::default(), "-".to_owned()),
        ("below the minimum", four[..2].to_vec(), 0, Case::default(), "-".into()),
        (
            "neutral",
            four.clone(),
            0,
            asked(),
            format!("{neutral} | 25 10.00 3.22501822e0 1 5.00000000e-1 4.47082457e0 4 whole sells | 50 11.10 6.45896135e0 2 3.33333333e-1 1.34310325e1 2 whole sells | 75 11.81 6.45896135e0 2 3.33333333e-1 1.34310325e1 2 whole sells"),
        ),
        (
            "of a sibling",
            four.clone(),
            1,
            Case { siblings: vec![(0, 20.0), (1, 15.0), (3, 30.0)], ..asked() },
            "sibling-market-ratio - history-window complete | 25 7.50 3.22501822e0 0 1.00000000e0 2.23541228e0 4 whole sells | 50 8.33 6.45896135e0 1 5.00000000e-1 8.95402170e0 2 whole sells | 75 8.86 6.45896135e0 1 5.00000000e-1 8.95402170e0 2 whole sells".into(),
        ),
        (
            "of the nearest sibling",
            four.clone(),
            2,
            beneath(&[(0, 400.0), (1, 300.0), (4, 1.0)]),
            "sibling-market-ratio Lightly Played history-window complete | 25 7.50 3.22501822e0 0 1.00000000e0 2.23541228e0 4 whole sells | 50 8.33 6.45896135e0 0 1.00000000e0 4.47701085e0 2 whole sells | 75 8.86 6.45896135e0 0 1.00000000e0 4.47701085e0 2 whole sells".into(),
        ),
        (
            "only a worse sibling",
            four.clone(),
            0,
            beneath(&[(3, 5.0)]),
            format!("sibling-market-ratio Heavily Played history-window complete | {whole}"),
        ),
        (
            "a ladder of its own",
            spread.clone(),
            1,
            asked(),
            "time-controlled-zipf - history-window complete | 25 10.06 1.88740349e0 3 2.50000000e-1 5.23299364e0 10 whole sells | 50 10.10 2.84758329e0 3 2.50000000e-1 7.89517730e0 8 whole sells | 75 10.22 4.98948910e0 3 2.50000000e-1 1.38338012e1 4 whole sells".into(),
        ),
        (
            "asks unseen",
            four.clone(),
            0,
            Case { status: TRUNCATED, ..asked() },
            format!("{neutral} | 25 10.00 3.22501822e0 - - - 4 whole sells | 50 11.10 6.45896135e0 - - - 2 whole sells | 75 11.81 6.45896135e0 - - - 2 whole sells"),
        ),
        (
            "the newest of too many",
            spread,
            0,
            capped,
            "time-controlled-zipf - sales-cap complete | 25 19.96 1.35121114e0 0 1.00000000e0 9.36588194e-1 7 capped sells | 50 20.06 2.24067676e0 0 1.00000000e0 1.55311878e0 5 capped sells | 75 20.28 3.43278858e0 0 1.00000000e0 2.37942773e0 3 capped sells".into(),
        ),
        (
            "stale",
            vec![
                ('x', 10.0, 2000, 0, ""),
                ('x', 11.0, 2001, 0, ""),
                ('x', 12.0, 2100, 0, ""),
                ('t', 9.0, 2150, 0, ""),
            ],
            0,
            Case::default(),
            "neutral-condition-fallback - history-window truncated | 25 9.26 1.45673065e4 0 1.00000000e0 1.00972874e4 3 whole hopeless | 50 10.06 2.33543434e4 0 1.00000000e0 1.61879973e4 2 whole hopeless | 75 10.86 2.33543434e4 0 1.00000000e0 1.61879973e4 2 whole hopeless".into(),
        ),
        (
            "one buyer",
            vec![('v', 10.0, 1, 0, "a"), ('v', 11.0, 2, 0, "a"), ('v', 12.0, 3, 0, "a")],
            0,
            Case::default(),
            "-".into(),
        ),
        (
            "unknown, unpriced, ahead and too old",
            beside(&[
                ('x', 99.0, 1, 9, ""),
                ('x', 0.0, 1, 0, ""),
                ('x', 50.0, -1, 0, ""),
                ('x', 50.0, 2161, 0, ""),
            ]),
            0,
            Case::default(),
            format!("{neutral} | {whole}"),
        ),
    ] {
        let sales: Vec<_> = rows.into_iter().map(sale).collect();
        assert_eq!(
            case.answer(&sales, target, eight_digits),
            expected,
            "{name}"
        );
    }
}

/// What only a caller with evidence of its own gives. The numbers are
/// `calculateDemandCurve`'s own.
#[test]
fn sales_and_asks_that_were_read_in_part_are_the_incumbents() {
    let sales: Vec<_> = [(10.0, 24), (12.0, 48), (15.0, 72), (11.0, 100)]
        .map(|(price, hours)| sale(('x', price, hours, 0, "")))
        .to_vec();
    let siblings = [(0, 20.0), (1, 16.0), (4, 10.0)].map(|(rank, price)| (condition(rank), price));
    let siblings = HashMap::from(siblings);
    let asks = [
        (0, 11.0, 1),
        (0, 11.5, 1),
        (0, 12.0, 2),
        (1, 9.0, 3),
        (9, 1.0, 4),
    ];
    let asks = asks.map(|(rank, amount, seller)| Ask {
        condition: condition(rank),
        amount,
        seller,
    });
    let case = Case::default();
    let built = |windows: Option<&[Window]>, status, read_through| {
        let supply = Supply {
            status,
            asks: asks.to_vec(),
            own_seller_excluded: Some(true),
            read_through,
        };
        calculate(&case.dials, &sales, windows, &siblings, 0, &supply, NOW)
    };
    let window = |(from, to): (i64, i64)| Window {
        from: NOW - from * HOUR_MS,
        to: NOW - to * HOUR_MS,
    };
    let point = |(percentile, price, exact_price, interval, sell_days, qualifying)| Point {
        percentile,
        price: String::from(price),
        exact_price,
        supply: OBSERVED,
        interval_days: Some(interval),
        sellers: Some(0),
        win_share: Some(1.0),
        win_share_at_most: None,
        sell_days: Some(sell_days),
        qualifying,
        capped: false,
        hopeless: false,
    };
    let (middle, dear) = (
        (50.0, "11.00", 10.996732031064566),
        (75.0, "11.95", 11.951543356908955),
    );

    // Out of order, over each other, before the history and after the present.
    let windows = [(3000, 90), (80, 30), (95, 70), (20, -5), (10, 12)].map(window);
    let curve = built(Some(&windows), OBSERVED, None).unwrap();
    assert_eq!(curve.exposure_start, "history-window");
    let (interval, sell_days) = (4.368753698739878, 3.028189308842379);
    assert_eq!(
        curve.points,
        [
            point((25.0, "10.00", 10.0, interval, sell_days, 3)),
            point((middle.0, middle.1, middle.2, interval, sell_days, 3)),
            Point {
                sellers: Some(2),
                win_share: Some(1.0 / 3.0),
                ..point((
                    dear.0,
                    dear.1,
                    dear.2,
                    6.21854052804756,
                    12.93109150264176,
                    2
                ))
            },
        ]
    );
    // None of them is in the history.
    assert_eq!(built(Some(&windows[..0]), OBSERVED, None), None);
    assert_eq!(built(Some(&[window((3000, 2999))]), OBSERVED, None), None);

    let curve = built(None, TRUNCATED, Some(11.2)).unwrap();
    assert_eq!(
        curve.points,
        [
            point((25.0, "10.00", 10.0, 3.225018215479846, 2.235412283314321, 4)),
            point((
                middle.0,
                middle.1,
                middle.2,
                4.5376581777900675,
                3.145264972279964,
                3
            )),
            Point {
                supply: TRUNCATED,
                sellers: None,
                win_share: None,
                win_share_at_most: Some(1.0 / 3.0),
                sell_days: None,
                ..point((dear.0, dear.1, dear.2, 6.458961348439729, 0.0, 2))
            },
        ]
    );
    // How far asks were read says nothing of supply that was seen whole.
    let whole = built(None, OBSERVED, None);
    assert_eq!(built(None, OBSERVED, Some(11.2)), whole);
}

/// 600 generated curves, 487 of them above the gates and of every ladder,
/// against the hash of the incumbent's answers to the same ones, each number to
/// its last bit.
#[test]
fn generated_curves_are_the_incumbents() {
    let mut state = 74_u32;
    let mut next = move |below: u32| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (state >> 16) % below
    };
    let mut answers = Vec::new();
    for _ in 0..600 {
        let mut case = Case::default();
        case.dials.curve = Policy {
            sales_limit: [100, 12, 6][next(3) as usize],
            ..Policy::launch()
        };
        case.dials.minimum_sample = 1 + next(4) as usize;
        case.dials.trim_percentile = [0.0, 5.0, 20.0][next(3) as usize];
        case.status = [OBSERVED, OBSERVED, TRUNCATED, "unavailable"][next(4) as usize];
        let (target, spread, count) = (next(5), 1 + next(5), 1 + next(30));
        let cents = |amount: u32| f64::from(amount) / 100.0;
        let sales: Vec<_> = (0..count)
            .map(|_| {
                let kind = ['v', 'p', 'x', 't'][next(4) as usize];
                let rank = next(spread) as usize;
                let price = cents(1 + next(5000));
                let hours = i64::from(next(2170)) - 5;
                sale((kind, price, hours, rank, &format!("b{}", next(5))))
            })
            .collect();
        for rank in 0..5 {
            let listed = next(3) == 0;
            let price = cents(next(3000));
            if listed {
                case.siblings.push((rank, price));
            }
        }
        for _ in 0..next(6) {
            let rank = next(6) as usize;
            let amount = cents(1 + next(5000));
            case.asks.push((rank, amount, next(4) as i32));
        }
        answers.push(case.answer(&sales, target as usize, |value| {
            js::stringify(&json!(value))
        }));
    }
    let of = |method: &str| {
        let answers = answers.iter();
        answers.filter(|answer| answer.starts_with(method)).count()
    };
    assert_eq!(
        ["time", "sibling", "neutral", "-"].map(of),
        [290, 158, 39, 113]
    );
    assert_eq!(
        fnv(&answers.join("\n")),
        0x6574_2b9c_e2e5_82a5,
        "{:?}",
        &answers[..2]
    );
}

/// As `JSON.stringify` renders them for the incumbent's digest.
#[test]
fn the_evidence_is_the_incumbents_text() {
    let sales = [
        sale(('v', 10.0, 24, 0, "a\"")),
        sale(('t', 12.505, 48, 1, "")),
    ];
    assert_eq!(
        sales.map(|sale| sale_json(&sale, "Normal", "English")),
        [
            r#"{"price":10,"currencyCode":"USD","soldAt":"2026-11-30T12:00:00.000Z","condition":"Near Mint","variant":"Normal","language":"English","source":"platform-verified-trade","coverage":"complete","participantId":"a\""}"#,
            r#"{"price":12.505,"currencyCode":"USD","soldAt":"2026-11-29T12:00:00.000Z","condition":"Lightly Played","variant":"Normal","language":"English","source":"external-comp","coverage":"truncated"}"#,
        ]
    );
    let supply = |own_seller_excluded| Supply {
        status: OBSERVED,
        asks: vec![Ask {
            condition: "Near Mint".into(),
            amount: 9.5,
            seller: 2,
        }],
        own_seller_excluded,
        read_through: None,
    };
    let asks = r#"[{"condition":"Near Mint","deliveredAmount":9.5,"sellerOrdinal":2}]"#;
    for (excluded, text) in [(None, "null"), (Some(true), "true")] {
        assert_eq!(
            supply_json(&supply(excluded)),
            format!(r#"{{"status":"observed","asks":{asks},"ownSellerExclusionApplied":{text}}}"#)
        );
    }
    let revisions = ["[1]", "[2]", "[3]", "[4]"].map(String::from);
    assert_eq!(
        shared_members(&Policy::launch(), &revisions),
        format!(
            r#""policy":{LAUNCH},"policyRevision":[1],"estimateRevision":[2],"hygieneRevision":[3],"observationRevision":[4],"builders":[["platform-trades","1"],["provider-sales","1"]],"modelVersion":"pooled-supply-v2""#
        )
    );
    assert_eq!(
        [3.0, 0.5, -2.0].map(double),
        [json!(3), json!(0.5), json!(-2)]
    );
}

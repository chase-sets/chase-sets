use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.market-price-estimate-prd_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn payload() -> Value {
    json!({
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "estimateVersion": "3",
        "window": {"startedAt": "2026-11-01T00:00:00Z", "endedAt": "2026-12-01T00:00:00Z"},
        "amount": "12.50",
        "currencyCode": "usd",
        "band": {"lowAmount": "10.00", "highAmount": "15.00"},
        "confidence": "medium",
        "inputs": {"platformVerifiedTradeCount": 2, "platformTradeCount": 5, "externalCompCount": 0},
        "previousAmount": null,
        "estimatedAt": "2026-12-01T00:00:00Z",
        "freshUntil": "2026-12-08T00:00:00Z",
        "disclosure": "public",
    })
}

fn with(member: &str, value: Value) -> Value {
    let mut p = payload();
    p[member] = value;
    p
}

fn without(member: &str) -> Value {
    let mut p = payload();
    p.as_object_mut().unwrap().remove(member);
    p
}

fn values(payload: Value) -> Result<Vec<Option<String>>, Stop> {
    plan(&fact(ESTIMATED, payload)).map(|s| s.unwrap().values)
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:pricing:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Pricing declares no group for the projection, so the runtime builds its
/// local one: revision 1, Pricing as source, no owned tables and no reset
/// strategy. The handler set is the market estimates runtime's own.
#[test]
fn the_context_declares_no_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert_eq!(
        runtime
            .matches(
                r#"        projectionName: "pricing-market-price-estimate-projection",
        handlers: buildPricingMarketEstimateProjectionHandlers(deps.db),"#
            )
            .count(),
        1
    );
}

/// The statement and binds are the incumbent's text.
#[test]
fn the_statement_and_binds_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches(&format!("`{ESTIMATE_SQL}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    assert_eq!(
        incumbent
            .matches("[marketPriceEstimatedEventType]: async")
            .count(),
        1
    );
    assert!(incumbent.contains(
        "        [\n          data.catalogItemId,\n          data.productId,\n          Number(data.estimateVersion),\n          data.window.startedAt,\n          data.window.endedAt,\n          data.amount,\n          data.currencyCode,\n          data.band?.lowAmount ?? null,\n          data.band?.highAmount ?? null,\n          data.confidence,\n          data.inputs.platformVerifiedTradeCount,\n          data.inputs.platformTradeCount,\n          data.inputs.externalCompCount,\n          data.previousAmount,\n          data.estimatedAt,\n          data.freshUntil,\n          data.disclosure,\n        ],"
    ));
    assert!(incumbent.contains("const data = event.data as MarketPriceEstimatedEvent[\"data\"];"));
    let domain = include_str!("../../../domain/domain.ts");
    assert!(domain.contains(&format!(
        "export const marketPriceEstimatedEventType = \"{ESTIMATED}\" as const;"
    )));
}

#[test]
fn an_estimate_binds_its_members_in_order() {
    assert_eq!(
        values(payload()),
        Ok(vec![
            s("cat_1"),
            s("prd_1"),
            s("3"),
            s("2026-11-01T00:00:00Z"),
            s("2026-12-01T00:00:00Z"),
            s("12.50"),
            s("usd"),
            s("10.00"),
            s("15.00"),
            s("medium"),
            s("2"),
            s("5"),
            s("0"),
            None,
            s("2026-12-01T00:00:00Z"),
            s("2026-12-08T00:00:00Z"),
            s("public"),
        ])
    );
    let statement = plan(&fact(ESTIMATED, payload())).unwrap().unwrap();
    assert_eq!(statement.sql, ESTIMATE_SQL);
    assert_eq!(
        plan(&fact("pricing.market-price.viewed", payload())),
        Ok(None)
    );
}

/// `Number(data.estimateVersion)` through `String`, as JavaScript converts.
#[test]
fn the_version_is_javascript_number_text() {
    for (raw, expected) in [
        (json!("3"), "3"),
        (json!(" 0x10 "), "16"),
        (json!("0b11"), "3"),
        (json!("1e21"), "1e+21"),
        (json!("-0"), "0"),
        (json!("12345678901234567890"), "12345678901234567000"),
        (json!(""), "0"),
        (json!("abc"), "NaN"),
        (json!("Infinity"), "Infinity"),
        (json!("inf"), "NaN"),
        (json!(7.5), "7.5"),
        (json!(true), "1"),
        (json!(null), "0"),
        (json!([]), "0"),
        (json!(["7"]), "7"),
        (json!([1, 2]), "NaN"),
        (json!({}), "NaN"),
    ] {
        assert_eq!(
            values(with("estimateVersion", raw.clone())).unwrap()[2],
            s(expected),
            "{raw}"
        );
    }
    assert_eq!(values(without("estimateVersion")).unwrap()[2], s("NaN"));
}

/// `data.band?.x ?? null` binds NULL for an undefined or null band or member;
/// a band that is not an object has neither member.
#[test]
fn an_absent_band_binds_null() {
    for band in [
        Some(json!(null)),
        None,
        Some(json!({})),
        Some(json!("band")),
        Some(json!(3)),
    ] {
        let v = match &band {
            Some(b) => values(with("band", b.clone())),
            None => values(without("band")),
        }
        .unwrap();
        assert_eq!((v[7].clone(), v[8].clone()), (None, None), "{band:?}");
    }
    let v = values(with("band", json!({"lowAmount": 1.5}))).unwrap();
    assert_eq!((v[7].clone(), v[8].clone()), (s("1.5"), None));
}

/// Reading a member of an undefined or null window or inputs throws, which
/// quarantines the stream; any other value reads undefined members.
#[test]
fn a_missing_window_or_inputs_throws() {
    for holder in ["window", "inputs"] {
        assert_eq!(values(with(holder, json!(null))), Err(Stop::Poison(holder)));
        assert_eq!(values(without(holder)), Err(Stop::Poison(holder)));
    }
    let v = values(with("window", json!("w"))).unwrap();
    assert_eq!((v[3].clone(), v[4].clone()), (None, None));
    let v = values(with("inputs", json!([1]))).unwrap();
    assert_eq!(v[10..13], [None, None, None]);
    // The window throws first, and a throw comes before any bind.
    let mut p = with("window", json!(null));
    p["inputs"] = json!(null);
    p["catalogItemId"] = json!(["cat_1"]);
    assert_eq!(values(p), Err(Stop::Poison("window")));
}

#[test]
fn members_bind_as_node_postgres_sends_them() {
    let v = values(with("amount", json!(12.5))).unwrap();
    assert_eq!(v[5], s("12.5"));
    let v = values(with("confidence", json!(false))).unwrap();
    assert_eq!(v[9], s("false"));
    assert_eq!(values(without("previousAmount")).unwrap()[13], None);
    assert_eq!(
        values(with("productId", json!(["prd_1"]))),
        Err(Stop::Bind("productId"))
    );
    assert_eq!(
        values(with(
            "window",
            json!({"startedAt": {"at": 1}, "endedAt": AT})
        )),
        Err(Stop::Bind("window.startedAt"))
    );
    assert_eq!(
        values(with("inputs", json!({"platformVerifiedTradeCount": [1]}))),
        Err(Stop::Bind("inputs.platformVerifiedTradeCount"))
    );
    assert_eq!(plan(&fact(ESTIMATED, json!([1]))), Err(Stop::Data));
    assert_eq!(plan(&fact(ESTIMATED, json!("data"))), Err(Stop::Data));
}

#[cfg(feature = "native-postgres")]
mod curves;

#[cfg(feature = "native-postgres")]
mod closer {
    use super::*;
    use crate::postgres::MarketEstimates;
    use crate::postgres::estimate::*;
    use crate::postgres::estimates_closer::*;
    use chase_sets_projection_runner::postgres::job::Job;

    const RUNTIME: &str = include_str!("../../../api/runtime.ts");
    const POLICY_SOURCE: &str = include_str!("../../../domain/estimate-policy.ts");
    const DOMAIN: &str = include_str!("../../../domain/domain.ts");
    /// 2026-12-01T12:00:00.000Z
    pub(super) const NOW: i64 = 1_796_126_400_000;

    pub(super) fn fnv(text: &str) -> u64 {
        text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        })
    }

    /// A statement without the casts that give this port's binds their types.
    fn bare(sql: &str) -> String {
        let flat: Vec<&str> = sql.split_whitespace().collect();
        ["::text::timestamptz", "::timestamptz"]
            .iter()
            .fold(flat.join(" "), |sql, cast| sql.replace(cast, ""))
    }

    #[test]
    fn the_statements_are_the_incumbents() {
        let queries = bare(include_str!("../../queries.ts"));
        for sql in [
            CURSOR, FORGET, KEEP, CANDIDATES, TRADES, EXTERNALS, READ_AT, EXPIRE,
        ] {
            assert!(queries.contains(&format!("`{}`", bare(sql))), "{sql}");
        }
        assert!(queries.contains(&format!("MARKET_ESTIMATE_CLOSER_NAME = \"{CLOSER}\"")));
    }

    #[test]
    fn the_pass_and_the_arithmetic_are_the_ones_ported() {
        let lf = |text: &str| text.replace("\r\n", "\n");
        let part = |source: &str, start: &str, end: &str| {
            let from = source.find(start).unwrap();
            let length = source[from..].find(end).unwrap() + end.len();
            source[from..from + length].to_owned()
        };
        let (runtime, domain) = (lf(RUNTIME), lf(DOMAIN));
        let pinned = [
            lf(include_str!("../../../domain/blended-estimate.ts")),
            lf(POLICY_SOURCE),
            domain[domain
                .find("export const decideMarketPriceEstimate")
                .unwrap()..]
                .to_owned(),
            part(
                &runtime,
                "  const runMarketPriceEstimateCloser = async",
                "\n  };\n",
            ),
            part(&runtime, "function recomputeCommand", "\n}\n"),
        ];
        assert_eq!(
            pinned.map(|text| (text.len(), fnv(&text))),
            [
                (16910, 0x9809_859c_ae49_eae8),
                (10481, 0x0bb4_3312_2fa8_27f0),
                (6685, 0x5b06_4961_37ab_fc9b),
                (3517, 0xb414_a895_d396_6131),
                (627, 0x3564_238d_8cea_39a2),
            ],
            "the market estimates closer changed: revisit the port"
        );
    }

    #[test]
    fn the_job_its_policy_and_its_fact_carry_the_incumbents_names() {
        let jobs = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        let name = MarketEstimates::SCHEDULE.name;
        assert!(jobs.contains(&format!("\"{name}\"")));
        assert!(jobs.contains(&format!(
            "runMarketPriceEstimateCloser({{ limit: {LIMIT} }})"
        )));
        assert!(MarketEstimates::SCHEDULE.valid());
        assert!(POLICY_SOURCE.contains(&format!("policyKey: \"{POLICY_KEY}\"")));
        assert!(RUNTIME.contains(&format!("return `{STREAM}${{productId}}`;")));
        assert!(RUNTIME.contains(&format!("currencyCode: \"{CURRENCY}\"")));
        assert!(DOMAIN.contains(&format!("_DISCLOSURE = \"{DISCLOSURE}\"")));
        for actor in [
            "tenantId: \"tnt_identity\"",
            "performedByUserId: \"usr_pricing_system\"",
            "forAccountId: \"acc_pricing_system\"",
        ] {
            assert!(RUNTIME.contains(actor), "{actor}");
        }
    }

    fn dials() -> Value {
        json!({
            "decayHalfLifeDays": 7, "lookbackDays": 90,
            "estimatePercentile": 50, "bandLowPercentile": 20, "bandHighPercentile": 80,
            "sourceWeights": { "platformVerifiedTrade": 1, "platformTrade": 0.7, "externalComp": 0.4 },
            "minimumComparableSales": 3, "minimumEffectiveSampleSize": 2, "outlierPriceRatio": 10,
            "maximumParticipantWeightShare": 0.3,
            "confidenceSampleSizes": { "medium": 8, "high": 20 }, "freshForHours": 48,
        })
    }

    fn dial(path: &str, value: Value) -> Option<Policy> {
        let mut dials = dials();
        *dials.pointer_mut(path).unwrap() = value;
        Policy::decode(&dials)
    }

    #[test]
    fn a_policy_decodes_as_the_incumbents_does() {
        assert_eq!(Policy::decode(&dials()), Some(Policy::LAUNCH));
        let mut first = dials();
        for later in [
            "minimumEffectiveSampleSize",
            "outlierPriceRatio",
            "maximumParticipantWeightShare",
        ] {
            first.as_object_mut().unwrap().remove(later);
        }
        assert_eq!(Policy::decode(&first), Some(Policy::LAUNCH));
        // `Number` reads a text and a null.
        assert_eq!(dial("/lookbackDays", json!(" 90 ")), Some(Policy::LAUNCH));
        assert_eq!(
            dial("/bandLowPercentile", json!(null)).unwrap().band_low,
            0.0
        );
        assert_eq!(
            dial("/outlierPriceRatio", json!(2.5))
                .unwrap()
                .outlier_ratio,
            2.5
        );
        for (path, refused) in [
            ("/decayHalfLifeDays", json!(0)),
            ("/decayHalfLifeDays", json!(7.5)),
            ("/lookbackDays", json!(366)),
            ("/estimatePercentile", json!(100)),
            ("/estimatePercentile", json!(19)),
            ("/bandHighPercentile", json!(49)),
            ("/sourceWeights", json!([1])),
            ("/sourceWeights/platformTrade", json!(0.3)),
            ("/sourceWeights/externalComp", json!(0)),
            ("/sourceWeights/platformVerifiedTrade", json!(1.1)),
            ("/minimumComparableSales", json!("three")),
            ("/minimumEffectiveSampleSize", json!(null)),
            ("/outlierPriceRatio", json!(1.9)),
            ("/maximumParticipantWeightShare", json!(null)),
            ("/confidenceSampleSizes/high", json!(7)),
            ("/confidenceSampleSizes", json!(null)),
            ("/freshForHours", json!(337)),
        ] {
            assert_eq!(dial(path, refused.clone()), None, "{path} {refused}");
        }
        for refused in [json!(null), json!([]), json!({})] {
            assert_eq!(Policy::decode(&refused), None, "{refused}");
        }
    }

    type Row = (char, f64, i64, &'static str, &'static str);

    fn sale((source, price, hours, buyer, seller): Row) -> Sale {
        Sale {
            price,
            at: NOW - hours * HOUR_MS,
            source: match source {
                'x' => Source::External,
                source => Source::Platform {
                    verified: source == 'v',
                    buyer: buyer.into(),
                    seller: seller.into(),
                },
            },
        }
    }

    fn blend(sales: Vec<Sale>, policy: &Policy) -> String {
        match estimate(sales, policy, NOW) {
            Err(Unattributed) => "throws".into(),
            Ok(None) => "-".into(),
            Ok(Some(e)) => format!(
                "{} {} {} {} {} {} {}",
                e.amount,
                e.low,
                e.high,
                e.confidence,
                e.counts.verified,
                e.counts.platform,
                e.counts.external
            ),
        }
    }

    const THREE: [Row; 3] = [
        ('v', 10.0, 24, "a", "s"),
        ('p', 12.0, 48, "b", "s"),
        ('x', 15.0, 72, "", ""),
    ];

    /// Every expected answer is `calculateBlendedMarketValueEstimate`'s own.
    #[test]
    fn the_blend_is_the_incumbents() {
        let launch = Policy::LAUNCH;
        let beside = |rows: &[Row]| THREE.iter().chain(rows).copied().collect::<Vec<_>>();
        for (name, rows, expected) in [
            ("none", vec![], "-"),
            ("three", THREE.to_vec(), "10.85 10.00 12.61 low 1 1 1"),
            ("below the minimum", THREE[..2].to_vec(), "-"),
            (
                "one buyer of many",
                vec![
                    ('v', 10.0, 24, "a", "s"),
                    ('v', 11.0, 24, "a", "t"),
                    ('v', 12.0, 24, "a", "u"),
                ],
                "-",
            ),
            (
                "a pair's latest",
                vec![
                    ('v', 10.0, 240, "a", "s"),
                    THREE[1],
                    ('p', 20.0, 24, " a ", "s"),
                    THREE[2],
                ],
                "13.37 12.00 17.14 low 0 2 1",
            ),
            (
                "a pair's verified of one time",
                vec![THREE[0], ('p', 99.0, 24, "a", "s"), THREE[1], THREE[2]],
                "10.85 10.00 12.61 low 1 1 1",
            ),
            (
                "a pair's dearer of one time",
                vec![
                    ('p', 10.0, 24, "a", "s"),
                    ('p', 11.0, 24, "a", "s"),
                    ('p', 10.5, 24, "a", "s"),
                    THREE[1],
                    THREE[2],
                ],
                "11.40 11.00 12.84 low 0 2 1",
            ),
            (
                "stale beside fresh",
                vec![
                    ('v', 10.0, 2000, "a", "s"),
                    ('v', 10.0, 2000, "b", "s"),
                    ('v', 12.0, 1, "c", "s"),
                ],
                "10.00 10.00 10.67 low 3 0 0",
            ),
            (
                "outliers",
                beside(&[('x', 90000.0, 1, "", ""), ('x', 0.01, 1, "", "")]),
                "10.27 1.99 14.21 low 1 1 3",
            ),
            (
                "externals only",
                vec![
                    ('x', 10.0, 1, "", ""),
                    ('x', 11.0, 2, "", ""),
                    ('x', 500.0, 3, "", ""),
                    ('x', 12.0, 4, "", ""),
                ],
                "10.99 10.00 31.42 low 0 0 4",
            ),
            (
                "unusable prices",
                beside(&[
                    ('p', 0.0, 1, "", ""),
                    ('x', -4.0, 1, "", ""),
                    ('p', f64::NAN, 1, "", ""),
                ]),
                "10.85 10.00 12.61 low 1 1 1",
            ),
            ("no buyer", beside(&[('p', 5.0, 1, " ", "s")]), "throws"),
            (
                "a sale ahead",
                beside(&[('v', 14.0, -30, "c", "s")]),
                "11.35 10.00 13.47 low 2 1 1",
            ),
        ] {
            let sales = rows.into_iter().map(sale).collect();
            assert_eq!(blend(sales, &launch), expected, "{name}");
        }
        let many = |count: i64, source, price: fn(f64) -> f64, hours, sellers| {
            (0..count)
                .map(|i| {
                    let mut sale = sale((source, price(i as f64), i * hours, "", ""));
                    if let Source::Platform { buyer, seller, .. } = &mut sale.source {
                        (*buyer, *seller) = (format!("b{i}"), format!("s{}", i % sellers));
                    }
                    sale
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            blend(many(8, 'v', |i| 10.0 + i / 8.0, 12, 1), &launch),
            "10.33 10.05 10.64 medium 8 0 0"
        );
        assert_eq!(
            blend(many(20, 'p', |i| 5.0 + i * 0.37, 30, 3), &launch),
            "6.46 5.24 8.58 high 0 20 0"
        );
        let uncapped = Policy {
            maximum_share: 1.0,
            ..launch.clone()
        };
        let sales = [
            ('v', 10.0, 1, "a", "s"),
            ('v', 11.0, 1, "a", "t"),
            ('v', 12.0, 1, "b", "s"),
            ('x', 30.0, 1, "", ""),
        ];
        assert_eq!(
            blend(sales.map(sale).to_vec(), &uncapped),
            "10.70 10.00 11.72 low 3 0 1"
        );
        let widest = Policy {
            band_low: 0.0,
            band_high: 100.0,
            ..launch
        };
        let sales = beside(&[('v', 9.99, 5, "c", "s")])
            .into_iter()
            .map(sale)
            .collect();
        assert_eq!(blend(sales, &widest), "10.00 9.99 15.00 low 2 1 1");
    }

    /// Three trades of one age, a cent apart. The estimate lies halfway between two
    /// prices, so the last bit of a weight moves it by a cent.
    #[test]
    fn a_blend_on_half_a_cent_is_the_incumbents() {
        for (half_life_days, hours, expected) in [
            (9.0, 200, "10.01 10.00 10.01 low 3 0 0"),
            (11.0, 626, "10.00 10.00 10.01 low 3 0 0"),
        ] {
            let policy = Policy {
                half_life_days,
                ..Policy::LAUNCH
            };
            let trades = [(10.0, "b0"), (10.01, "b1"), (10.02, "b2")];
            let sales = trades.map(|(price, buyer)| sale(('v', price, hours, buyer, "s")));
            assert_eq!(blend(sales.to_vec(), &policy), expected, "{half_life_days}");
        }
    }

    /// The C libraries this crate is linked against answer some of these with
    /// another last bit than Node.
    #[test]
    fn the_c_library_computes_no_answer() {
        for source in [
            include_str!("postgres/curve.rs"),
            include_str!("postgres/estimate.rs"),
        ] {
            for call in [".powf(", ".exp(", ".ln(", ".log"] {
                assert!(!source.contains(call), "{call}");
            }
        }
    }

    /// 500 generated blends, 324 of them above the gates, against the hash of
    /// the incumbent's answers to the same ones.
    #[test]
    fn generated_blends_are_the_incumbents() {
        let mut state = 7_u32;
        let mut next = move |below: u32| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 16) % below
        };
        let mut answers = Vec::new();
        for _ in 0..500 {
            let policy = Policy {
                minimum_sales: f64::from(1 + next(4)),
                maximum_share: [0.3, 0.5, 1.0][next(3) as usize],
                ..Policy::LAUNCH
            };
            let count = 1 + next(12);
            let sales = (0..count).map(|_| {
                let source = ['v', 'p', 'x'][next(3) as usize];
                let price = f64::from(1 + next(5000)) / 100.0;
                let hours = i64::from(next(2160)) - 10;
                let (named, seller) = (format!("b{}", next(5)), format!("s{}", next(3)));
                let mut sale = sale((source, price, hours, "", ""));
                if let Source::Platform {
                    buyer, seller: of, ..
                } = &mut sale.source
                {
                    (*buyer, *of) = (named, seller);
                }
                sale
            });
            let sales = sales.collect();
            answers.push(blend(sales, &policy));
        }
        assert_eq!(answers.iter().filter(|answer| *answer != "-").count(), 324);
        assert_eq!(
            fnv(&answers.join("\n")),
            0x0b9f_0300_2bfd_8860,
            "{:?}",
            &answers[..4]
        );
    }

    fn three() -> Estimate {
        let sales = THREE.map(sale).to_vec();
        estimate(sales, &Policy::LAUNCH, NOW).unwrap().unwrap()
    }

    fn published(at: i64, policy: &Policy, stored: Option<&Value>) -> Decision {
        decide("cat_1", "prd_1", &three(), policy, at, stored)
    }

    #[test]
    fn an_estimate_is_published_once_a_day_unless_it_changes() {
        let launch = Policy::LAUNCH;
        let Decision::Publish(first) = published(NOW, &launch, None) else {
            panic!("not published");
        };
        assert_eq!(
            first,
            json!({
                "schemaVersion": 1, "catalogItemId": "cat_1", "productId": "prd_1", "estimateVersion": "1",
                "window": { "startedAt": "2026-09-02T12:00:00.000Z", "endedAt": "2026-12-01T12:00:00.000Z" },
                "amount": "10.85", "currencyCode": "usd",
                "band": { "lowAmount": "10.00", "highAmount": "12.61" }, "confidence": "low",
                "estimatedAt": "2026-12-01T12:00:00.000Z", "freshUntil": "2026-12-03T12:00:00.000Z",
                "disclosure": "account", "previousAmount": null,
                "inputs": { "platformVerifiedTradeCount": 1, "platformTradeCount": 1, "externalCompCount": 1 },
            })
        );
        let later = NOW + 12 * HOUR_MS - 1;
        assert_eq!(published(later, &launch, Some(&first)), Decision::Unchanged);
        let Decision::Publish(next) = published(later + 1, &launch, Some(&first)) else {
            panic!("the next day publishes");
        };
        assert_eq!(
            (&next["estimateVersion"], &next["previousAmount"]),
            (&json!("2"), &json!("10.85"))
        );
        for policy in [
            Policy {
                fresh_for_hours: 47,
                ..launch.clone()
            },
            Policy {
                lookback_days: 89,
                ..launch.clone()
            },
        ] {
            assert!(matches!(
                published(later, &policy, Some(&first)),
                Decision::Publish(_)
            ));
        }
        for (path, other) in [
            ("/amount", json!("10.86")),
            ("/band/lowAmount", json!("9.99")),
            ("/band/highAmount", json!(null)),
            ("/confidence", json!("high")),
            ("/currencyCode", json!("eur")),
            ("/inputs/externalCompCount", json!(2)),
            ("/window/startedAt", json!(null)),
        ] {
            let mut stored = first.clone();
            *stored.pointer_mut(path).unwrap() = other;
            assert!(
                matches!(
                    published(later, &launch, Some(&stored)),
                    Decision::Publish(_)
                ),
                "{path}"
            );
        }
        for (item, product) in [(" ", "prd_1"), ("cat_1", "\u{feff}")] {
            assert_eq!(
                decide(item, product, &three(), &launch, NOW, None),
                Decision::Refused
            );
        }
        let Decision::Publish(trimmed) = decide(" cat_1", "prd_1 ", &three(), &launch, NOW, None)
        else {
            panic!("not published");
        };
        assert_eq!(trimmed, first);
    }
}

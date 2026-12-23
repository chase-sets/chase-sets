use super::*;

const ROLLUPS_TS: &str = include_str!("../../rollup-maintenance.ts");
const QUEUE_TS: &str =
    include_str!("../../../../market-trades/read-model/rollup-rederive-queue.ts");
const REVISION_TS: &str = include_str!("../../stat-hygiene-policy-revision.ts");
const HYGIENE_TS: &str = include_str!("../../../../market-trades/domain/stat-hygiene-policy.ts");
const PATCHES_TS: &str = include_str!("../../realtime-patches.ts");
const TOPICS_TS: &str = include_str!("../../realtime-topics.ts");
const READS_TS: &str = include_str!("../../queries.ts");
const RUNTIME_TS: &str = include_str!("../../../api/runtime.ts");
const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const POLICY_TS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const RESOLVER_TS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");

fn product(name: &str) -> Product {
    Product {
        catalog_item: format!("cat_{name}"),
        product: format!("prod_{name}"),
    }
}

fn day(name: &str, day: &str) -> ProductDay {
    ProductDay {
        product: product(name),
        day: day.into(),
    }
}

fn hygiene(edit: impl Fn(&mut Value)) -> Option<Hygiene> {
    let mut value = json!({
        "minimumTradeSample": 3, "lookbackDays": { "short": 30, "long": 90 },
        "outlierTrimPercentile": 5, "rollupCloserTrailingWindowDays": 3,
    });
    edit(&mut value);
    Hygiene::decode(&value)
}

#[test]
fn a_policy_of_whole_numbers_in_bounds_decodes() {
    assert_eq!(hygiene(|_| {}), Some(Hygiene::LAUNCH));
    let same = hygiene(|value| {
        value["minimumTradeSample"] = json!(3.0);
        value["more"] = json!("kept out");
    });
    assert_eq!(same, Some(Hygiene::LAUNCH));
    for (field, bounds) in [
        ("minimumTradeSample", [1, 50]),
        ("outlierTrimPercentile", [0, 25]),
        ("rollupCloserTrailingWindowDays", [1, 30]),
    ] {
        for at in bounds {
            assert!(hygiene(|value| value[field] = json!(at)).is_some());
        }
        for refused in [json!(bounds[0] - 1), json!(bounds[1] + 1), json!(1.5)] {
            assert!(hygiene(|value| value[field] = refused.clone()).is_none());
        }
        // `Number()` reads these. Pricing's documents hold numbers.
        for refused in [json!("3"), json!(true), Value::Null] {
            assert!(hygiene(|value| value[field] = refused.clone()).is_none());
        }
    }
    for (lookback, accepted) in [
        (json!({ "short": 1, "long": 1 }), true),
        (json!({ "short": 365, "long": 365 }), true),
        (json!({ "short": 31, "long": 30 }), false),
        (json!({ "short": 0, "long": 30 }), false),
        (json!({ "short": 30, "long": 366 }), false),
        (json!([30, 90]), false),
        (Value::Null, false),
    ] {
        let decoded = hygiene(|value| value["lookbackDays"] = lookback.clone());
        assert_eq!(decoded.is_some(), accepted, "{lookback}");
    }
    for refused in [json!([]), json!("policy"), Value::Null] {
        assert_eq!(Hygiene::decode(&refused), None);
    }
}

#[test]
fn only_the_built_in_revisions_have_a_built_in_trim() {
    assert_eq!(built_in_trim(LEGACY_REVISION), Some(0));
    assert_eq!(built_in_trim(COMPILED_REVISION), Some(5));
    assert_eq!(built_in_trim("evt_1"), None);
    for revision in [LEGACY_REVISION, COMPILED_REVISION] {
        assert!(REVISION_TS.contains(&format!("\"{revision}\"")));
    }
}

#[test]
fn a_queued_day_is_acknowledged_as_soon_as_what_depends_on_it_has_run() {
    let refresh = |name: &str, traded| Step::Refresh {
        product: product(name),
        traded,
    };
    let steps = steps(
        vec![
            (day("a", "2026-01-01"), 4),
            (day("a", "2026-01-02"), 1),
            (day("b", "2026-01-01"), 2),
        ],
        vec![
            day("c", "2026-06-02"),
            day("a", "2026-06-01"),
            day("b", "2026-01-01"),
            day("d", "2026-06-02"),
        ],
        vec![product("e"), product("a"), product("c"), product("e")],
    );
    let expected = [
        Step::Rollup(day("a", "2026-01-01")),
        Step::Platform("2026-01-01".into()),
        refresh("a", true),
        Step::Acknowledge(day("a", "2026-01-01"), 4),
        Step::Rollup(day("a", "2026-01-02")),
        Step::Platform("2026-01-02".into()),
        Step::Acknowledge(day("a", "2026-01-02"), 1),
        Step::Rollup(day("b", "2026-01-01")),
        refresh("b", true),
        Step::Acknowledge(day("b", "2026-01-01"), 2),
        // The window's days and the products take turns.
        Step::Rollup(day("c", "2026-06-02")),
        refresh("e", false),
        Step::Rollup(day("a", "2026-06-01")),
        // Published for the trades of the trailing window. `d` has some too and
        // is not among the products the pass read.
        refresh("c", true),
        Step::Rollup(day("d", "2026-06-02")),
        Step::Platform("2026-06-02".into()),
        Step::Platform("2026-06-01".into()),
    ];
    assert_eq!(steps, expected);
    assert_eq!(super::steps(vec![], vec![], vec![]), []);
}

#[test]
fn an_aggregate_gates_its_medians_and_rounds_its_rate_as_javascript_does() {
    let window = |currency: &str, trades, volume| Window {
        currency: currency.into(),
        median: Some("10.50".into()),
        volume,
        trades,
    };
    let last = |currency: &str| {
        let row = json!({
            "currency_code": currency, "last_sold_at": "2026-01-01T00:00:00.000Z",
            "last_sold_price_amount": "11.00",
        });
        row.as_object().unwrap().clone()
    };
    let (short, long) = (
        [window("USD", 2, 2)],
        [window("EUR", 9, 9), window("USD", 3, 7)],
    );
    assert_eq!(
        aggregate(last("USD"), &short, &long, 1, 3),
        json!({
            "currency_code": "USD", "last_sold_at": "2026-01-01T00:00:00.000Z",
            "last_sold_price_amount": "11.00",
            "median_price_30d": null, "volume_30d": 2, "trade_count_30d": 2,
            "median_price_90d": "10.50", "volume_90d": 7, "trade_count_90d": 3,
            "sell_through_rate": "0.6667",
        })
    );
    let rate = |volume, listed| {
        let short = [window("USD", 1, volume)];
        aggregate(last("USD"), &short, &[], listed, 1)["sell_through_rate"].clone()
    };
    assert_eq!(rate(1, 31), json!("0.0313"));
    // The nearest double is below the tie. The exact quotient would round up.
    assert_eq!(rate(3, 19997), json!("0.0001"));
    assert_eq!(rate(0, 4), json!("0.0000"));
    let unsold = aggregate(last("USD"), &[], &[], 0, 1);
    assert_eq!(unsold["sell_through_rate"], Value::Null);
    assert_eq!(unsold["volume_90d"], json!(0));
}

#[test]
fn a_patch_names_its_product_and_its_item_topic() {
    let topics = ["item:cat_a".to_owned()];
    let aggregates = json!([{ "currencyCode": "USD" }]);
    assert_eq!(
        patch(&product("a"), &topics, aggregates.clone(), Value::Null),
        json!({
            "kind": "projection.patch",
            "context": "pricing",
            "projection": "pricing-market-rollups-closer",
            "topics": ["item:cat_a"],
            "changes": [{
                "op": "summary", "entity": "pricing.productMarketStats", "id": "cat_a:prod_a",
                "value": { "aggregates": aggregates, "marketState": null },
            }],
        })
    );
}

/// The statements that differ from the incumbent's only in how they bind.
#[cfg(feature = "native-postgres")]
#[test]
fn the_shared_statements_are_the_incumbent_text() {
    use postgres::{ACKNOWLEDGE, LAST_SOLD, LISTED, ON_SALE, RECENT, WINDOW};
    let bound = |sql: &str| {
        sql.replace("::text::timestamptz", "")
            .replace("::text::date", "")
            .replace("$4::integer::", "$4::")
            .replace("unit_price_amount::text AS", "unit_price_amount AS")
            .replace("::text AS median_price_amount", " AS median_price_amount")
    };
    for (source, sql) in [
        (ROLLUPS_TS, RECENT),
        (ROLLUPS_TS, LISTED),
        (ROLLUPS_TS, LAST_SOLD),
        (ROLLUPS_TS, WINDOW),
        (ROLLUPS_TS, ON_SALE),
        (QUEUE_TS, ACKNOWLEDGE),
    ] {
        let (source, sql) = (source.replace('\r', ""), bound(sql));
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
}

/// The incumbent's text this port was written from. A change there changes what
/// the job writes, so port it before moving its pin.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            ROLLUPS_TS,
            "const DEFAULT_CLOSER_LIMIT",
            "\n}\n\nfunction tupleKey(",
            0x5bb6_db0d_912e_e65a,
        ),
        (
            ROLLUPS_TS,
            "function tupleKey(",
            "\nfunction utcDateString(",
            0x277f_9177_118d_e16d,
        ),
        (
            ROLLUPS_TS,
            "async function listRecentTradeDayTuples(",
            "\n}\n",
            0x19fe_a4d4_c25d_2457,
        ),
        (
            ROLLUPS_TS,
            "async function listActiveOrTradedProductTuples(",
            "\n}\n",
            0xb1e4_05c4_e5f2_ba26,
        ),
        (
            ROLLUPS_TS,
            "export async function recomputeDailyProductRollup(",
            "\n}\n",
            0xbbe6_3bf0_c799_b549,
        ),
        (
            ROLLUPS_TS,
            "export async function recomputeMarketStateSnapshot(",
            "\n}\n",
            0xfd13_1732_2aa0_3587,
        ),
        (
            ROLLUPS_TS,
            "async function queryTradeWindowStats(",
            "\n}\n",
            0x86a5_4bc6_4de2_e36c,
        ),
        (
            ROLLUPS_TS,
            "export async function recomputeProductMarketAggregate(",
            "\n}\n",
            0xa839_8e1d_a259_8cd5,
        ),
        (
            ROLLUPS_TS,
            "export async function recomputePlatformDailyRollup(",
            "\n}\n",
            0xeabe_7b55_e6ad_6ce0,
        ),
        (
            QUEUE_TS,
            "export async function listQueuedTradeRollupRederives(",
            "\n}\n",
            0x25c9_f41e_e25e_29da,
        ),
        (
            QUEUE_TS,
            "export async function acknowledgeTradeRollupRederive(",
            "\n}\n",
            0x10f9_9b1a_e4ab_76e8,
        ),
        (
            REVISION_TS,
            "export const MARKET_STAT_HYGIENE_LEGACY_UNTRIMMED_REVISION_ID",
            "\nexport type MarketStatHygienePolicyRevision",
            0x0e0b_3bd0_1ae8_242a,
        ),
        (
            REVISION_TS,
            "export async function resolveMarketStatHygienePolicyRevisionForPeriod(",
            "\n}\n",
            0x6be5_fce2_29ed_ef1e,
        ),
        (
            REVISION_TS,
            "export async function loadMarketStatHygienePolicyRevision(",
            "\n}\n",
            0x2801_df1b_acc6_a95f,
        ),
        (
            HYGIENE_TS,
            "export const MARKET_STAT_HYGIENE_LAUNCH_POLICY_VALUE",
            "\nexport const marketStatHygienePolicy:",
            0x13e6_271a_0c89_2bb6,
        ),
        (
            PATCHES_TS,
            "const PRICING_MARKET_ROLLUPS_PROJECTION",
            "\n/**",
            0x4735_08f5_bb4f_f153,
        ),
        (
            PATCHES_TS,
            "export function createPricingProductMarketStatsPatch(",
            "\n}\n",
            0x7e03_a2c7_2e14_9337,
        ),
        (
            TOPICS_TS,
            "export const pricingRealtimeTopics",
            "\n} as const;\n",
            0xc518_7a2b_21ae_94f6,
        ),
        (
            READS_TS,
            "export async function getLatestMarketStateSnapshot(",
            "\nexport type ProductMarketAggregate",
            0x429b_2c18_9f02_0d34,
        ),
        (
            READS_TS,
            "export async function getProductMarketAggregate(",
            "\n}\n",
            0x8d6a_139c_70b3_c98c,
        ),
        (
            READS_TS,
            "export async function getProductMarketStatsSnapshot(",
            "\n}\n",
            0xfe39_0c21_796d_17de,
        ),
        (
            RUNTIME_TS,
            "  async function resolveStatHygienePolicy(",
            "\n  }\n",
            0xfc11_21b7_e161_2c39,
        ),
        (
            RUNTIME_TS,
            "    runDailyRollupCloser: async",
            "\n",
            0x5d88_29e6_8dd4_a2ec,
        ),
        (
            JOBS_TS,
            "        \"pricing.market-rollups-closer\",",
            "\n      ),\n",
            0xdc4f_550e_29c8_1908,
        ),
        (
            POLICY_TS,
            "export async function listActivePolicyDocuments(",
            "\n}\n",
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            POLICY_TS,
            "function timestampToIso(",
            "\n}\n",
            0xfb08_6691_7f05_b37d,
        ),
        (
            RESOLVER_TS,
            "export function pickEffectiveCandidate<",
            "\n}\n",
            0xd1a5_7d83_b724_5c94,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

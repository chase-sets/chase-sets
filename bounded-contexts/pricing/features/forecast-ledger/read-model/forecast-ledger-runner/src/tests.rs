use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const PROJECTION_LENGTH: usize = 1175;
const PROJECTION_FNV: u64 = 0xb7c8_5a91_9435_b717;
const LEDGER_LENGTH: usize = 3313;
const LEDGER_FNV: u64 = 0xd000_9299_2f87_eb88;
const INSERT_LENGTH: usize = 2002;
const INSERT_FNV: u64 = 0x83ed_cc8e_4603_d359;

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.repricing-policy-pol_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn evaluation(listings: Value) -> Value {
    json!({
        "evaluationId": "ev_1",
        "sellerAccountId": "acc_1",
        "catalogItemId": "ci_1",
        "productId": "p_1",
        "evaluatedAt": AT,
        "listings": listings,
    })
}

fn write(listings: Value) -> Statement {
    match plan(&fact(EVALUATED, evaluation(listings))) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn outcome(listings: Value) -> Result<Option<Statement>, Stop> {
    plan(&fact(EVALUATED, evaluation(listings)))
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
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

/// Pricing declares a replay-only group over the one table, with no
/// revision of its own; its handler set is the forecast ledger module's own.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "pricing-forecast-ledger-projection",
        handlers: buildForecastLedgerProjectionHandlers(deps.pool),
      }),"#
    ));
}

/// The statement is the incumbent's text. The handler, the entry derivation
/// and the insert function are pinned whole, so a change to any of them fails
/// until the port is revisited.
#[test]
fn the_statement_and_derivation_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    let ledger = include_str!("../../../domain/ledger.ts").replace("\r\n", "\n");
    let queries = include_str!("../../queries.ts").replace("\r\n", "\n");
    let start = queries
        .find("export async function insertForecastLedgerEntries")
        .unwrap();
    let end = start + queries[start..].find("\n}\n").unwrap() + 3;
    let insert = &queries[start..end];
    assert_eq!(insert.matches(&format!("`{INSERT_SQL}`,")).count(), 1);
    assert_eq!(
        [
            (projection.len(), fnv(&projection)),
            (ledger.len(), fnv(&ledger)),
            (insert.len(), fnv(insert)),
        ],
        [
            (PROJECTION_LENGTH, PROJECTION_FNV),
            (LEDGER_LENGTH, LEDGER_FNV),
            (INSERT_LENGTH, INSERT_FNV),
        ],
        "the forecast ledger handler changed: revisit the port"
    );
}

#[test]
fn another_type_or_a_non_object_payload_is_not_written() {
    assert_eq!(
        plan(&fact("pricing.repricing-policy.created", json!({}))),
        Ok(None)
    );
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(plan(&fact(EVALUATED, payload)), Err(Stop::Data));
    }
}

#[test]
fn an_emitted_price_and_a_shadow_become_entries() {
    let statement = write(json!([{
        "listingId": "lst_1",
        "quantity": 3,
        "outcome": "changed",
        "skipReason": null,
        "targetPriceAmount": "12.50",
        "anchor": { "goal": { "goalId": "g_1", "goalVersion": 2, "curveVersion": 7 } },
        "forecasts": { "sell-through": { "days": 14, "p": 0.25 } },
        "shadow": [
            {
                "goalId": "g_2", "goalVersion": 1, "curveVersion": null, "anchorIndex": 0,
                "skipped": null, "targetPriceAmount": "11.00"
            },
            { "goalId": "g_3", "goalVersion": 1, "anchorIndex": 1, "skipped": "no-anchor",
              "targetPriceAmount": null }
        ],
    }]));
    assert_eq!(statement.sql, INSERT_SQL);
    assert_eq!(
        statement.values,
        vec![
            s(r#"{"ev_1:lst_1:incumbent:g_1@2","ev_1:lst_1:shadow:g_2@1:0"}"#),
            s("9"),
            s(r#"{"ev_1","ev_1"}"#),
            s(r#"{"acc_1","acc_1"}"#),
            s(r#"{"ci_1","ci_1"}"#),
            s(r#"{"p_1","p_1"}"#),
            s(r#"{"lst_1","lst_1"}"#),
            s(r#"{"incumbent","shadow"}"#),
            s(r#"{"g_1","g_2"}"#),
            s(r#"{"2","1"}"#),
            s(r#"{"7",NULL}"#),
            s(r#"{"12.50","11.00"}"#),
            s(r#"{"3","3"}"#),
            s(r#"{"2026-12-01T00:00:00.000Z","2026-12-01T00:00:00.000Z"}"#),
            s(r#"{"{\"sell-through\":{\"days\":14,\"p\":0.25}}","{}"}"#),
        ]
    );
}

#[test]
fn only_a_changed_or_within_tolerance_price_with_a_goal_counts() {
    let goal = json!({ "goal": { "goalId": "g_1", "goalVersion": 1 } });
    let trace = |outcome: Value, skip: Value, target: Value, anchor: Value| {
        json!({
            "listingId": "lst_1",
            "outcome": outcome,
            "skipReason": skip,
            "targetPriceAmount": target,
            "anchor": anchor,
        })
    };
    let within = write(json!([trace(
        json!("skipped"),
        json!("within-tolerance"),
        json!("1.00"),
        goal.clone()
    )]));
    assert_eq!(within.values[0], s(r#"{"ev_1:lst_1:incumbent:g_1@1"}"#));
    for listing in [
        trace(
            json!("skipped"),
            json!("halted"),
            json!("1.00"),
            goal.clone(),
        ),
        trace(
            json!("notify-only"),
            json!(null),
            json!("1.00"),
            goal.clone(),
        ),
        trace(json!("changed"), json!(null), json!(null), goal.clone()),
        trace(json!("changed"), json!(null), json!("1.00"), json!(null)),
        trace(
            json!("changed"),
            json!(null),
            json!("1.00"),
            json!({ "goal": null }),
        ),
        trace(
            json!("changed"),
            json!(null),
            json!("1.00"),
            json!({ "goal": 0 }),
        ),
        trace(
            json!("changed"),
            json!(null),
            json!("1.00"),
            json!({ "goal": "" }),
        ),
        trace(json!("changed"), json!(null), json!("1.00"), json!("goal")),
        json!("lst_1"),
        json!(7),
        json!([]),
    ] {
        assert_eq!(outcome(json!([listing])), Ok(None), "{listing}");
    }
    assert_eq!(outcome(json!([])), Ok(None));
}

/// `undefined !== null`, so a price without a target binds NULL and
/// PostgreSQL refuses it on both sides; a truthy goal that is not an object
/// reads undefined members.
#[test]
fn absent_members_render_as_javascript_does() {
    let statement = write(json!([{
        "outcome": "changed",
        "anchor": { "goal": true },
        "shadow": [{ "skipped": null, "goalId": null, "anchorIndex": null }],
    }]));
    assert_eq!(
        statement.values[0],
        s(r#"{"ev_1::incumbent:undefined@undefined","ev_1::shadow:null@undefined:"}"#)
    );
    assert_eq!(statement.values[6], s("{NULL,NULL}"));
    assert_eq!(statement.values[8], s("{NULL,NULL}"));
    assert_eq!(statement.values[11], s("{NULL,NULL}"));
    assert_eq!(statement.values[12], s("{NULL,NULL}"));
    assert_eq!(statement.values[14], s(r#"{"{}","{}"}"#));
}

#[test]
fn numbers_booleans_and_quotes_are_rendered_and_escaped() {
    let statement = write(json!([{
        "listingId": "a\"b\\c",
        "quantity": 1e21,
        "outcome": "changed",
        "targetPriceAmount": 3.10,
        "anchor": { "goal": { "goalId": true, "goalVersion": 2.0, "curveVersion": -0.0 } },
        "forecasts": null,
        "shadow": null,
    }]));
    assert_eq!(
        statement.values[0],
        s(r#"{"ev_1:a\"b\\c:incumbent:true@2"}"#)
    );
    assert_eq!(statement.values[6], s(r#"{"a\"b\\c"}"#));
    assert_eq!(statement.values[8], s(r#"{"true"}"#));
    assert_eq!(statement.values[9], s(r#"{"2"}"#));
    assert_eq!(statement.values[10], s(r#"{"0"}"#));
    assert_eq!(statement.values[11], s(r#"{"3.1"}"#));
    assert_eq!(statement.values[12], s(r#"{"1e+21"}"#));
    assert_eq!(statement.values[14], s(r#"{"{}"}"#));
}

#[test]
fn a_throw_in_the_derivation_quarantines() {
    let mut payload = evaluation(json!([]));
    payload.as_object_mut().unwrap().remove("listings");
    assert_eq!(
        plan(&fact(EVALUATED, payload)),
        Err(Stop::Poison("listings"))
    );
    for listings in [json!(null), json!("x"), json!({ "flatMap": 1 }), json!(3)] {
        assert_eq!(outcome(listings), Err(Stop::Poison("listings")));
    }
    assert_eq!(outcome(json!([null])), Err(Stop::Poison("listing")));
    for shadow in [json!("x"), json!(0), json!(false), json!({})] {
        assert_eq!(
            outcome(json!([{ "shadow": shadow }])),
            Err(Stop::Poison("shadow"))
        );
    }
    assert_eq!(
        outcome(json!([{ "shadow": [null] }])),
        Err(Stop::Poison("shadow"))
    );
    // A shadow that is not an object, or not skipped exactly by null, is passed over.
    assert_eq!(
        outcome(json!([{ "shadow": [1, "x", [], { "targetPriceAmount": "1" }] }])),
        Ok(None)
    );
}

/// An object or array rendered into an entry id or bound as a column element
/// stalls, but a throw anywhere in the evaluation still quarantines it.
#[test]
fn rendered_objects_stall_unless_the_evaluation_throws() {
    let priced = |goal: Value| json!({ "listingId": "lst_1", "outcome": "changed", "targetPriceAmount": "1", "anchor": { "goal": goal } });
    assert_eq!(
        outcome(json!([priced(
            json!({ "goalId": { "a": 1 }, "goalVersion": 1 })
        )])),
        Err(Stop::StringOf("goalId"))
    );
    assert_eq!(
        outcome(json!([priced(
            json!({ "goalId": "g", "goalVersion": [1] })
        )])),
        Err(Stop::StringOf("goalVersion"))
    );
    assert_eq!(
        outcome(json!([
            priced(json!({ "goalId": { "a": 1 } })),
            { "shadow": "x" }
        ])),
        Err(Stop::Poison("shadow"))
    );
    assert_eq!(
        outcome(json!([priced(
            json!({ "goalId": "g", "curveVersion": { "v": 1 } })
        )])),
        Err(Stop::ArrayBind("curveVersion"))
    );
    assert_eq!(
        outcome(json!([priced(json!({ "goalId": "g" })), { "shadow": [null] }])),
        Err(Stop::Poison("shadow"))
    );
    let mut payload = evaluation(json!([priced(json!({ "goalId": "g" }))]));
    payload["sellerAccountId"] = json!(["acc"]);
    assert_eq!(
        plan(&fact(EVALUATED, payload.clone())),
        Err(Stop::ArrayBind("sellerAccountId"))
    );
    payload["evaluationId"] = json!({});
    assert_eq!(
        plan(&fact(EVALUATED, payload)),
        Err(Stop::StringOf("evaluationId"))
    );
}

#[cfg(feature = "native-postgres")]
mod grading {
    use super::*;
    use crate::postgres::forecast_grading::*;
    use crate::postgres::grade::*;
    use crate::postgres::grade::{Entry, forecasts};
    use chase_sets_projection_runner::postgres::job::Job;

    const RUNTIME: &str = include_str!("../../../api/runtime.ts");
    const POLICY_SOURCE: &str = include_str!("../../../domain/policy.ts");

    /// A statement without the casts that give this port's binds their types.
    fn bare(sql: &str) -> String {
        let flat: Vec<&str> = sql.split_whitespace().collect();
        [
            "::text::date",
            "::text::timestamptz",
            "::text::jsonb",
            "::date",
            "::timestamptz",
            "::jsonb",
        ]
        .iter()
        .fold(flat.join(" "), |sql, cast| sql.replace(cast, ""))
    }

    /// The text of `source` from `start` through the first `end` after it.
    fn part<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
        let from = source.find(start).unwrap();
        let length = source[from..].find(end).unwrap() + end.len();
        &source[from..from + length]
    }

    #[test]
    fn the_statements_are_the_incumbents() {
        let queries = include_str!("../../queries.ts");
        let shared = |name: &str| {
            let start = format!("const {name} = `");
            part(queries, &start, "`;")
                .trim_start_matches(&start)
                .trim_end_matches("`;")
                .to_owned()
        };
        let source = queries
            .replace("${scopeListingsSql}", &shared("scopeListingsSql"))
            .replace("${realizedSalesSql}", &shared("realizedSalesSql"));
        let source = bare(&source);
        for sql in [
            SCOPES, INPUT, TOUCH, VERSION, ENTRIES, SALES, STOCK, CLEAR, GRADE, RECORD,
        ] {
            assert!(source.contains(&format!("`{}`", bare(sql))), "{sql}");
        }
        assert!(RUNTIME.contains(&format!("\"{LOCK}\"")));
    }

    #[test]
    fn the_pass_and_the_arithmetic_are_the_ones_ported() {
        let lf = |text: &str| text.replace("\r\n", "\n");
        let runtime = lf(RUNTIME);
        let pinned = [
            lf(include_str!("../../../domain/grading.ts")),
            lf(include_str!("../../../domain/cohort.ts")),
            lf(include_str!("../../../domain/grade-ledger.ts")),
            lf(POLICY_SOURCE),
            part(&runtime, "  const runForecastGrading = async", "\n  };\n").to_owned(),
            part(&runtime, "async function appendForecastGraded", "\n}\n").to_owned(),
        ];
        assert_eq!(
            pinned.map(|text| (text.len(), fnv(&text))),
            [
                (2582, 0x54b0_058e_dee2_0938),
                (3040, 0x95b6_33d0_0cf5_b050),
                (3447, 0xfd4c_a026_3f66_f808),
                (3571, 0xbf1b_333e_74ab_112f),
                (2687, 0x789a_dd72_955c_24a5),
                (819, 0xb735_c62a_a9aa_03ed),
            ],
            "forecast grading changed: revisit the port"
        );
    }

    #[test]
    fn the_job_its_policy_and_its_fact_carry_the_incumbents_names() {
        let jobs = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(jobs.contains(&format!("\"{}\"", ForecastGrading::SCHEDULE.name)));
        assert!(ForecastGrading::SCHEDULE.valid());
        assert!(POLICY_SOURCE.contains(&format!("policyKey: \"{POLICY_KEY}\"")));
        assert!(RUNTIME.contains(&format!("\"{LOCK_KEY}\"")));
        assert!(RUNTIME.contains(&format!("streamId: `{STREAM}${{createHash(\"sha256\")")));
        let fact = include_str!("../../../domain/fact.ts");
        assert!(fact.contains(&format!("forecastGradedEventType = \"{GRADED}\"")));
        for actor in [
            "tenantId: \"tnt_identity\"",
            "performedByUserId: \"usr_pricing_system\"",
            "forAccountId: \"acc_pricing_system\"",
        ] {
            assert!(RUNTIME.contains(actor), "{actor}");
        }
    }

    fn rules(value: Value) -> Option<Rules> {
        Rules::decode(&value)
    }

    #[test]
    fn a_policy_decodes_as_the_incumbents_does() {
        let launch = rules(json!({})).unwrap();
        assert_eq!(launch.horizons_days, [14, 21, 28]);
        assert_eq!(launch.grace_days, 2);
        assert_eq!(launch.version(), "grading-v1;grace=2;horizons=14,21,28");
        assert_eq!(launch.window_ms(), 56 * DAY_MS);
        let chosen = rules(json!({
            "horizonsDays": [1.0, 90],
            "graceDays": 0,
            "adoptedForecastKind": "buyer-choice2",
            "adoptionHorizonDays": 90,
            "gradeDisclosureMinimumCount": 9_007_199_254_740_991_i64,
        }));
        assert_eq!(
            chosen.unwrap().version(),
            "grading-v1;grace=0;horizons=1,90"
        );
        for refused in [
            json!(null),
            json!([]),
            json!("x"),
            json!({ "other": 1 }),
            json!({ "horizonsDays": null }),
            json!({ "horizonsDays": [] }),
            json!({ "horizonsDays": [0, 21] }),
            json!({ "horizonsDays": [21, 91] }),
            json!({ "horizonsDays": [21, 21] }),
            json!({ "horizonsDays": [28, 21] }),
            json!({ "horizonsDays": [14.5, 21] }),
            json!({ "horizonsDays": ["14", 21] }),
            json!({ "graceDays": -1 }),
            json!({ "graceDays": 14 }),
            json!({ "graceDays": 1.5 }),
            json!({ "graceDays": null }),
            json!({ "adoptedForecastKind": "" }),
            json!({ "adoptedForecastKind": "Curve" }),
            json!({ "adoptedForecastKind": "2curve" }),
            json!({ "adoptedForecastKind": "curve\n" }),
            json!({ "adoptedForecastKind": 1 }),
            json!({ "adoptionHorizonDays": 20 }),
            json!({ "adoptionHorizonDays": "21" }),
            json!({ "gradeDisclosureMinimumCount": 0 }),
            json!({ "gradeDisclosureMinimumCount": 1.5 }),
            json!({ "gradeDisclosureMinimumCount": 9_007_199_254_740_992_i64 }),
        ] {
            assert_eq!(rules(refused.clone()), None, "{refused}");
        }
    }

    #[test]
    fn a_pass_grades_the_cohorts_that_closed_at_midnight() {
        let pass = Pass::new("2026-12-23T00:00:00.000Z".into(), rules(json!({})).unwrap());
        assert_eq!(
            pass.unwrap().lock("g_1", 2, "shadow"),
            r#"["pricing:forecast-grading","g_1",2,"shadow","2026-12-23"]"#
        );
        let pass = Pass::new("2026-12-22T23:59:59.999Z".into(), rules(json!({})).unwrap());
        assert!(
            pass.unwrap()
                .lock("g_1", 2, "shadow")
                .contains("2026-12-22")
        );
        assert!(Pass::new("soon".into(), rules(json!({})).unwrap()).is_none());
    }

    #[test]
    fn a_forecast_needs_its_model_and_may_lack_its_days() {
        assert_eq!(forecasts(&json!({})), Some(Vec::new()));
        assert_eq!(
            forecasts(&json!({ "curve": { "medianSellDays": 10, "model": "m", "more": 1 } })),
            Some(vec![Forecast {
                kind: "curve".into(),
                model: "m".into(),
                days: 10.0,
            }])
        );
        for no_days in [
            json!({ "curve": { "model": "m" } }),
            json!({ "curve": { "medianSellDays": null, "model": "m" } }),
        ] {
            assert_eq!(forecasts(&no_days).unwrap()[0].days, 0.0, "{no_days}");
        }
        for refused in [
            json!(null),
            json!([]),
            json!({ "curve": null }),
            json!({ "curve": 10 }),
            json!({ "curve": { "medianSellDays": 10 } }),
            json!({ "curve": { "medianSellDays": 10, "model": 1 } }),
            json!({ "curve": { "medianSellDays": "10", "model": "m" } }),
        ] {
            assert_eq!(forecasts(&refused), None, "{refused}");
        }
    }

    fn near(found: &Value, expected: &Value) -> bool {
        (found.as_f64().unwrap() - expected.as_f64().unwrap()).abs() < 5e-13
    }

    /// The parity app's recorded cohorts, as the incumbent's own tests read
    /// them: a drop in quantity between two pricings is the sale it stood for.
    #[test]
    fn the_apps_recorded_cohorts_and_grades_are_reproduced() {
        let oracle: Value = serde_json::from_str(include_str!(
            "../../../tests/fixtures/app-recorded-forecast-grading-oracle.json"
        ))
        .unwrap();
        let oracle = &oracle["cohort"];
        let list = |value: &Value| value.as_array().unwrap().clone();
        let listing = |sku: &Value| format!("lst_sku_{sku}");
        let entries: Vec<Entry> = list(&oracle["records"])
            .iter()
            .map(|record| Entry {
                listing: listing(&record["sku"]),
                priced_at: (record["day"].as_f64().unwrap() * DAY_MS as f64) as i64,
                quantity: Some(record["quantity"].as_i64().unwrap() as i32),
                forecasts: record["forecasts"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .map(|(kind, days)| Forecast {
                        kind: kind.clone(),
                        model: "app".into(),
                        days: days.as_f64().unwrap(),
                    })
                    .collect(),
            })
            .collect();
        let mut outcomes = Outcomes {
            in_stock: list(&oracle["inStockSkus"]).iter().map(listing).collect(),
            ..Outcomes::default()
        };
        for pair in entries.windows(2) {
            if pair[0].listing == pair[1].listing && pair[1].quantity < pair[0].quantity {
                let sales = outcomes.sales.entry(pair[1].listing.clone());
                sales.or_default().push(pair[1].priced_at);
            }
        }
        let window: Vec<&Entry> = entries.iter().collect();
        let mut graded = 0;
        for recorded in list(&oracle["cohorts"]) {
            let horizon_days = recorded["horizonDays"].as_i64().unwrap();
            for name in ["curve", "choice"] {
                // The app's cohort needs every forecast under test.
                let days = |entry: &Entry| {
                    let of = |kind: &str| {
                        let mut named = entry.forecasts.iter().filter(|f| f.kind == kind);
                        named.next().map(|f| f.days).filter(|days| *days > 0.0)
                    };
                    of("curve").and(of("choice")).and(of(name))
                };
                let members = cohort(&window, days, &outcomes, horizon_days, 2);
                let found: Vec<_> = members
                    .iter()
                    .map(|member| (member.listing.clone(), member.sold))
                    .collect();
                let expected: Vec<_> = list(&recorded["members"])
                    .iter()
                    .map(|member| (listing(&member["sku"]), member["sold"].as_bool().unwrap()))
                    .collect();
                assert_eq!(found, expected, "{name} at {horizon_days}");

                let grade = grade(&members, horizon_days).unwrap();
                let expected = &recorded["grades"][name];
                assert_eq!(grade["count"], expected["count"]);
                for share in ["soldShare", "expectedShare", "brier"] {
                    assert!(near(&grade[share], &expected[share]), "{share}");
                }
                let sold = expected["soldShare"].as_f64().unwrap();
                assert!(near(&grade["baseRateBrier"], &json!(sold * (1.0 - sold))));
                let (found, expected) = (list(&grade["deciles"]), list(&expected["deciles"]));
                assert_eq!(found.len(), expected.len());
                for (found, expected) in found.iter().zip(&expected) {
                    assert_eq!(found["count"], expected["count"]);
                    for share in ["medianDays", "soldShare", "expectedShare"] {
                        assert!(near(&found[share], &expected[share]), "{share}");
                    }
                }
                graded += 1;
            }
        }
        assert_eq!(graded, 6);
        assert_eq!(grade(&[], 21), None);
    }

    /// What `gradeForecast` answers for a sale within a week whose forecast was
    /// 213.9 days.
    #[test]
    fn a_grade_is_the_incumbents_to_its_last_bit() {
        let member = Member {
            listing: "lst_1".into(),
            sold: true,
            days: 213.9,
        };
        let grade = grade(&[member], 7).unwrap();
        assert_eq!(grade["expectedShare"], json!(0.022428299040517907));
        assert_eq!(grade["brier"], json!(0.9556464305168151));
    }

    /// The C libraries this crate is linked against answer some of these with
    /// another last bit than Node.
    #[test]
    fn the_c_library_computes_no_answer() {
        let source = include_str!("postgres/grade.rs");
        for call in [".powf(", ".exp(", ".ln(", ".log"] {
            assert!(!source.contains(call), "{call}");
        }
    }

    #[test]
    fn a_fact_names_its_grade_and_carries_it() {
        let graded = Graded {
            kind: "curve".into(),
            model: "builder-v1".into(),
            horizon_days: 21,
            grade: json!({ "count": 1 }),
        };
        let facts = Facts {
            goal_id: "g_1",
            goal_version: 2,
            role: "incumbent",
            closed_on: "2026-12-23",
            rules_version: "grading-v1;grace=2;horizons=14,21,28",
            input_version: "3|9|0|d41d8|x",
            graded_at: "2026-12-23T01:00:00.000Z",
        };
        // What the incumbent's createHash gives for the same names.
        assert_eq!(
            facts.stream(&graded),
            "pricing.forecast-grade-876c16560c23b90254ef3a5661980d00afff16386ee3f925e82f389e9b55b9b2"
        );
        assert_eq!(
            facts.payload(&graded),
            json!({
                "schemaVersion": 1,
                "goalId": "g_1",
                "goalVersion": 2,
                "role": "incumbent",
                "forecastKind": "curve",
                "model": "builder-v1",
                "horizonDays": 21,
                "grade": { "count": 1 },
                "closedOn": "2026-12-23",
                "rulesVersion": "grading-v1;grace=2;horizons=14,21,28",
                "inputVersion": "3|9|0|d41d8|x",
                "gradedAt": "2026-12-23T01:00:00.000Z",
            })
        );
    }
}

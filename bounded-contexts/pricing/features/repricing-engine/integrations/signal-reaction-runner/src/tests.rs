use super::policy::{Candidate, LAUNCH_COOLDOWN_MINUTES, Outcome, POLICY_KEY, resolve};
use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../context.json");
const REACTIONS: &str = include_str!("../../signal-reactions.ts");
const RUNTIME: &str = include_str!("../../../api/runtime.ts");
const POLICY: &str = include_str!("../../../domain/policy.ts");
const ROUNDS: &str = include_str!("../../../read-model/product-round-state.ts");
const JOBS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const RESOLVER: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const STREAM_ID: &str = include_str!("../../../../../../../contracts/event-core/stream-id.ts");
const ENROLLMENT: &str = include_str!(
    "../../../../../../../infrastructure/event-core-postgres/owner-predicate-enrollment.ts"
);

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.listing-lst_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-01T00:00:01.000Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn told(kind: &str, payload: Value) -> Result<Option<Signal>, Stop> {
    signal(&fact(kind, payload))
}

fn ask(listing: &str) -> Result<Option<Signal>, Stop> {
    Ok(Some(Signal {
        about: About::Listing(listing.into()),
        trigger: Trigger {
            kind: "competing-ask-changed",
            event_id: "evt_1".into(),
            version: Some(json!("4")),
            occurred_at: AT.into(),
        },
    }))
}

/// The replays are the incumbent subscriptions as Pricing's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (ASKS, &ASK_EVENT_TYPES[..], ASK_ORDER),
        (PRICES, &PRICE_EVENT_TYPES[..], PRICE_ORDER),
    ] {
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| {
                r["projectionName"] == json!(replay.projection)
                    && r["sourceContextName"] == json!(replay.source)
            })
            .collect();
        let [s] = found.as_slice() else {
            panic!("one {} runner", replay.source);
        };
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:pricing.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v1", replay.source)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("reaction"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert_eq!(s["order"], json!(order));
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut expected = events.to_vec();
        expected.sort_unstable();
        assert_eq!(handlers, expected);
    }
    const { assert!(ASK_ORDER < PRICE_ORDER) };
}

/// Pricing declares a side-effect-only group that resets by replay alone, is
/// not required during bootstrap and has no revision of its own.
#[test]
fn the_context_declares_the_group_and_its_two_reactions() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |list: &str, key: &str| -> Vec<Value> {
        manifest[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g[key] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups", "projectionName");
    let [group] = groups.as_slice() else {
        panic!("one repricing signal group");
    };
    assert_eq!(
        *group,
        json!({
            "projectionName": PROJECTION,
            "handlerKind": "reaction",
            "sourceContextNames": [ASKS.source, PRICES.source],
            "ownedTables": OWNED_TABLES,
            "sideEffectOnly": true,
            "requiredDuringBootstrap": false,
            "resetStrategy": "replay-only",
        })
    );
    assert!(named("eventSubscriptions", "projectionName").is_empty());
    let reaction = |replay: Replay, order: u32| {
        json!({
            "sourceContextName": replay.source,
            "reactionName": PROJECTION,
            "subscriptionVersion": replay.version,
            "filterToEventTypes": true,
            "eventTypes": replay.event_types,
            "order": order,
            "reactionHandlerSetNames": [PROJECTION],
        })
    };
    assert_eq!(
        named("eventReactions", "reactionName"),
        [reaction(ASKS, ASK_ORDER), reaction(PRICES, PRICE_ORDER)]
    );
    let index = include_str!("../../../../../index.ts");
    for (source, builder) in [
        ("marketplace", "buildCompetingAskRepricingReactionHandlers"),
        ("pricing", "buildMarketPriceRepricingReactionHandlers"),
    ] {
        let registered = format!(
            "          \"{source}.{PROJECTION}\": () =>\n            {builder}(services.repricingEngine),\n"
        );
        assert_eq!(index.matches(&registered).count(), 1, "{source}");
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

/// What the incumbent runs, by length and hash. A change to any of these must
/// be read against this port before its pin moves.
#[test]
fn the_incumbent_sources_are_the_ones_ported() {
    for (name, text, length, hash) in [
        ("handlers", REACTIONS, 3141, 0xae83_c295_2486_b855),
        (
            "rounds",
            between(
                ROUNDS,
                "type Product =",
                "export async function recordProductRoundDirection(",
            ),
            3611,
            0x666b_6a1b_7bc8_0a4d,
        ),
        (
            "policy value",
            between(
                POLICY,
                "export type RepricingEnginePolicyValue",
                "export const repricingEnginePolicy",
            ),
            2777,
            0xaa6f_33d1_bca3_83e6,
        ),
        (
            "job store",
            between(
                RUNTIME,
                "function evaluationJobStore(",
                "export function createRepricingEngineRuntime(",
            ),
            541,
            0x68f2_4973_40e5_e345,
        ),
        (
            "engine stores",
            between(
                RUNTIME,
                "  const jobStore = evaluationJobStore(deps.db);",
                "  const resolveSellerMarketPolicies",
            ),
            344,
            0xd6b5_f401_07df_b5ab,
        ),
        (
            "signals",
            between(
                RUNTIME,
                "  async function enqueue(payload",
                "  const enqueueDailyDriftSweep",
            ),
            1954,
            0x786b_59c5_2fc2_010b,
        ),
        (
            "system context",
            between(
                RUNTIME,
                "const REPRICING_SYSTEM_CONTEXT",
                "export type RepricingEvaluationTrigger",
            ),
            214,
            0x82d9_fad5_ec6e_3bff,
        ),
        (
            "drift sweep",
            between(
                RUNTIME,
                "  const enqueueDailyDriftSweep",
                "  const previewProductRound",
            ),
            2880,
            0xfd9f_8e91_c56f_e836,
        ),
        (
            "enqueue",
            between(
                JOBS,
                "  async function appendEvent(",
                "    claimNext: async",
            ),
            2088,
            0x6ae5_6dff_0ed1_6096,
        ),
        (
            "snapshot",
            between(
                JOBS,
                "export function toDurableJobPublicSnapshot",
                "function readJobSnapshot",
            ),
            482,
            0xa647_6c5a_9e07_499a,
        ),
        (
            "notification",
            between(
                JOBS,
                "export async function emitDurableJobWorkSignal",
                "function createDurableJobNotificationWaiter",
            ),
            351,
            0x6984_adb5_edd9_2f3b,
        ),
        (
            "resolved policy",
            between(
                RESOLVER,
                "  async function resolvePolicy<Value>(",
                "export function createFreshPolicyWindowSource",
            ),
            933,
            0xcbbe_67ed_5a2a_93eb,
        ),
        (
            "candidate",
            from(RESOLVER, "export function pickEffectiveCandidate<"),
            542,
            0x1811_7bf3_7274_a71d,
        ),
        ("stream id", STREAM_ID, 255, 0x550d_8799_6e62_3ed2),
        (
            "predicate write",
            from(
                ENROLLMENT,
                "/** Call before the physical write, using its transaction.",
            ),
            2668,
            0x83d9_ddad_9b68_f64d,
        ),
    ] {
        assert_eq!((text.len(), fnv(text)), (length, hash), "{name}");
    }
    assert!(JOBS.contains(&format!("tables.notifyChannel ?? \"{JOB_CHANNEL}\"")));
    assert!(RUNTIME.contains(&format!("REPRICING_EVALUATION_JOB_KIND = \"{JOB_KIND}\"")));
    assert!(RUNTIME.contains("return `repricing-evaluation:${eventId}`;"));
    assert!(ROUNDS.contains(&format!("ownerPredicateKey(\"{FREEZE_PREDICATE}\"")));
    assert!(POLICY.contains(&format!("policyKey: \"{POLICY_KEY}\"")));
    assert!(POLICY.contains(&format!(
        "productRoundCooldownMinutes: {LAUNCH_COOLDOWN_MINUTES},"
    )));
}

/// Both composition roots give Pricing Marketplace's pool for the terminals of
/// the requests that reserve a product's freeze, which is why the ask member
/// settles them on its source.
#[test]
fn the_terminals_are_marketplaces() {
    let roots = [
        (
            include_str!("../../../../../../../deployables/platform-worker/src/main.ts"),
            "...(pools.marketplace ? { pricingPredicateConsumerPool: pools.marketplace } : {}),",
        ),
        (
            include_str!("../../../../../../../deployables/platform-api/src/app.ts"),
            "...(marketplacePool ? { pricingPredicateConsumerPool: marketplacePool } : {}),",
        ),
    ];
    for (root, wired) in roots {
        assert_eq!(root.matches(wired).count(), 1);
        assert_eq!(root.matches("pricingPredicateConsumerPool").count(), 1);
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::{FIRST_ROUND, PRODUCT, RESERVE, drift_sweep};
    let queries = include_str!("../../../read-model/queries.ts");
    let documents = include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
    // Only the value and the window of a document are read.
    let active = policy::ACTIVE_SQL
        .strip_prefix("SELECT value, effective_from, effective_until")
        .unwrap();
    let sweep = format!("DAILY_SWEEP_NAME = \"{}\"", drift_sweep::SWEEP);
    assert!(RUNTIME.contains(&sweep));
    // The sweep casts the times it writes, as they are bound as text.
    let save = drift_sweep::SAVE
        .replace("::text::date", "")
        .replace("::text::timestamptz", "");
    for (source, sql) in [
        (queries, PRODUCT),
        (queries, drift_sweep::PRODUCTS),
        (RUNTIME, drift_sweep::CURSOR),
        (RUNTIME, &save),
        (ROUNDS, FIRST_ROUND),
        (ROUNDS, RESERVE),
        (documents, active),
    ] {
        assert_eq!(source.matches(sql).count(), 1, "{sql}");
    }
}

#[test]
fn a_changed_ask_signals_its_listing() {
    for kind in ASK_EVENT_TYPES {
        assert_eq!(told(kind, json!({})), ask("lst_1"), "{kind}");
        // Only a creation's own id is read.
        let named = if kind == CREATED { "lst_own" } else { "lst_1" };
        assert_eq!(
            told(kind, json!({ "listingId": "lst_own" })),
            ask(named),
            "{kind}"
        );
    }
    for other in [json!(null), json!(7), json!(["lst_own"])] {
        assert_eq!(told(CREATED, json!({ "listingId": other })), ask("lst_1"));
    }
    // An empty id is still text; the product lookup finds nothing for it.
    assert_eq!(told(CREATED, json!({ "listingId": "" })), ask(""));
}

#[test]
fn the_engines_own_price_signals_nothing() {
    let source = |source: Value| json!({ "changeSource": source });
    assert_eq!(
        told(PRICE_UPDATED, source(json!("repricing-engine"))),
        Ok(None)
    );
    for other in [json!("seller"), json!(null), json!(["repricing-engine"])] {
        assert_eq!(told(PRICE_UPDATED, source(other)), ask("lst_1"));
    }
    // Another change says nothing of who made it.
    assert_eq!(
        told(ASK_EVENT_TYPES[2], source(json!("repricing-engine"))),
        ask("lst_1")
    );
}

#[test]
fn a_listing_the_stream_does_not_name_quarantines_it() {
    let mut elsewhere = fact(PRICE_UPDATED, json!({}));
    elsewhere.stream = "marketplace.review-rev_1".into();
    assert_eq!(signal(&elsewhere), Err(Stop::Poison));
    // The engine's own price is skipped before its stream is read, and a
    // creation that stores its id does not need the stream.
    elsewhere.payload = json!({ "changeSource": "repricing-engine" });
    assert_eq!(signal(&elsewhere), Ok(None));
    elsewhere.kind = CREATED.into();
    assert_eq!(signal(&elsewhere), Err(Stop::Poison));
    elsewhere.payload = json!({ "listingId": "lst_own" });
    assert_eq!(signal(&elsewhere), ask("lst_own"));
}

fn estimate(changes: Value) -> Value {
    let mut data = json!({
        "catalogItemId": "cat_1",
        "productId": "prod_1",
        "previousAmount": "4.00",
        "amount": "5.00",
        "estimateVersion": "v7",
    });
    for (key, value) in changes.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

#[test]
fn a_moved_market_price_signals_its_product() {
    let moved = |version: Option<Value>| {
        Ok(Some(Signal {
            about: About::Product(Product {
                item: "cat_1".into(),
                product: "prod_1".into(),
            }),
            trigger: Trigger {
                kind: "market-price-estimated",
                event_id: "evt_1".into(),
                version,
                occurred_at: AT.into(),
            },
        }))
    };
    assert_eq!(
        told(ESTIMATED, estimate(json!({}))),
        moved(Some(json!("v7")))
    );
    let mut unversioned = estimate(json!({}));
    unversioned
        .as_object_mut()
        .unwrap()
        .remove("estimateVersion");
    assert_eq!(told(ESTIMATED, unversioned), moved(None));
    // "===" compares values of one type, and no two lists or objects.
    for (before, now) in [
        (json!(null), json!("5.00")),
        (json!("5"), json!("5.00")),
        (json!(5), json!("5")),
        (json!(null), json!(0)),
        (json!([]), json!([])),
        (json!({}), json!({})),
    ] {
        let data = estimate(json!({ "previousAmount": before, "amount": now }));
        assert_eq!(
            told(ESTIMATED, data),
            moved(Some(json!("v7"))),
            "{before} {now}"
        );
    }
    for same in [json!("5.00"), json!(null), json!(true)] {
        let data = estimate(json!({ "previousAmount": same, "amount": same }));
        assert_eq!(told(ESTIMATED, data), Ok(None), "{same}");
    }
    assert_eq!(
        told(
            ESTIMATED,
            estimate(json!({ "previousAmount": 5, "amount": 5.0 }))
        ),
        Ok(None)
    );
    // Neither amount stored: undefined equals undefined.
    assert_eq!(told(ESTIMATED, json!({})), Ok(None));
    assert_eq!(told(ESTIMATED, json!({ "amount": null })), Err(Stop::Shape));
}

#[test]
fn an_estimate_whose_product_is_not_text_stalls() {
    for (key, value) in [("catalogItemId", json!(null)), ("productId", json!(7))] {
        assert_eq!(
            told(ESTIMATED, estimate(json!({ key: value }))),
            Err(Stop::Shape),
            "{key}"
        );
    }
}

#[test]
fn a_payload_that_is_no_object_stalls_and_another_type_passes() {
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        for kind in [CREATED, PRICE_UPDATED, ESTIMATED] {
            assert_eq!(told(kind, payload.clone()), Err(Stop::Data));
        }
        assert_eq!(told("marketplace.listing.photos-added", payload), Ok(None));
    }
}

#[test]
fn a_job_is_named_by_its_fact_and_carries_its_trigger() {
    let product = Product {
        item: "cat_1".into(),
        product: "prod_1".into(),
    };
    let Ok(Some(asked)) = told(PRICE_UPDATED, json!({})) else {
        panic!("no signal");
    };
    assert_eq!(asked.trigger.job(), "repricing-evaluation:evt_1");
    assert_eq!(
        asked.trigger.payload(&product),
        json!({
            "catalogItemId": "cat_1",
            "productId": "prod_1",
            "trigger": {
                "kind": "competing-ask-changed",
                "eventId": "evt_1",
                "signalVersion": "4",
                "occurredAt": AT,
            },
        })
    );
    // An estimate without a version leaves the member out, as JSON.stringify
    // does for undefined; a stored null stays.
    for (version, stored) in [(None, None), (Some(json!(null)), Some(json!(null)))] {
        let mut data = estimate(json!({}));
        data.as_object_mut().unwrap().remove("estimateVersion");
        if let Some(version) = version {
            data["estimateVersion"] = version;
        }
        let Ok(Some(moved)) = told(ESTIMATED, data) else {
            panic!("no signal");
        };
        let payload = moved.trigger.payload(&product);
        assert_eq!(payload["trigger"].get("signalVersion"), stored.as_ref());
    }
}

#[test]
fn a_drift_job_is_named_by_its_day_and_product() {
    let product = Product {
        item: "cat_1".into(),
        product: "prod_1".into(),
    };
    let trigger = Trigger::drift("2026-12-01", &product, AT);
    assert_eq!(
        trigger.job(),
        "repricing-evaluation:daily-drift-sweep:2026-12-01:cat_1:prod_1"
    );
    assert_eq!(
        trigger.payload(&product)["trigger"],
        json!({
            "kind": "daily-drift-sweep",
            "eventId": "daily-drift-sweep:2026-12-01:cat_1:prod_1",
            "signalVersion": "2026-12-01",
            "occurredAt": AT,
        })
    );
    assert_eq!(
        context("tnt_1", "usr_1", "acc_1"),
        json!({
            "tenantId": "tnt_1",
            "audit": { "performedByUserId": "usr_1", "forAccountId": "acc_1" },
        })
    );
}

#[cfg(feature = "native-postgres")]
#[test]
fn a_sweep_starts_where_its_day_left_off() {
    use crate::postgres::drift_sweep::{Cursor, start};
    let day = "2026-12-01";
    let cursor = |at: &str, item: Option<&str>, product: Option<&str>, completed| {
        let owned = |id: Option<&str>| id.map(String::from);
        Some(Cursor {
            day: at.into(),
            item: owned(item),
            product: owned(product),
            completed,
        })
    };
    let behind = Product {
        item: "cat_1".into(),
        product: "prod_1".into(),
    };
    let named = (Some("cat_1"), Some("prod_1"));
    for (stored, expected) in [
        (None, Some(None)),
        (cursor(day, None, None, true), None),
        (cursor("2026-11-30", None, None, true), Some(None)),
        (cursor("2026-11-30", named.0, named.1, false), Some(None)),
        (cursor(day, named.0, named.1, false), Some(Some(behind))),
        (cursor(day, None, None, false), Some(None)),
        (cursor(day, named.0, None, false), Some(None)),
        (cursor(day, Some(""), named.1, false), Some(None)),
    ] {
        assert_eq!(start(stored, day), expected);
    }
}

#[cfg(feature = "native-postgres")]
#[test]
fn only_the_last_product_read_moves_the_sweeps_place() {
    use crate::postgres::drift_sweep::{After, after};
    assert_eq!(after(0, 2), After::Keep);
    assert_eq!(after(1, 2), After::Complete);
    // A full page may have more behind it.
    assert_eq!(after(4_998, 5_000), After::Keep);
    assert_eq!(after(4_999, 5_000), After::Save);
}

#[test]
fn a_queued_job_is_told_as_the_store_tells_it() {
    assert_eq!(
        snapshot("job_1", AT, AT),
        json!({
            "jobId": "job_1",
            "jobKind": "repricing-evaluation",
            "status": "queued",
            "progress": {
                "phase": "queued",
                "policiesEvaluated": 0,
                "listingsEvaluated": 0,
                "listingsChanged": 0,
            },
            "result": null,
            "errorMessage": null,
            "createdAt": AT,
            "startedAt": null,
            "completedAt": null,
            "updatedAt": AT,
        })
    );
    assert_eq!(
        notification("job_1", 1, AT),
        json!({
            "schemaVersion": 1,
            "payloadVersion": 1,
            "kind": "durable-job.event",
            "source": "durable-job-store",
            "emittedAt": AT,
            "payload": { "jobId": "job_1", "sequence": 1 },
        })
    );
}

fn launch(changes: Value) -> Value {
    let mut value = json!({
        "productRoundCooldownMinutes": 30,
        "pauseResumeStableHours": 12,
        "repauseCooldownHours": 1,
        "lastSoldFreshForDays": 30,
        "shippingBasketHistoryDays": 90,
        "hardAskOutlierPriceRatio": 10,
        "spiralBreakerRounds": 3,
        "spiralBreakerFreezeMinutes": 120,
    });
    for (key, change) in changes.as_object().unwrap() {
        value[key] = change.clone();
    }
    value
}

fn in_force(value: Value) -> Outcome {
    let candidate = Candidate {
        value,
        from_ms: Some(0),
        until_ms: Some(None),
    };
    resolve(&[candidate], 5)
}

#[test]
fn the_policy_in_force_sets_the_cooldown() {
    assert_eq!(resolve(&[], 5), Outcome::Minutes(30.0));
    let minutes = |m: Value| in_force(launch(json!({ "productRoundCooldownMinutes": m })));
    for (value, read) in [(json!(15), 15.0), (json!(60), 60.0), (json!(20.5), 20.5)] {
        assert_eq!(minutes(value), Outcome::Minutes(read));
    }
    for refused in [json!(14.9), json!(61), json!(null), json!(true), json!({})] {
        assert_eq!(minutes(refused.clone()), Outcome::Throw, "{refused}");
    }
    for unread in [json!("30"), json!([30])] {
        assert_eq!(minutes(unread.clone()), Outcome::Unknown, "{unread}");
    }
}

#[test]
fn a_policy_with_any_refused_field_is_refused_whole() {
    for (key, below, above) in [
        ("pauseResumeStableHours", json!(0.5), json!(73)),
        ("repauseCooldownHours", json!(-1), json!(25)),
        ("lastSoldFreshForDays", json!(0), json!(366)),
        ("shippingBasketHistoryDays", json!(0), json!(366)),
        ("hardAskOutlierPriceRatio", json!(1), json!(1001)),
        ("spiralBreakerRounds", json!(1), json!(11)),
        ("spiralBreakerFreezeMinutes", json!(59), json!(1441)),
    ] {
        for value in [below, above] {
            assert_eq!(
                in_force(launch(json!({ key: value }))),
                Outcome::Throw,
                "{key} {value}"
            );
        }
        // Historical revisions have none of these three.
        let mut absent = launch(json!({}));
        absent.as_object_mut().unwrap().remove(key);
        let optional = key == "shippingBasketHistoryDays" || key.starts_with("spiralBreaker");
        let expected = if optional {
            Outcome::Minutes(30.0)
        } else {
            Outcome::Throw
        };
        assert_eq!(in_force(absent), expected, "{key}");
    }
    for key in ["shippingBasketHistoryDays", "spiralBreakerRounds"] {
        assert_eq!(in_force(launch(json!({ key: 2.5 }))), Outcome::Throw);
        assert_eq!(
            in_force(launch(json!({ key: 3.0 }))),
            Outcome::Minutes(30.0)
        );
    }
    // Zero hours of repause cooldown is allowed, and null reads as zero.
    for zero in [json!(0), json!(null), json!(false)] {
        assert_eq!(
            in_force(launch(json!({ "repauseCooldownHours": zero }))),
            Outcome::Minutes(30.0)
        );
    }
    for value in [json!(null), json!([]), json!("x")] {
        assert_eq!(in_force(value), Outcome::Throw);
    }
}

#[test]
fn the_first_candidate_whose_window_covers_the_instant_decides() {
    let candidate = |minutes: i64, from: Option<i64>, until: Option<Option<i64>>| Candidate {
        value: launch(json!({ "productRoundCooldownMinutes": minutes })),
        from_ms: from,
        until_ms: until,
    };
    let candidates = [
        candidate(20, Some(10), Some(None)),
        candidate(25, Some(4), Some(Some(6))),
        candidate(40, Some(0), Some(None)),
    ];
    for (at, minutes) in [(3, 40.0), (4, 25.0), (5, 25.0), (6, 40.0), (10, 20.0)] {
        assert_eq!(resolve(&candidates, at), Outcome::Minutes(minutes), "{at}");
    }
    assert_eq!(resolve(&candidates, -1), Outcome::Minutes(30.0));
    // A bound this port does not render stalls only if it is reached.
    for unread in [
        candidate(20, None, Some(None)),
        candidate(20, Some(0), None),
    ] {
        assert_eq!(
            resolve(&[candidate(45, Some(0), Some(None)), unread], 5),
            Outcome::Minutes(45.0)
        );
    }
    assert_eq!(resolve(&[candidate(20, None, None)], 5), Outcome::Unknown);
}

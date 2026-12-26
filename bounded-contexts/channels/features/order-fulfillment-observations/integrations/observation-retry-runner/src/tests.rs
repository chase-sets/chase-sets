use super::observation::*;
use super::page::*;
use super::unlinked::SkuName;
use super::*;
use chase_sets_projection_runner::js;
use serde_json::json;

const CONTRACT: &str = include_str!("../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../context.json");
const REACTIONS: &str = include_str!("../../reactions.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-01T00:00:01.000Z".into(),
        occurred_at: "2026-12-01T00:00:00.000Z".into(),
        trace_id: None,
    }
}

/// The replays are the incumbent subscriptions as Channels' worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (SALES, &SALE_EVENT_TYPES[..], SALE_ORDER),
        (LISTINGS, &LISTING_EVENT_TYPES[..], LISTING_ORDER),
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
            format!("projection-group:channels.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v1", replay.source)
        );
        for (name, value) in [
            ("subscriptionName", json!(replay.subscription)),
            ("handlerKind", json!("reaction")),
            ("targetContextName", json!(replay.target)),
            ("subscriptionVersion", json!(replay.version)),
            ("checkpointKey", json!(replay.checkpoint)),
            ("errorPolicy", json!("strict-per-stream")),
            ("checkpointBatchSize", json!(replay.checkpoint_stride.get())),
            ("order", json!(order)),
            ("inlineApply", json!(false)),
            ("eventTypes", json!(events)),
            ("projectionCascadeChunkSize", json!("<undefined>")),
            ("projectionTransactionTimeoutMs", json!("<undefined>")),
            ("projectionStatementTimeoutMs", json!("<undefined>")),
            ("streamPrefixes", json!("<undefined>")),
        ] {
            assert_eq!(s[name], value, "{name}");
        }
        assert!(matches!(replay.cascades, Cascades::Disabled));
        assert_eq!(replay.event_types, events);
        for kind in events {
            assert!(s["handlers"].get(kind).is_some(), "{kind}");
        }
        assert_eq!(s["handlers"].as_object().unwrap().len(), events.len());
    }
    const { assert!(SALE_ORDER < LISTING_ORDER) };
}

#[test]
fn the_context_declares_a_group_that_replays_and_owns_nothing() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(
        groups,
        [&json!({
            "projectionName": PROJECTION,
            "handlerKind": "reaction",
            "sourceContextNames": [SALES.source, LISTINGS.source],
            "ownedTables": OWNED_TABLES,
            "sideEffectOnly": true,
            "requiredDuringBootstrap": false,
            "resetStrategy": "replay-only",
        })]
    );
}

#[test]
fn a_fact_names_its_connection_as_the_handlers_read_it() {
    for (kind, name) in [
        (SOLD, "connectionAuditReference"),
        (DESIRED, "connectionId"),
        (REVIEWED, "connectionId"),
    ] {
        assert!(REACTIONS.contains(&format!(
            "\"{kind}\": async (event) => {{\n      const connectionId = event.data.{name};"
        )));
        assert_eq!(
            connection(&fact(kind, json!({ name: "con_1" }))),
            Ok(Some("con_1"))
        );
        assert_eq!(connection(&fact(kind, json!({ name: "" }))), Ok(Some("")));
        for other in [
            json!({}),
            json!({ name: null }),
            json!({ name: 7 }),
            json!({ name: ["con_1"] }),
        ] {
            assert_eq!(connection(&fact(kind, other)), Ok(None));
        }
        assert_eq!(connection(&fact(kind, json!([]))), Err(Stop::Data));
    }
    assert_eq!(REACTIONS.matches("async (event)").count(), 3);
    assert_eq!(
        connection(&fact("inventory.item.created", json!([]))),
        Ok(None)
    );
}

/// A full read, whose digests below were computed with the incumbent's rules
/// in Node.
fn full_read() -> Value {
    json!({
        "version": 1,
        "variant": "full",
        "providerKey": "tcgplayer",
        "externalOrderReference": "ORDER-1",
        "providerOrderStatus": {
            "surface": "detail",
            "value": "Ready to Ship"
        },
        "orderedAt": "2026-12-20T10:00:00.1239-06:00",
        "providerShippingType": {
            "surface": "detail",
            "value": "Standard (7-10 days)"
        },
        "shipTo": {
            "name": "Zoë",
            "line1": "1 Main",
            "city": "Omaha",
            "state": "NE",
            "postalCode": "68102",
            "country": "US"
        },
        "lines": [
            {
                "productId": "11",
                "skuId": "22",
                "providerOrderLineIdentity": "[\"tcgplayer-order-line/v1\",\"ORDER-1\",\"11\",\"22\"]",
                "quantity": 2,
                "unitPriceAmount": "1.50"
            }
        ],
        "productAmount": "3.00",
        "shippingAmount": "1.31",
        "currency": {
            "code": "USD",
            "provenance": "tcgplayer-constant"
        }
    })
}

fn status_read() -> Value {
    json!({
        "version": 1,
        "variant": "status-only",
        "providerKey": "tcgplayer",
        "externalOrderReference": "ORDER-1",
        "providerOrderStatus": { "surface": "list", "value": "Shipped - Delivered" },
        "revision": "2026-12-21",
    })
}

fn with(mut value: Value, path: &str, to: Value) -> Value {
    *value.pointer_mut(path).expect(path) = to;
    value
}

fn admitted(value: &Value) -> bool {
    observation(value).unwrap().is_some()
}

#[test]
fn digests_are_the_incumbents() {
    let value = full_read();
    let read = observation(&value).unwrap().unwrap();
    let full = read.full.as_ref().unwrap();
    let digest = hash(&value);
    assert_eq!(
        digest,
        "07257d9f147bb9456cabff7fee59e46ebf449578dfe9ace61a1dc447d22781bf"
    );
    assert_eq!(
        composed_reference(read.reference, &digest),
        "tcf.v1:9ffb2fb50d39c6c5ed2d40dd628b443778a2561372607ee34cd3bfb9d67ce835"
    );
    assert_eq!(
        content_digest(&value),
        "cd6e32aebeced9ca447fe3912d222ad1d4632fd65ff24d6f5bf8aaf290925f24"
    );
    assert_eq!(full.sold_at, "2026-12-20T16:00:00.123Z");
    assert_eq!(
        sale_fingerprint(&full.lines[0], &full.sold_at),
        "d6a9644df528be3d92738adb922a07ab7947424bad3f8f0c5d34ae11ceb8d4ce"
    );
    assert_eq!(
        line_identity(read.reference, &full.lines[0]),
        full.lines[0].identity
    );
    // The status and the address may change; nothing else may.
    let later = with(
        with(value.clone(), "/shipTo", json!(null)),
        "/providerOrderStatus/value",
        json!("Shipped - In Transit"),
    );
    assert_eq!(content_digest(&later), content_digest(&value));
    let other = with(value.clone(), "/productAmount", json!("3.01"));
    assert_ne!(content_digest(&other), content_digest(&value));
    // Keys are ordered by scalar and a double is written as JavaScript does.
    assert_eq!(
        canonical(&json!({ "b": [1.0, "\u{1f600}"], "a": { "\u{ff}": null, "z": 1e21 } })),
        "{\"a\":{\"z\":1e+21,\"\u{ff}\":null},\"b\":[1,\"\u{1f600}\"]}"
    );
}

#[test]
fn a_read_means_what_its_status_and_service_say() {
    for (surface, value, status, finished) in [
        ("detail", "Ready to Ship", Some(Status::Active), false),
        ("list", "Ready to Ship", Some(Status::Active), false),
        ("detail", "Processing", Some(Status::Active), false),
        ("detail", "Unrecognized", Some(Status::Active), false),
        ("list", "Processing", None, false),
        ("list", "Unrecognized", None, false),
        ("list", "Canceled", Some(Status::Cancelled), true),
        ("list", "Completed - Paid", Some(Status::Active), true),
        ("detail", "Shipped - Delivered", Some(Status::Active), true),
        ("list", "Presale", None, false),
    ] {
        let read = with(
            status_read(),
            "/providerOrderStatus",
            json!({ "surface": surface, "value": value }),
        );
        let seen = observation(&read).unwrap().map(|o| (o.status, o.finished));
        assert_eq!(
            seen,
            status.map(|status| (status, finished)),
            "{surface} {value}"
        );
    }
    for (surface, value, country, option, label) in [
        ("detail", "Standard (7-10 days)", "US", "standard", false),
        ("detail", "Standard", "CA", "standard", true),
        ("detail", "Expedited (3 days)", "US", "expedited", false),
        ("detail", "ExpeditedPlus", "US", "expedited", true),
        ("detail", "Direct", "US", "standard", true),
        ("list", "Standard", "US", "standard", false),
        ("list", "Expedited", "US", "expedited", false),
    ] {
        let read = with(
            with(
                full_read(),
                "/providerShippingType",
                json!({ "surface": surface, "value": value }),
            ),
            "/shipTo/country",
            json!(country),
        );
        let read = observation(&read).unwrap().unwrap().full.unwrap();
        assert_eq!(
            (read.shipping_option, read.channel_label),
            (option, label),
            "{value}"
        );
    }
    let unread = with(full_read(), "/providerShippingType/surface", json!("list"));
    assert!(!admitted(&unread));
    let hidden = with(full_read(), "/shipTo", json!(null));
    assert!(
        observation(&hidden)
            .unwrap()
            .unwrap()
            .full
            .unwrap()
            .channel_label
    );
}

#[test]
fn only_the_closed_shape_is_read() {
    assert!(admitted(&full_read()));
    assert!(admitted(&status_read()));
    for (path, to) in [
        ("/version", json!(2)),
        ("/version", json!("1")),
        ("/variant", json!("partial")),
        ("/providerKey", json!("ebay")),
        ("/externalOrderReference", json!(" ")),
        ("/externalOrderReference", json!("a\u{7f}")),
        ("/externalOrderReference", json!("a".repeat(129))),
        ("/orderedAt", json!("2026-12-20T10:00:00")),
        ("/orderedAt", json!("2026-02-30T10:00:00Z")),
        ("/shipTo/phone", json!("")),
        ("/shipTo/country", json!("us")),
        ("/shipTo/state", json!(null)),
        ("/lines", json!([])),
        ("/lines/0/productId", json!("011")),
        ("/lines/0/skuId", json!(22)),
        ("/lines/0/quantity", json!(0)),
        ("/lines/0/quantity", json!(1.5)),
        ("/lines/0/quantity", json!(1_000_001)),
        ("/lines/0/unitPriceAmount", json!("01.50")),
        ("/productAmount", json!("3.0")),
        ("/shippingAmount", json!("12345678901.00")),
        ("/currency/code", json!("CAD")),
        ("/currency/provenance", json!("provider")),
    ] {
        let mut value = full_read();
        if path == "/shipTo/phone" {
            value["shipTo"]["phone"] = json!("1");
        }
        assert!(!admitted(&with(value, path, to.clone())), "{path} {to}");
    }
    // Unknown members are refused wherever they are, and two lines may not
    // share an identity.
    for path in [
        "",
        "/providerOrderStatus",
        "/shipTo",
        "/lines/0",
        "/currency",
    ] {
        let mut value = full_read();
        value.pointer_mut(path).unwrap()["extra"] = json!(1);
        assert!(!admitted(&value), "{path}");
    }
    let mut twice = full_read();
    let line = twice["lines"][0].clone();
    twice["lines"].as_array_mut().unwrap().push(line);
    assert!(!admitted(&twice));
    let mut large = full_read();
    large["lines"] = (0..300)
        .map(|i| {
            with(
                line_named(i),
                "/providerOrderLineIdentity",
                json!(format!("{i}{}", "x".repeat(1000))),
            )
        })
        .collect();
    assert!(!admitted(&large));
    // A payload carries exactly one read.
    let one = json!({ "version": 1, "records": [full_read()] });
    assert!(read(&one).unwrap().is_some());
    for other in [
        json!({ "records": [] }),
        json!({ "records": [full_read(), full_read()] }),
        json!({ "records": "x" }),
        json!({}),
        json!([]),
        json!("records"),
    ] {
        assert_eq!(read(&other), Ok(None));
    }
}

fn line_named(at: usize) -> Value {
    with(
        full_read()["lines"][0].clone(),
        "/skuId",
        json!(format!("{}", at + 1)),
    )
}

#[test]
fn an_instant_is_read_to_the_millisecond_v8_keeps() {
    for (text, iso) in [
        ("2026-12-20T10:00:00Z", Some("2026-12-20T10:00:00.000Z")),
        ("2026-12-20T10:00:00.1Z", Some("2026-12-20T10:00:00.100Z")),
        (
            "2026-12-20T10:00:00.9999999+00:00",
            Some("2026-12-20T10:00:00.999Z"),
        ),
        (
            "2026-12-20T23:59:59-23:59",
            Some("2026-12-21T23:58:59.000Z"),
        ),
        ("2024-02-29T00:00:00Z", Some("2024-02-29T00:00:00.000Z")),
        ("2026-02-29T00:00:00Z", None),
        ("2026-13-01T00:00:00Z", None),
        ("2026-12-20T24:00:00Z", None),
        ("2026-12-20T10:00:60Z", None),
        ("2026-12-20T10:00:00.Z", None),
        ("2026-12-20T10:00:00+24:00", None),
        ("2026-12-20T10:00:00+0600", None),
        ("2026-12-20t10:00:00Z", None),
        ("2026-12-20T10:00:00z", None),
        ("2026-12-20", None),
        ("\u{e9}2026-12-20T10:00:00", None),
    ] {
        let read = instant(text).unwrap();
        let read = read.map(|at| chase_sets_projection_runner::time::iso(at).unwrap());
        assert_eq!(read.as_deref(), iso, "{text}");
    }
}

#[test]
fn a_cursor_is_the_incumbents_text() {
    const STORED: &str = "eyJjb25uZWN0aW9uSWQiOiJjb25fXCIxIiwiaW5ib3VuZEtpbmQiOiJjaGFubmVsLW9yZGVyLWZ1bGZpbGxtZW50LW9ic2VydmF0aW9uL3YxIiwiaG9yaXpvbiI6IjI1MCIsImFmdGVyIjoiMTAwIiwic2VlbiI6MTAwLCJ0b3RhbCI6MjQwfQ";
    const CONNECTION: &str = "con_\"1";
    let cursor = Cursor {
        horizon: 250,
        after: 100,
        seen: 100,
        total: 240,
    };
    assert_eq!(cursor.encode(CONNECTION, KIND), STORED);
    assert_eq!(Cursor::decode(STORED, CONNECTION, KIND), Ok(cursor.clone()));
    // A character over holds no byte, which Node ignores.
    let whole = ["con", "con_", "con_1"]
        .into_iter()
        .find(|name| cursor.encode(name, KIND).len().is_multiple_of(4))
        .unwrap();
    let over = format!("{}A", cursor.encode(whole, KIND));
    assert_eq!(Cursor::decode(&over, whole, KIND), Ok(cursor));
    let refused = |text: &str| {
        assert_eq!(
            Cursor::decode(text, CONNECTION, KIND),
            Err(Stop::Poison),
            "{text}"
        )
    };
    assert_eq!(Cursor::decode(STORED, "con_2", KIND), Err(Stop::Poison));
    assert_eq!(
        Cursor::decode(STORED, CONNECTION, "order"),
        Err(Stop::Poison)
    );
    refused("");
    refused("a+b");
    refused(&format!("{STORED}="));
    refused(&"A".repeat(2049));
    refused("bm90IGpzb24");
    let stored = json!({
        "connectionId": CONNECTION, "inboundKind": KIND,
        "horizon": "250", "after": "100", "seen": 100, "total": 240,
    });
    let encoded = |value: &Value| {
        use base64::Engine;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(js::stringify(value))
    };
    assert!(Cursor::decode(&encoded(&stored), CONNECTION, KIND).is_ok());
    for (path, to) in [
        ("/inboundKind", json!("order")),
        ("/horizon", json!("0250")),
        ("/horizon", json!("9223372036854775808")),
        ("/horizon", json!(250)),
        ("/after", json!("251")),
        ("/seen", json!(-1)),
        ("/seen", json!(1.5)),
        ("/seen", json!(241)),
        ("/total", json!("240")),
        ("/total", json!(9_007_199_254_740_992_u64)),
    ] {
        refused(&encoded(&with(stored.clone(), path, to)));
    }
    let mut extra = stored;
    extra["limit"] = json!(1);
    refused(&encoded(&extra));
    refused(&encoded(&json!([])));
    assert_eq!(opaque(""), Err(Stop::Poison));
    assert_eq!(opaque(&"\u{1f600}".repeat(128)), Ok(()));
    assert_eq!(opaque(&"a".repeat(129)), Err(Stop::Poison));
}

#[test]
fn a_page_goes_on_only_while_its_counts_agree() {
    let counts = |total, before, rows, last| Counts {
        total,
        before,
        rows,
        last,
    };
    let at = |after, seen| Cursor {
        horizon: 250,
        after,
        seen,
        total: 240,
    };
    assert_eq!(next(None, 0, counts(0, 0, 0, None)), Some(None));
    assert_eq!(next(None, 9, counts(3, 0, 3, Some(9))), Some(None));
    assert_eq!(
        next(None, 250, counts(240, 0, 101, Some(110))),
        Some(Some(at(110, 100)))
    );
    let first = at(110, 100);
    assert_eq!(
        next(Some(&first), 250, counts(240, 100, 101, Some(230))),
        Some(Some(at(230, 200)))
    );
    let second = at(230, 200);
    assert_eq!(
        next(Some(&second), 250, counts(240, 200, 40, Some(250))),
        Some(None)
    );
    for disagreed in [
        counts(240, 99, 101, Some(230)),
        counts(239, 100, 101, Some(230)),
        counts(240, 100, 100, Some(230)),
    ] {
        assert_eq!(next(Some(&first), 250, disagreed), None);
    }
    assert_eq!(next(None, 9, counts(100, 0, 101, Some(9))), None);
    assert_eq!(next(None, 9, counts(2, 0, 3, Some(9))), None);
}

#[test]
fn an_issues_lines_are_in_locale_order() {
    let named = |names: &[&str]| -> Vec<Value> {
        names
            .iter()
            .map(|name| json!({ "identity": name, "detail": null }))
            .collect()
    };
    let mut lines = named(&["b", "B", "a", "\u{e4}", "A", "_", "10", "9"]);
    sort_lines(&mut lines).unwrap();
    assert_eq!(
        lines,
        named(&["_", "10", "9", "a", "A", "\u{e4}", "b", "B"])
    );
    let mut tied = vec![
        json!({ "identity": "a", "detail": "z" }),
        json!({ "identity": "a", "detail": null }),
    ];
    sort_lines(&mut tied).unwrap();
    assert_eq!(tied[0]["detail"], json!(null));
    for undecided in [
        [json!({ "identity": null }), json!({ "identity": "a" })],
        [
            json!({ "identity": "a", "detail": 1 }),
            json!({ "identity": "a", "detail": null }),
        ],
    ] {
        assert_eq!(sort_lines(&mut undecided.clone()), Err(Stop::Shape));
        assert_eq!(sort_lines(&mut undecided[..1].to_vec()), Ok(()));
    }
}

/// Every statement is the incumbent's, but for the casts a typed binding needs
/// and the row counts it returns through RETURNING.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use super::postgres::{due::*, *};
    let plain = |sql: &str| {
        sql.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .replace("::text::jsonb", "::jsonb")
            .replace("::text::timestamptz", "::timestamptz")
    };
    let check = include_str!("../../../../ebay-orders/read-model/check-reason.ts");
    let reason = check.split('`').nth(1).unwrap().replace("${line}", "line");
    let runtime = include_str!("../../../api/runtime.ts");
    let inbound = include_str!("../../../../connector-feed/read-model/inbound.ts");
    let targets = include_str!("../../../../reconciliation/read-model/sale-target.ts");
    let select = targets
        .split_once("const selectTarget = `")
        .and_then(|(_, rest)| rest.split_once('`'))
        .unwrap()
        .0;
    let targets = targets.replace("${selectTarget}", select);
    let attention =
        include_str!("../../../../connection-attention/read-model/order-contributions.ts")
            .replace("${ebayOrderCheckReasonSql(\"line\")}", &reason);
    let unfinished = include_str!("../../../read-model/unfinished.ts");
    let checks = include_str!("../../../../tcgplayer-orders/read-model/orders-to-check.ts");
    let unmatched = include_str!("../../../read-model/unmatched.ts");
    for (source, statements) in [
        (
            runtime,
            &[
                LOCK,
                CONSUMER,
                CONNECTION,
                MOVE_CONSUMER,
                STATE,
                EXPIRE,
                ORDER,
                SAVE,
                STOP_WAITING,
                END,
                FOLLOW,
                ACCEPT,
                SUPERSEDE,
                SALE,
                LISTING,
                DUE,
                SELLER,
                READ_ACCEPTED,
            ][..],
        ),
        (inbound, &[SHARE, HORIZON, COUNTS, PAGE]),
        (&targets, &[LINKS, TARGET, EARLIER, EARLIER_TARGET]),
        (&attention, &[LOCK, ISSUES, OPEN_ISSUE, RESOLVE_ISSUES]),
        (unfinished, &[UNFINISHED]),
        (checks, &[ANSWERS, NAMES]),
        (unmatched, &[UNMATCHED]),
    ] {
        let source = plain(source);
        for sql in statements {
            assert!(source.contains(&plain(sql)), "{sql}");
        }
    }
    for constant in [
        "if (event.content.state === \"expired\" || Date.parse(now) - Date.parse(event.receivedAt) > 7776000000)",
        "Date.parse(now) - Date.parse(event.receivedAt) >= 86400000 ? \"sale-absent\" : \"awaiting-sale\"",
        "limit: 100,",
        "`channels.fulfillment:${connectionId}`",
        "const unmatchedWaitMs = 30 * 60_000;",
        "const unnamedWaitMs = 86_400_000;",
        &format!("due.rows.length === {CONNECTIONS} ?"),
        "afterConnection = row.connection_id;",
    ] {
        assert!(runtime.contains(constant), "{constant}");
    }
    assert!(unfinished.contains("const newestReads = 1_000;\nconst unfinishedReads = 100;"));
    assert!(unmatched.contains(&format!("const ordersAtOnce = {ORDERS};")));
    assert!(checks.contains(&format!("const namedSnapshots = {SNAPSHOTS};")));
    let retention = include_str!("../../../../connector-feed/domain/retention.ts");
    assert!(retention.contains("\"order-observation\": 90 * DAY_SECONDS,"));
}

/// The job's schedule is the one Channels declares, and its runner's.
#[cfg(feature = "native-postgres")]
#[test]
fn the_job_is_the_incumbents() {
    use super::postgres::due::OrderObservations;
    use chase_sets_projection_runner::postgres::job::Job;
    let schedule = <OrderObservations as Job>::SCHEDULE;
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let job = manifest["scheduledJobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|job| job["id"] == json!(schedule.name))
        .unwrap();
    assert_eq!(manifest["contextName"], json!(schedule.target));
    assert_eq!(
        job["schedule"],
        json!({ "kind": "interval", "intervalMs": 60_000 })
    );
    assert_eq!(job["lockScope"], json!(format!("job:{}", schedule.name)));
    assert!(
        include_str!("../../../../../support/runtime-support/worker-jobs.ts").contains(&format!(
            "createScheduledJobRunner(\"{}\", 60_000, input.controlPlane, async () =>\n      input.services.fulfillmentObservations.interpretDueConnections(),",
            schedule.name
        ))
    );
}

#[test]
fn an_unlinked_card_says_what_the_sellers_export_calls_it() {
    let columns = json!({
        "Product Name": " Umbreon ",
        "Set Name": "Neo Discovery",
        "Number": "13/75",
        "Condition": "Near Mint Unlimited Holofoil",
        "Title": "  ",
    });
    let said = |columns: &Value| SkuName::new(Some(columns), Some("Linked".into())).describe();
    let changed = |name: &str, to: Value| with(columns.clone(), &format!("/{name}"), to);
    assert_eq!(
        said(&columns),
        (
            "Umbreon \u{b7} Neo Discovery \u{b7} 13/75".into(),
            json!({ "condition": "Near Mint Unlimited Holofoil", "singleCard": true })
        )
    );
    // What the export does not name, the listing it is linked to does.
    assert_eq!(
        said(&changed("Product Name", json!(7))).0,
        "Linked \u{b7} Neo Discovery \u{b7} 13/75"
    );
    let linked = SkuName::new(None, Some("Linked".into()));
    assert!(linked.named());
    assert_eq!(
        linked.describe(),
        (
            "Linked".into(),
            json!({ "condition": null, "singleCard": false })
        )
    );
    for nameless in [None, Some(String::new())] {
        assert!(!SkuName::new(Some(&json!({ "Number": "1" })), nameless).named());
    }
    // Its size is known only for one ordinary, ungraded card.
    for (name, to, single) in [
        ("Condition", json!("Unopened"), false),
        ("Condition", json!("lightly played"), true),
        ("Condition", json!("DAMAGED Foil"), true),
        ("Condition", json!("Near Mints"), false),
        ("Condition", json!("Very Near Mint"), false),
        ("Condition", json!("Near Mint\u{e9}"), true),
        ("Condition", json!("Near Min\u{e9}"), false),
        ("Condition", json!(null), false),
        ("Number", json!(" "), false),
        ("Title", json!("PSA 9 Umbreon"), false),
        ("Product Name", json!("Umbreon (Oversized)"), false),
        ("Product Name", json!("Umbreon oversize"), false),
        ("Product Name", json!("Oversizedly"), true),
        ("Set Name", json!("Jumbo Cards"), false),
        ("Set Name", json!("Jumbo_Cards"), true),
    ] {
        assert_eq!(
            said(&changed(&name.replace('/', "~1"), to.clone())).1["singleCard"],
            json!(single),
            "{name} {to}"
        );
    }
}

/// The decisions this crate translates. A changed one is read again before its
/// pin is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let runtime = include_str!("../../../api/runtime.ts");
    let sweep = runtime
        .split_once("  async function interpretConnection(")
        .and_then(|(_, rest)| rest.split_once("  return {\n    readAcceptedReadyToShipMembership:"))
        .unwrap()
        .0;
    let interpret = runtime.split_once("async function interpret(\n").unwrap().1;
    let between = |text: &'static str, from: &str, to: &str| {
        let rest = text.split_once(from).unwrap().1;
        rest.split_once(to).unwrap().0
    };
    for (name, text, pin) in [
        (
            "the sweep",
            sweep,
            "c800a2d153933288e0fc9adb7cf80576ec2e8239f4b9a9dbbc0995eac75ca653",
        ),
        (
            "interpret",
            interpret,
            "750786ea8b86da2944abba3b34c18c2cdb7d2f283215626117e9e46f0f595a7b",
        ),
        (
            "the job",
            between(
                runtime,
                "    async interpretDueConnections() {",
                "async function interpret(\n",
            ),
            "d270a5a1e49fdf972bc6ae9dab718571ec6fd2e8a11c9c4cbaa14313bf1e4c11",
        ),
        (
            "unmatched.ts",
            include_str!("../../../read-model/unmatched.ts"),
            "b86d0b48a3e297cd1f3f2fccf865a8c181a55cf5c0e9229561218afa166632d1",
        ),
        (
            "unlinked-line.ts",
            include_str!("../../../domain/unlinked-line.ts"),
            "d9940e40a2672b18862747d7206da88a72388a27d756b1653594c8a537850032",
        ),
        (
            "readSkuNames",
            between(
                include_str!("../../../../tcgplayer-orders/read-model/orders-to-check.ts"),
                "export async function readSkuNames(",
                "\n}\n",
            ),
            "95e27495d8efd62ccc018e6c7d07d9d8edea2b5cefd003f37b8a02b3a1e38bb3",
        ),
        (
            "contracts.ts",
            include_str!("../../../domain/contracts.ts"),
            "be6363505a763429e7cb7583e729a7457adca890748d3b2e5f1b2c77185666fd",
        ),
        (
            "publish.ts",
            include_str!("../../../api/publish.ts"),
            "917bc5b7edf62b00409b952d6866ec807c9c6d590cfb3c59aa2e8af2a6c03756",
        ),
        (
            "sale-target.ts",
            include_str!("../../../../reconciliation/read-model/sale-target.ts"),
            "8b5911a2fbaca2391989f4af0ce345694b9602b934176be0bd6af6beab457a27",
        ),
        (
            "order-contributions.ts",
            include_str!("../../../../connection-attention/read-model/order-contributions.ts"),
            "2b8a23d7a45143f4defe9bfeeee5550f7ffad59019d839938caa97f63eab7dea",
        ),
    ] {
        assert_eq!(super::observation::sha256(text), pin, "{name}");
    }
}

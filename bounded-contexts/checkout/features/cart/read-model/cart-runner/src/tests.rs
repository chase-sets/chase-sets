use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn write(kind: &str, stream: &str, payload: Value) -> Statement {
    match plan(&fact(kind, stream, payload)) {
        Ok(Some(Plan::Write(statement))) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:checkout:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:checkout.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Checkout's worker graph
/// declares it, so a change there fails here. The incumbent also applies it
/// inline after a command commits; this port is only the runner.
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
    assert_eq!(s["inlineApply"], json!(true));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let mut types = EVENT_TYPES.to_vec();
    handlers.sort_unstable();
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Checkout declares a truncating group over both tables, with no revision
/// of its own; the subscription is the module's own, not a declared one.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        !context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["projectionName"] == json!(PROJECTION))
    );
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

/// Each statement is the incumbent's text, in its order, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    let at = |sql: &str| {
        incumbent
            .find(&format!("`{sql}`"))
            .unwrap_or_else(|| panic!("{sql}"))
    };
    assert!(
        at(ADDED) < at(QUANTITY)
            && at(QUANTITY) < at(FULFILLMENT)
            && at(FULFILLMENT) < at(REMOVED)
            && at(REMOVED) < at(CHECKOUT)
    );
    assert_eq!(incumbent.matches(".query(").count(), 5);
    assert!(incumbent.contains("await reconcileCheckoutCartClaim(projectionDb, claim);"));
    let snapshot: Vec<String> = SNAPSHOT_MEMBERS
        .iter()
        .map(|m| format!("selectedListing?.{m} ?? null,"))
        .collect();
    let block = format!(
        "{}\n          selectedListing ? event.timing.recordedAt : null,",
        snapshot.join("\n          ")
    );
    assert_eq!(incumbent.matches(&block).count(), 2, "{block}");
    assert_eq!(
        incumbent
            .matches(
                r#"data.fulfillmentMode === "locked-listing" ? "locked-listing" : "optimize","#
            )
            .count(),
        2
    );
    assert!(incumbent.contains(r#"data.availabilityState ?? "available","#));
    assert!(incumbent.contains(
        "JSON.stringify(Array.isArray(data.selectedOptions) ? data.selectedOptions : []),"
    ));
    assert!(incumbent.contains("$27, $28, $29, $29)"));
    let queries = include_str!("../../queries.ts");
    let claim = &queries[queries
        .find("export async function reconcileCheckoutCartClaim")
        .unwrap()..];
    assert!(
        claim.find(&format!("`{CLAIM}`")).unwrap()
            < claim.find(&format!("`{CLAIM_READ}`")).unwrap()
    );
    assert!(claim.contains("if (storedClaim.account_id !== claim.accountId) {"));
    let domain = include_str!("../../../domain/domain.ts");
    assert!(domain.contains(r#"const ANONYMOUS_CART_OWNER_PREFIX = "anon_";"#));
    assert!(domain.contains(r#"const CLAIMING_ACCOUNT_PREFIX = "acc_";"#));
    assert!(domain.contains(
        r#"return typeof value === "string" && value.length > prefix.length && value.startsWith(prefix) && !/\s/.test(value);"#
    ));
}

#[test]
fn a_line_binds_every_column_and_its_snapshot() {
    let added = write(
        LINE_ADDED,
        "checkout.cart-acc_1",
        json!({
            "buyerAccountId": "acc_1",
            "lineId": "line_1",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "itemTitle": "Pikachu",
            "itemSubtitle": null,
            "selectedOptions": [{"name": "Finish", "weight": 1.0, "n": 1e21}],
            "productSummary": "Holo",
            "quantity": 2,
            "fulfillmentMode": "locked-listing",
            "lockedListingId": "lst_1",
            "selectedListingSnapshot": {
                "listingId": "lst_1",
                "sellerAccountId": "acc_s",
                "priceAmount": "4.50",
                "listingStreamVersion": 3,
                "source": "buyer",
            },
        }),
    );
    assert_eq!(added.sql, ADDED);
    assert_eq!(
        added.values,
        vec![
            s("acc_1"),
            s("line_1"),
            s("cat_1"),
            s("prd_1"),
            None,
            s("Pikachu"),
            None,
            None,
            None,
            None,
            None,
            None,
            s(r#"[{"n":1e+21,"name":"Finish","weight":1}]"#),
            s("Holo"),
            s("2"),
            s("locked-listing"),
            s("lst_1"),
            s("lst_1"),
            s("acc_s"),
            None,
            None,
            s("4.50"),
            None,
            s("3"),
            s("buyer"),
            s(AT),
            None,
            s("available"),
            s(AT),
        ]
    );
}

/// `selectedOptions` that is not an array binds `[]`; any mode but
/// `locked-listing` is `optimize`; a present availability is kept.
#[test]
fn a_line_defaults_its_options_mode_and_availability() {
    let values = write(
        LINE_ADDED,
        "x",
        json!({"selectedOptions": {"a": 1}, "fulfillmentMode": "LOCKED-LISTING", "availabilityState": 0}),
    )
    .values;
    assert_eq!(values[12], s("[]"));
    assert_eq!(values[15], s("optimize"));
    assert_eq!(values[27], s("0"));
}

/// A snapshot that is not an object has no members; it is captured when
/// JavaScript finds it truthy.
#[test]
fn a_snapshot_is_captured_when_truthy() {
    let captured = |snapshot: Value| {
        let values = write(
            FULFILLMENT_SET,
            "checkout.cart-acc_1",
            json!({"selectedListingSnapshot": snapshot, "availabilityState": "available"}),
        )
        .values;
        assert!(values[4..12].iter().all(Option::is_none), "{values:?}");
        values[12].clone()
    };
    for truthy in [
        json!("x"),
        json!(1),
        json!(-0.5),
        json!(true),
        json!([]),
        json!({}),
    ] {
        assert_eq!(captured(truthy), s(AT));
    }
    for falsy in [json!(""), json!(0), json!(false), Value::Null] {
        assert_eq!(captured(falsy), None);
    }
}

#[test]
fn stream_handlers_read_the_buyer_from_the_cart_stream() {
    assert_eq!(
        write(
            QUANTITY_SET,
            "checkout.cart-anon_1",
            json!({"lineId": "line_1", "quantity": 1.5}),
        ),
        Statement {
            sql: QUANTITY,
            values: vec![s("anon_1"), s("line_1"), s("1.5"), s(AT)],
        }
    );
    let fulfillment = write(
        FULFILLMENT_SET,
        "checkout.cart-acc_1",
        json!({"lineId": "line_1", "lockedListingId": null, "sellerPreferenceId": "pref_1"}),
    );
    assert_eq!(fulfillment.sql, FULFILLMENT);
    assert_eq!(fulfillment.values.len(), 16);
    assert_eq!(
        fulfillment.values[..4],
        [s("acc_1"), s("line_1"), s("optimize"), None]
    );
    // No availability default here: undefined binds NULL.
    assert_eq!(fulfillment.values[13..], [s("pref_1"), None, s(AT)]);
    assert_eq!(
        write(LINE_REMOVED, "checkout.cart-", json!({"lineId": 7})).values,
        vec![s(""), s("7")]
    );
    assert_eq!(
        write(
            CHECKED_OUT,
            "checkout.other",
            json!({"buyerAccountId": "acc_1"})
        ),
        Statement {
            sql: CHECKOUT,
            values: vec![s("acc_1")],
        }
    );
    for kind in [QUANTITY_SET, FULFILLMENT_SET, LINE_REMOVED] {
        // extractIdFromStreamId throws before any bind is read.
        assert_eq!(
            plan(&fact(
                kind,
                "checkout.carts-acc_1",
                json!({"lineId": ["x"]})
            )),
            Err(Outcome::Throw)
        );
    }
}

#[test]
fn a_claim_needs_exact_identities_matching_its_stream() {
    let claim = |stream: &str, source: Value, account: Value| {
        plan(&fact(
            CLAIMED,
            stream,
            json!({"sourceOwnerKey": source, "accountId": account}),
        ))
    };
    assert_eq!(
        claim("checkout.cart-anon_1", json!("anon_1"), json!("acc_1")),
        Ok(Some(Plan::Claim {
            source: "anon_1".into(),
            account: "acc_1".into(),
        }))
    );
    for (stream, source, account) in [
        ("checkout.cart-anon_2", json!("anon_1"), json!("acc_1")),
        ("checkout.carts-anon_1", json!("anon_1"), json!("acc_1")),
        ("checkout.cart-anon_", json!("anon_"), json!("acc_1")),
        ("checkout.cart-anon_1", json!("anon_1"), json!("acc_")),
        ("checkout.cart-anon_1 ", json!("anon_1 "), json!("acc_1")),
        (
            "checkout.cart-anon_1",
            json!("anon_1"),
            json!("acc_\u{feff}1"),
        ),
        (
            "checkout.cart-anon_1",
            json!("anon_1"),
            json!("acc_\u{2009}1"),
        ),
        ("checkout.cart-acc_1", json!("acc_1"), json!("acc_1")),
        ("checkout.cart-anon_1", json!("anon_1"), json!(["acc_1"])),
        ("checkout.cart-anon_1", Value::Null, json!("acc_1")),
    ] {
        assert_eq!(claim(stream, source, account), Err(Outcome::Throw));
    }
    // U+0085 and U+180E are not ECMAScript whitespace.
    assert!(
        claim(
            "checkout.cart-anon_1",
            json!("anon_1"),
            json!("acc_\u{85}\u{180e}")
        )
        .is_ok()
    );
}

#[test]
fn members_bind_as_node_postgres_prepares_them() {
    let added = |data: Value| plan(&fact(LINE_ADDED, "x", data));
    assert_eq!(
        added(json!({"lineId": ["a"]})),
        Err(Outcome::ArrayBind("lineId"))
    );
    assert_eq!(
        added(json!({"selectedListingSnapshot": {"priceAmount": {"v": 1}}})),
        Err(Outcome::ObjectBind("priceAmount"))
    );
    assert_eq!(
        added(json!({"availabilityState": []})),
        Err(Outcome::ArrayBind("availabilityState"))
    );
    assert!(Outcome::ArrayBind("lineId").stalls() && !Outcome::Throw.stalls());
    let values = write(LINE_ADDED, "x", json!({"quantity": true, "itemTitle": 0.1})).values;
    assert_eq!(
        (values[14].clone(), values[5].clone()),
        (s("true"), s("0.1"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(
        plan(&fact(CLAIMED, "checkout.cart-anon_1", json!("text"))),
        Err(Outcome::Data)
    );
    assert_eq!(
        plan(&fact(
            "checkout.cart.created",
            "checkout.cart-x",
            json!("text")
        )),
        Ok(None)
    );
}

#[test]
fn stringify_takes_javascript_number_forms() {
    assert_eq!(
        stringify(&json!([
            1.0,
            0.1,
            1e-7,
            123456789012345678901234567890.0,
            "\"",
            null,
            true
        ])),
        r#"[1,0.1,1e-7,1.2345678901234568e+29,"\"",null,true]"#
    );
}

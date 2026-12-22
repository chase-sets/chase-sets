use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

/// The incumbent handler file and the review opportunity validator, pinned
/// whole so a change to either fails here until it is mirrored.
const HANDLER_LENGTH: usize = 6307;
const HANDLER_FNV: u64 = 0x180e_ae42_953a_83b4;
const FACTS_LENGTH: usize = 3444;
const FACTS_FNV: u64 = 0xa10b_0306_f189_12c0;

/// FNV-1a over the text, a stable fingerprint of an incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn handler_source() -> String {
    include_str!("../../reputation-projection.ts").replace("\r\n", "\n")
}

#[test]
fn the_incumbent_files_are_pinned_whole() {
    let handler = handler_source();
    assert_eq!(
        (handler.len(), fnv(&handler)),
        (HANDLER_LENGTH, HANDLER_FNV)
    );
    let facts =
        include_str!("../../../../../../../../contracts/event-core/review-opportunity-facts.ts")
            .replace("\r\n", "\n");
    assert_eq!((facts.len(), fnv(&facts)), (FACTS_LENGTH, FACTS_FNV));
    // Every statement is the incumbent's text, in the order the handler reaches it.
    let mut from = 0;
    for sql in [
        OPPORTUNITY_SQL,
        SUPPORT_RECORD_SQL,
        SUPPORT_LOOKUP_SQL,
        SHIPMENT_CREATED_SQL,
        SHIPMENT_DELIVERED_SQL,
        REVIEW_SUBMITTED_SQL,
        REVIEW_LOOKUP_SQL,
        REVIEW_WITHDRAWN_SQL,
        SOURCES_SQL,
    ] {
        let at = handler[from..]
            .find(&format!("`{sql}`"))
            .unwrap_or_else(|| panic!("{sql}"));
        from += at + sql.len();
    }
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn steps(kind: &str, data: Value) -> SourceSteps {
    match plan(&fact(kind, data)).unwrap().unwrap() {
        Plan::Source(steps) => *steps,
        Plan::Opportunity(_) => panic!("opportunity"),
    }
}

fn opportunity(data: Value) -> Result<Statement, Stop> {
    plan(&fact(OPPORTUNITY, data))
        .unwrap()
        .map(|plan| match plan {
            Plan::Opportunity(statement) => statement,
            Plan::Source(_) => panic!("source"),
        })
}

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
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
    s
}

/// The replays are the incumbent subscriptions as Ordering's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_all_four_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (ORDERING, &ORDERING_EVENT_TYPES[..], ORDERING_ORDER),
        (FULFILLMENT, &FULFILLMENT_EVENT_TYPES[..], FULFILLMENT_ORDER),
        (SUPPORT, &SUPPORT_EVENT_TYPES[..], SUPPORT_ORDER),
        (MARKETPLACE, &MARKETPLACE_EVENT_TYPES[..], MARKETPLACE_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:ordering.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v2", replay.source)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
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
        // Each type's handler names the source whose subscription takes it.
        for kind in events {
            assert_eq!(source_of(kind), Some(replay.source));
        }
    }
    const {
        assert!(
            ORDERING_ORDER < FULFILLMENT_ORDER
                && FULFILLMENT_ORDER < SUPPORT_ORDER
                && SUPPORT_ORDER < MARKETPLACE_ORDER
        )
    };
}

/// Ordering declares a replay-only group over the six tables at revision 2,
/// not required during bootstrap, and registers the one handler set.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one review opportunity group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([
            ORDERING.source,
            FULFILLMENT.source,
            SUPPORT.source,
            MARKETPLACE.source
        ])
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert_eq!(group["projectionRevision"], json!(ORDERING.revision));
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 4);
    for replay in [ORDERING, FULFILLMENT, SUPPORT, MARKETPLACE] {
        let found: Vec<&&Value> = subscriptions
            .iter()
            .filter(|s| s["sourceContextName"] == json!(replay.source))
            .collect();
        let [s] = found.as_slice() else {
            panic!("one {} subscription", replay.source);
        };
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["filterToEventTypes"], json!(true));
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
        assert!(s.get("sourceContextMount").is_none());
        assert!(s.get("streamPrefixes").is_none());
    }
    let runtime = include_str!("../../../../api/runtime.ts").replace("\r\n", "\n");
    assert_eq!(
        runtime
            .matches(
                r#"      createProjectionHandlerSet({
        projectionName: "ordering-order-review-opportunity-projection",
        handlers: buildOrderingReputationProjectionHandlers(deps.db),
      }),"#
            )
            .count(),
        1
    );
    for table in WRITTEN_TABLES {
        assert!(OWNED_TABLES.contains(&table));
    }
}

#[test]
fn a_type_no_subscription_takes_is_passed_over() {
    assert_eq!(plan(&fact("ordering.order.paid", json!({}))), None);
    assert_eq!(
        plan(&fact(ORDER_CREATED, json!([]))),
        Some(Err(Stop::Stall("data")))
    );
}

#[test]
fn an_order_fact_records_its_source_position() {
    let created = steps(ORDER_CREATED, json!({ "orderId": "ord_1" }));
    assert_eq!(
        created,
        SourceSteps {
            source: "ordering",
            position: "9".into(),
            order: s("ord_1"),
            support: None,
            shipment_created: None,
            delivered: None,
            submitted: None,
            review: None,
            withdrawn: None,
        }
    );
    // A non-string order is undefined; an empty one is kept but falsy.
    assert_eq!(steps(ORDER_CANCELLED, json!({ "orderId": 7 })).order, None);
    let empty = steps(ORDER_CANCELLED, json!({ "orderId": "" }));
    assert_eq!(empty.order, s(""));
    assert!(!truthy(&empty.order));
}

#[test]
fn a_shipment_records_its_order_or_reads_it_back_on_delivery() {
    let created = steps(
        SHIPMENT_CREATED,
        json!({ "shipmentId": "shp_1", "orderId": 5, "createdAt": AT }),
    );
    assert_eq!(created.source, "fulfillment");
    assert_eq!(
        created.shipment_created,
        Some(Statement {
            sql: SHIPMENT_CREATED_SQL,
            values: vec![s("shp_1"), s("5"), s(AT)],
        })
    );
    // The statement binds the raw member; the source row's order is the string one.
    assert_eq!(created.order, None);
    let delivered = steps(
        SHIPMENT_DELIVERED,
        json!({ "shipmentId": "shp_1", "deliveredAt": AT }),
    );
    assert_eq!(
        delivered.delivered,
        Some(Statement {
            sql: SHIPMENT_DELIVERED_SQL,
            values: vec![s("shp_1"), s(AT)],
        })
    );
    assert_eq!(
        plan(&fact(
            SHIPMENT_CREATED,
            json!({ "shipmentId": ["shp_1"], "orderId": "ord_1" })
        )),
        Some(Err(Stop::Stall("shipmentId")))
    );
}

#[test]
fn a_support_request_records_its_order_or_looks_it_up() {
    let opened = steps(
        SUPPORT_OPENED,
        json!({ "supportRequestId": "sup_1", "orderId": "ord_1" }),
    );
    assert_eq!(
        opened.support,
        Some(SupportStep::Record(Statement {
            sql: SUPPORT_RECORD_SQL,
            values: vec![s("sup_1"), s("ord_1"), s(AT)],
        }))
    );
    for data in [
        json!({ "supportRequestId": "sup_1" }),
        json!({ "supportRequestId": "sup_1", "orderId": "" }),
        json!({ "supportRequestId": "sup_1", "orderId": { "id": 1 } }),
    ] {
        assert_eq!(
            steps(SUPPORT_RESOLVED, data).support,
            Some(SupportStep::Lookup("sup_1".into()))
        );
    }
    // A non-string request id records nothing; the fact's own order still counts.
    let numeric = steps(
        SUPPORT_CANCELLED,
        json!({ "supportRequestId": 3, "orderId": "ord_3" }),
    );
    assert_eq!((numeric.support, numeric.order), (None, s("ord_3")));
}

#[test]
fn a_review_is_recorded_withdrawn_or_looked_up() {
    let data = json!({
        "reviewId": "rev_1",
        "orderId": "ord_1",
        "authorAccountId": "acc_b",
        "subjectAccountId": "acc_s",
        "authorRole": "buyer",
        "submittedAt": AT,
    });
    let submitted = steps(REVIEW_SUBMITTED, data);
    assert_eq!(submitted.source, "marketplace");
    assert_eq!(
        submitted.submitted,
        Some(Statement {
            sql: REVIEW_SUBMITTED_SQL,
            values: vec![
                s("rev_1"),
                s("ord_1"),
                s("acc_b"),
                s("acc_s"),
                s("buyer"),
                s(AT)
            ],
        })
    );
    assert_eq!(submitted.review, s("rev_1"));
    let withdrawn = steps(
        REVIEW_WITHDRAWN,
        json!({ "reviewId": "rev_1", "withdrawnAt": AT }),
    );
    assert_eq!(
        withdrawn.withdrawn,
        Some(Statement {
            sql: REVIEW_WITHDRAWN_SQL,
            values: vec![s("rev_1"), s(AT)],
        })
    );
    // Only a string review id is looked up; the withdrawal binds it either way.
    let numeric = steps(REVIEW_WITHDRAWN, json!({ "reviewId": 4 }));
    assert_eq!(numeric.review, None);
    assert_eq!(numeric.withdrawn.unwrap().values, vec![s("4"), None]);
    assert_eq!(
        steps(HOLD_PLACED, json!({ "reviewId": "rev_2" })).review,
        s("rev_2")
    );
}

fn slot(role: &str) -> Value {
    json!({
        "authorRole": role,
        "eligibleAt": AT,
        "effectiveDeadlineAt": "2026-12-31T00:00:00+05:30",
        "submissionState": "allowed",
        "held": false,
        "activeReviewId": "rev_1",
        "activeReviewRevealedAt": "2026-12-02T00:00:00.123456Z",
    })
}

fn changed() -> Value {
    json!({
        "factSchemaVersion": 1,
        "orderId": "ord_1",
        "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s",
        "generation": "12",
        "sourceGeneration": "src_3",
        "provenance": { "ordering": "1", "fulfillment": "0", "support": "9223372036854775807", "marketplace": "4" },
        "generatedAt": AT,
        "buyerToSeller": slot("buyer"),
        "sellerToBuyer": null,
    })
}

fn with(mut value: Value, path: &[&str], member: Value) -> Value {
    let mut at = &mut value;
    for key in &path[..path.len() - 1] {
        at = &mut at[*key];
    }
    at[path[path.len() - 1]] = member;
    value
}

#[test]
fn a_valid_opportunity_stores_its_fact() {
    let statement = opportunity(changed()).unwrap();
    assert_eq!(statement.sql, OPPORTUNITY_SQL);
    assert_eq!(statement.values[..3], [s("ord_1"), s("12"), s("9")]);
    assert_eq!(
        serde_json::from_str::<Value>(statement.values[3].as_deref().unwrap()).unwrap(),
        changed()
    );
    assert_eq!(statement.values[4], s("true"));
    assert_eq!(
        changed_v1(&with(changed(), &["sellerToBuyer"], slot("seller"))),
        Ok(true)
    );
}

#[test]
fn an_invalid_opportunity_stores_no_fact_and_keeps_a_position_generation() {
    for (path, member) in [
        (&["factSchemaVersion"][..], json!(2)),
        (&["buyerAccountId"], json!("")),
        (&["sellerAccountId"], json!("x".repeat(257))),
        (&["generation"], json!("0")),
        (&["sourceGeneration"], json!(3)),
        (&["provenance", "support"], json!("9223372036854775808")),
        (&["provenance", "ordering"], json!("01")),
        (&["generatedAt"], json!("2026-12-01T00:00:00.000")),
        (&["generatedAt"], json!("2026-12-01T00:00:00.1234567Z")),
        (&["buyerToSeller", "authorRole"], json!("seller")),
        (&["buyerToSeller", "submissionState"], json!("open")),
        (&["buyerToSeller", "held"], json!("false")),
        (&["buyerToSeller", "activeReviewId"], json!(null)),
        (&["buyerToSeller", "activeReviewRevealedAt"], json!("soon")),
        (&["buyerToSeller", "extra"], json!(1)),
    ] {
        let fact = with(changed(), path, member);
        assert_eq!(changed_v1(&fact), Ok(false), "{path:?}");
        let statement = opportunity(fact).unwrap();
        assert_eq!(statement.values[3], None);
        assert_eq!(statement.values[4], s("false"));
    }
    // A slot with no active review and no reveal is valid.
    let quiet = with(
        with(changed(), &["buyerToSeller", "activeReviewId"], json!(null)),
        &["buyerToSeller", "activeReviewRevealedAt"],
        json!(null),
    );
    assert_eq!(changed_v1(&quiet), Ok(true));
    // An invalid fact keeps a position-shaped generation, else "0".
    let bad = json!({ "orderId": "ord_2", "generation": "7" });
    assert_eq!(opportunity(bad).unwrap().values[..2], [s("ord_2"), s("7")]);
    let bad = json!({ "orderId": "ord_2", "generation": 7 });
    assert_eq!(opportunity(bad).unwrap().values[1], s("0"));
}

#[test]
fn an_opportunity_without_an_order_throws_and_an_unevaluated_time_stalls() {
    for order in [json!(null), json!(""), json!(3)] {
        assert_eq!(
            opportunity(json!({ "orderId": order })),
            Err(Stop::Throw("orderId"))
        );
    }
    // The pattern matches, but this port does not evaluate V8's answer.
    for time in [
        "2026-02-30T00:00:00Z",
        "2026-12-01T24:00:00Z",
        "0999-12-01T00:00:00Z",
    ] {
        assert_eq!(
            changed_v1(&with(changed(), &["generatedAt"], json!(time))),
            Err(Stop::Stall("instant"))
        );
    }
    // A failing earlier member is decided before the time is read.
    let early = with(
        with(changed(), &["generatedAt"], json!("2026-02-30T00:00:00Z")),
        &["generation"],
        json!("0"),
    );
    assert_eq!(changed_v1(&early), Ok(false));
}

#[test]
fn positions_are_canonical_bigint_decimals() {
    for ok in ["0", "1", "9223372036854775807"] {
        assert!(is_position(ok), "{ok}");
    }
    for bad in [
        "",
        "00",
        "01",
        "-1",
        "1.0",
        "9223372036854775808",
        "99999999999999999999",
        " 1",
    ] {
        assert!(!is_position(bad), "{bad}");
    }
}

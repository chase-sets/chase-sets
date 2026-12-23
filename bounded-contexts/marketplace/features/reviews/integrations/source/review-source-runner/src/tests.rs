use super::*;
use crate::eligibility::{Clock, Direction, Refused, Support, decide, transition};
use crate::notify::{OPPORTUNITY, REMINDER, Role, display_reference, message};
use serde_json::json;

const AT: &str = "2026-12-01T10:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(v: &str) -> Option<String> {
    Some(v.into())
}

fn planned(kind: &str, payload: Value) -> Step {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

/// Each group's entry points run the projection holding that group's
/// contract, so a host attesting `postgres::replay` attests what it runs.
#[cfg(feature = "native-postgres")]
#[test]
fn each_group_runs_its_own_replay() {
    for (group, replay) in [
        (Group::Orders, &ORDER_REPLAY),
        (Group::Shipments, &SHIPMENT_REPLAY),
        (Group::Support, &SUPPORT_REPLAY),
    ] {
        assert_eq!(postgres::replay(group).checkpoint, replay.checkpoint);
        assert_eq!(postgres::replay(group).subscription, replay.subscription);
        assert_eq!(postgres::replay(group).lease, replay.lease);
    }
}

/// Each replay is the incumbent subscription as Marketplace's worker graph
/// and context declare it, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_and_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    for replay in [ORDER_REPLAY, SHIPMENT_REPLAY, SUPPORT_REPLAY] {
        assert!(replay.valid());
        assert_eq!(
            replay.checkpoint,
            format!(
                "{}:{}:v{}",
                replay.projection, replay.source, replay.version
            )
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:marketplace.{}", replay.projection)
        );
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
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
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut types = replay.event_types.to_vec();
        types.sort_unstable();
        assert_eq!(handlers, types);
        let groups: Vec<&Value> = context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
        assert_eq!(groups[0]["sourceContextNames"], json!([replay.source]));
        let owned = OWNED_TABLES
            .iter()
            .find(|(p, _)| *p == replay.projection)
            .unwrap()
            .1;
        assert_eq!(groups[0]["ownedTables"], json!([owned]));
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
    }
    let index = include_str!("../../../../../../index.ts");
    for wiring in [
        "\"ordering.marketplace-review-order-source-projection\": () =>\n            buildReviewOrderSourceProjectionHandlers(services.db, { outbox: services.notificationOutbox }),",
        "\"fulfillment.marketplace-review-shipment-source-projection\": () =>\n            buildReviewShipmentSourceProjectionHandlers(services.db, {\n              onDeliveredShipment: services.reviews.recordDeliveredShipmentReviewEligibility,",
        "\"platform-operations.marketplace-review-support-source-projection\": () =>\n            buildReviewSupportSourceProjectionHandlers(services.db, { outbox: services.notificationOutbox }),",
    ] {
        assert_eq!(index.matches(wiring).count(), 1, "{wiring}");
    }
}

/// The statements are the incumbent's text, and the values and follow-ups
/// they are pinned with here are the incumbent's lines.
#[test]
fn the_statements_and_pinned_lines_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let sync = include_str!("../../eligibility-sync.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let queries = include_str!("../../../../read-model/queries.ts");
    let outbox =
        include_str!("../../../../../../../../infrastructure/notification-outbox/index.ts");
    let quoted = |sql: &str| format!("`{sql}`");
    for (file, sqls) in [
        (
            source,
            vec![
                ORDER_CREATED_SQL,
                ORDER_PENDING_SQL,
                ORDER_CANCELLED_SQL,
                ORDER_READY_SQL,
                SHIPMENT_CREATED_SQL,
                SHIPMENT_DISPATCHED_SQL,
                SHIPMENT_DELIVERED_SQL,
                SHIPMENT_RETURNED_SQL,
                SHIPMENT_EXCEPTION_SQL,
                SUPPORT_OPENED_SQL,
                SUPPORT_CANCELLED_SQL,
                SUPPORT_RESOLVED_SQL,
                REMEDY_SQL,
                REMEDY_ORDER_SQL,
            ],
        ),
        (
            sync,
            vec![
                ORDER_READ_SQL,
                DELIVERED_READ_SQL,
                SUPPORT_READ_SQL,
                CLOCK_READ_SQL,
                ELIGIBILITY_UPSERT_SQL,
                ELIGIBILITY_DELETE_SQL,
                SUBJECT_READ_SQL,
            ],
        ),
        (runtime, vec![DELIVERED_ORDER_SQL]),
        (queries, vec![BUYER_EMAIL_SQL]),
    ] {
        for sql in sqls {
            assert_eq!(file.matches(&quoted(sql)).count(), 1, "{sql}");
        }
    }
    assert_eq!(
        outbox
            .matches(&quoted(
                &OUTBOX_SQL.replace("notification_outbox", "${tableName}")
            ))
            .count(),
        1
    );
    for (file, pinned) in [
        (
            outbox,
            "const DEFAULT_TABLE_NAME = \"notification_outbox\";",
        ),
        (outbox, "const DEFAULT_MAX_ATTEMPTS = 5;"),
        (
            outbox,
            "const recordedAt = now().toISOString();\n      const availableAt = input.availableAt ?? recordedAt;",
        ),
        (
            sync,
            "      sourceGlobalPosition: \"0\",\n      projectionName: \"marketplace-review-eligibility-notify\",\n      occurredAt: params.updatedAt,",
        ),
        (
            sync,
            "    const isNewGrant = existingClock === null && clock.submissionState === \"allowed\";",
        ),
        (
            sync,
            "    params.direction.transactionEligibility === \"eligible\" &&\n    (params.direction.submissionState !== \"held\" || params.direction.reasonCode === \"support-request-open\")",
        ),
        (
            runtime,
            "         WHERE shipment_id = $1\n           AND status = 'delivered'`,\n        [params.shipmentId],\n      );\n      const orderId = shipmentResult.rows[0]?.order_id;\n      if (!orderId) {\n        return;\n      }",
        ),
        (
            runtime,
            "await syncReviewEligibilityForOrder(deps.db, orderId, params.deliveredAt, { outbox: notificationOutbox });",
        ),
        (
            source,
            "await syncReviewEligibilityForOrder(db, data.orderId, event.timing.recordedAt, notify);",
        ),
        (
            source,
            "        [data.orderId, data.cancelledAt],\n      );\n\n      await syncReviewEligibilityForOrder(db, data.orderId, data.cancelledAt, notify);",
        ),
        (
            source,
            "        [data.supportRequestId, data.orderId, data.cancelledAt],\n      );\n\n      await syncReviewEligibilityForOrder(db, data.orderId, data.cancelledAt, notify);",
        ),
        (
            source,
            "await syncReviewEligibilityForOrder(db, data.orderId, data.openedAt, notify);",
        ),
        (
            source,
            "await syncReviewEligibilityForOrder(db, data.orderId, data.resolution.resolvedAt, notify);",
        ),
        (
            source,
            "      if (orderId) {\n        await syncReviewEligibilityForOrder(db, orderId, data.occurredAt, notify);",
        ),
        (source, "        await options.onDeliveredShipment?.(data);"),
        (source, "data.shippingDestinationSnapshot?.email ?? null,"),
        (
            source,
            "reviewDirections.length > 0 ? reviewDirections : [\"buyer-to-seller\", \"seller-to-buyer\"],",
        ),
        (
            source,
            "typeof data.resolution.responsibility === \"string\" ? data.resolution.responsibility : null,",
        ),
        (
            source,
            "[data.supportRequestId, remedyId, coverageId, data.remedy.kind, data.occurredAt],",
        ),
    ] {
        assert_eq!(file.matches(pinned).count(), 1, "{pinned}");
    }
    // Two order and three support handlers sync, plus the remedy's.
    assert_eq!(
        source
            .matches("await syncReviewEligibilityForOrder(")
            .count(),
        6
    );
}

/// Constants, vocabularies and templates are the incumbent's.
#[test]
fn constants_and_templates_are_the_incumbent_text() {
    let common = include_str!("../../../../domain/common.ts");
    let clock = include_str!("../../../../domain/review-clock.ts");
    let locale = include_str!("../../../localization/locales/en.ts");
    // The incumbent's `t()` reads the aggregated catalog, not the feature file.
    let catalog = include_str!("../../../../../../../../contracts/localization/locales/en.ts");
    let key = "reputation.features.reviews.integrations.notifications.notificationIntents.reviewOpportunity";
    let reminder =
        "reputation.features.reviews.integrations.notifications.notificationIntents.reviewReminder";
    let coverage =
        include_str!("../../../../../../../../contracts/primitives/platform-coverage.ts");
    let money = include_str!("../../../../../../../../contracts/primitives/money.ts");
    let reference =
        include_str!("../../../../../../../../contracts/primitives/display-reference.ts");
    let disposition = include_str!("../../../../domain/directional-review-disposition.ts");
    for (file, pinned) in [
        (
            common,
            format!(
                "export const REVIEW_WINDOW_DAYS = {};",
                eligibility::REVIEW_WINDOW_DAYS
            ),
        ),
        (
            clock,
            format!(
                "export const REVIEW_RESUME_MINIMUM_DAYS = {};",
                eligibility::RESUME_MINIMUM_MS / 86_400_000
            ),
        ),
        (locale, format!("    {:?},", OPPORTUNITY.title)),
        (locale, format!("    {:?},", OPPORTUNITY.body)),
        (
            catalog,
            format!("  \"{key}.title\": {:?},", OPPORTUNITY.title),
        ),
        (
            catalog,
            format!("  \"{key}.body\": {:?},", OPPORTUNITY.body),
        ),
        (locale, format!("    {:?},", REMINDER.title)),
        (locale, format!("    {:?},", REMINDER.body)),
        (
            catalog,
            format!("  \"{reminder}.title\": {:?},", REMINDER.title),
        ),
        (
            catalog,
            format!("  \"{reminder}.body\": {:?},", REMINDER.body),
        ),
        (
            coverage,
            format!(
                "export const buyerRemedyKinds = {:?} as const;",
                remedy::REMEDY_KINDS
            ),
        ),
        (
            coverage,
            format!(
                "export const liabilityFundingKinds = {:?} as const;",
                remedy::FUNDING_KINDS
            ),
        ),
        (
            coverage,
            format!(
                "export const returnDirectives = {:?} as const;",
                remedy::RETURN_DIRECTIVES
            ),
        ),
        (
            money,
            "export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;".to_owned(),
        ),
        (
            money,
            "const MONEY_DECIMAL_PATTERN = /^\\d+(?:\\.\\d{1,2})?$/;".to_owned(),
        ),
        (
            reference,
            "export const DISPLAY_REFERENCE_DEFAULT_SUFFIX_LENGTH = 8;".to_owned(),
        ),
        (
            reference,
            "const CROCKFORD_ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/i;".to_owned(),
        ),
    ] {
        assert_eq!(file.matches(&pinned).count(), 1, "{pinned}");
    }
    assert_eq!(remedy::MONEY_MAX_CENTS, 999_999_999_999);
    for trigger in remedy::REFUND_TRIGGERS {
        assert!(coverage.contains(&format!("  {trigger:?},")), "{trigger}");
    }
    for (prefix, display) in notify::DISPLAY_PREFIXES {
        assert!(
            reference.contains(&format!("  {prefix}: {display:?},")),
            "{prefix}"
        );
    }
    for responsibility in eligibility::RESPONSIBILITIES {
        assert!(
            disposition.contains(&format!("  {responsibility:?},")),
            "{responsibility}"
        );
    }
}

#[test]
fn order_facts_bind_and_sync_as_the_incumbent_does() {
    let created = planned(
        ORDER_CREATED,
        json!({"orderId": "ord_1", "buyerAccountId": "acc_b", "sellerAccountId": "acc_s", "shippingDestinationSnapshot": {"email": " b@example.com "}}),
    );
    assert_eq!(created.sql, ORDER_CREATED_SQL);
    assert_eq!(
        created.values,
        [
            s("ord_1"),
            s("acc_b"),
            s("acc_s"),
            s(AT),
            s(" b@example.com ")
        ]
    );
    assert_eq!(
        created.then,
        Then::Sync {
            order: s("ord_1"),
            at: s(AT)
        }
    );
    // A primitive or array snapshot has no email; a numeric one binds its text.
    for (snapshot, email) in [
        (json!("x"), None),
        (json!([1]), None),
        (json!(null), None),
        (json!({"email": 5}), s("5")),
    ] {
        let step = planned(
            ORDER_CREATED,
            json!({"orderId": "ord_1", "shippingDestinationSnapshot": snapshot}),
        );
        assert_eq!(step.values[4], email);
    }
    let pending = planned(
        ORDER_PENDING,
        json!({"orderId": "ord_1", "pendingPaymentAt": AT}),
    );
    assert_eq!(
        (pending.values, pending.then),
        (vec![s("ord_1"), s(AT)], Then::None)
    );
    let cancelled = planned(
        ORDER_CANCELLED,
        json!({"orderId": "ord_1", "cancelledAt": AT}),
    );
    assert_eq!(
        cancelled.then,
        Then::Sync {
            order: s("ord_1"),
            at: s(AT)
        }
    );
    let ready = planned(
        ORDER_READY,
        json!({"orderId": 7, "readyForFulfillmentAt": true}),
    );
    assert_eq!(
        (ready.values, ready.then),
        (vec![s("7"), s("true")], Then::None)
    );
    // A missing order id or time binds NULL; the sync then reads no order.
    assert_eq!(
        planned(ORDER_CANCELLED, json!({})).then,
        Then::Sync {
            order: None,
            at: None
        }
    );
    // The sync would use a non-string order id or time; this port stalls.
    assert_eq!(
        plan(&fact(ORDER_CANCELLED, json!({"orderId": 7}))),
        Err(Stop::Bind("orderId"))
    );
    assert_eq!(
        plan(&fact(
            ORDER_CANCELLED,
            json!({"orderId": "ord_1", "cancelledAt": 1})
        )),
        Err(Stop::Bind("cancelledAt"))
    );
    assert_eq!(
        plan(&fact(ORDER_CREATED, json!({"orderId": [1]}))),
        Err(Stop::Bind("orderId"))
    );
    assert_eq!(plan(&fact(ORDER_CREATED, json!([1]))), Err(Stop::Data));
    assert_eq!(plan(&fact("ordering.order.paid", json!(5))), Ok(None));
}

#[test]
fn shipment_facts_bind_and_delivery_looks_up_its_order() {
    let created = planned(
        SHIPMENT_CREATED,
        json!({"shipmentId": "shp_1", "orderId": "ord_1", "createdAt": AT}),
    );
    assert_eq!(created.values, [s("shp_1"), s("ord_1"), s(AT)]);
    for (kind, key, sql) in [
        (SHIPMENT_DISPATCHED, "dispatchedAt", SHIPMENT_DISPATCHED_SQL),
        (SHIPMENT_RETURNED, "returnedAt", SHIPMENT_RETURNED_SQL),
        (SHIPMENT_EXCEPTION, "raisedAt", SHIPMENT_EXCEPTION_SQL),
    ] {
        let step = planned(kind, json!({"shipmentId": "shp_1", key: AT}));
        assert_eq!(
            (step.sql, step.values, step.then),
            (sql, vec![s("shp_1"), s(AT)], Then::None)
        );
    }
    let delivered = planned(
        SHIPMENT_DELIVERED,
        json!({"shipmentId": "shp_1", "deliveredAt": AT}),
    );
    assert_eq!(delivered.values, [s("shp_1"), s(AT)]);
    assert_eq!(
        delivered.then,
        Then::Delivered {
            shipment: s("shp_1"),
            at: s(AT)
        }
    );
}

#[test]
fn support_facts_bind_directions_resolutions_and_remedies() {
    let opened = |directions: Value| {
        plan(&fact(
            SUPPORT_OPENED,
            json!({"supportRequestId": "sr_1", "orderId": "ord_1", "openedAt": AT, "reviewDirections": directions}),
        ))
    };
    let both = "{\"buyer-to-seller\",\"seller-to-buyer\"}";
    for (directions, literal) in [
        (json!(null), both),
        (json!([]), both),
        (json!(["other", 1]), both),
        (json!(["seller-to-buyer"]), "{\"seller-to-buyer\"}"),
        (
            json!(["buyer-to-seller", "buyer-to-seller"]),
            "{\"buyer-to-seller\",\"buyer-to-seller\"}",
        ),
    ] {
        let step = opened(directions).unwrap().unwrap();
        assert_eq!(step.values, [s("sr_1"), s("ord_1"), s(AT), s(literal)]);
        assert_eq!(
            step.then,
            Then::Sync {
                order: s("ord_1"),
                at: s(AT)
            }
        );
    }
    // A non-array has no `filter`.
    for directions in [json!("buyer-to-seller"), json!({}), json!(1), json!(true)] {
        assert_eq!(opened(directions), Err(Stop::Poison));
    }
    let resolved = |resolution: Value| {
        plan(&fact(
            SUPPORT_RESOLVED,
            json!({"supportRequestId": "sr_1", "orderId": "ord_1", "resolution": resolution}),
        ))
    };
    let step =
        resolved(json!({"responsibility": "Seller", "resolutionType": "refund", "resolvedAt": AT}))
            .unwrap()
            .unwrap();
    // Any string responsibility is stored; the decision recognizes it later.
    assert_eq!(
        step.values,
        [s("sr_1"), s("ord_1"), s("Seller"), s("refund"), s(AT)]
    );
    assert_eq!(
        step.then,
        Then::Sync {
            order: s("ord_1"),
            at: s(AT)
        }
    );
    let primitive = resolved(json!("closed")).unwrap().unwrap();
    assert_eq!(primitive.values[2..], [None, None, None]);
    assert_eq!(
        resolved(json!({"responsibility": 1}))
            .unwrap()
            .unwrap()
            .values[2],
        None
    );
    assert_eq!(resolved(Value::Null), Err(Stop::Poison));
    assert_eq!(plan(&fact(SUPPORT_RESOLVED, json!({}))), Err(Stop::Poison));
    let cancelled = planned(
        SUPPORT_CANCELLED,
        json!({"supportRequestId": "sr_1", "orderId": "ord_1", "cancelledAt": AT}),
    );
    assert_eq!(cancelled.values, [s("sr_1"), s("ord_1"), s(AT)]);
}
fn remedy_payload() -> Value {
    json!({
        "factSchemaVersion": 1,
        "supportRequestId": " sr_1 ",
        "remedyId": "rmd_1",
        "idempotencyKey": "k",
        "causationId": null,
        "policyVersion": "p1",
        "occurredAt": " 2026-12-01T10:00:00.000Z ",
        "coverageId": " cov_1 ",
        "remedy": {"kind": "partial-refund", "amount": "10.5", "currencyCode": " USD "},
        "allocation": {"sellerFundedAmount": "4.50", "platformFundedAmount": "6", "currencyCode": "usd", "fundingKind": "split"},
        "returnDirective": "no-return",
        "refundTrigger": "immediate",
        "reasonCode": "r",
    })
}

#[test]
fn a_remedy_is_written_only_when_every_check_passes() {
    let step = planned(REMEDY_AUTHORIZED, remedy_payload());
    assert_eq!(
        step.values,
        [
            s("sr_1"),
            s("rmd_1"),
            s("cov_1"),
            s("partial-refund"),
            s(AT)
        ]
    );
    assert_eq!(
        step.then,
        Then::Remedy {
            support: "sr_1".into(),
            at: AT.into()
        }
    );
    let with = |pointer: &str, value: Value| {
        let mut payload = remedy_payload();
        *payload.pointer_mut(pointer).unwrap() = value;
        plan(&fact(REMEDY_AUTHORIZED, payload))
    };
    // A seller-funded allocation carries no coverage; a blank one is none.
    let mut seller = remedy_payload();
    seller["allocation"] =
        json!({"sellerFundedAmount": "10.50", "platformFundedAmount": "0", "currencyCode": "USD"});
    seller["coverageId"] = json!("  ");
    assert_eq!(
        plan(&fact(REMEDY_AUTHORIZED, seller.clone()))
            .unwrap()
            .unwrap()
            .values[2],
        None
    );
    seller["coverageId"] = json!("cov_1");
    assert_eq!(plan(&fact(REMEDY_AUTHORIZED, seller)), Err(Stop::Poison));
    for (pointer, value) in [
        ("/factSchemaVersion", json!("1")),
        ("/factSchemaVersion", json!(2)),
        ("/supportRequestId", json!(" ")),
        ("/remedyId", json!("rem_1")),
        ("/idempotencyKey", json!(1)),
        ("/causationId", json!("")),
        ("/policyVersion", Value::Null),
        ("/occurredAt", json!("infinity")),
        ("/occurredAt", json!(1)),
        ("/coverageId", json!("c_1")),
        ("/coverageId", Value::Null),
        ("/remedy", Value::Null),
        ("/remedy", json!("x")),
        ("/remedy/kind", json!("replacement")),
        ("/remedy/amount", json!("0")),
        ("/remedy/amount", json!("10.505")),
        ("/remedy/amount", json!("1e1")),
        ("/remedy/amount", json!(10.5)),
        ("/remedy/currencyCode", json!("usdx")),
        ("/allocation", Value::Null),
        ("/allocation/currencyCode", json!("eur")),
        ("/allocation/sellerFundedAmount", json!("4.49")),
        ("/allocation/fundingKind", json!("platform-funded")),
        ("/returnDirective", json!("keep")),
        ("/refundTrigger", json!(1)),
        ("/reasonCode", json!("")),
    ] {
        assert_eq!(
            with(pointer, value.clone()),
            Err(Stop::Poison),
            "{pointer} {value}"
        );
    }
    // An unknown declared funding kind is ignored, as is a causation id.
    assert!(with("/allocation/fundingKind", json!("other")).is_ok());
    assert!(with("/causationId", json!("evt_0")).is_ok());
    // A sum over the cap throws before the comparison.
    let mut over = remedy_payload();
    over["remedy"]["amount"] = json!("9999999999.99");
    over["allocation"]["sellerFundedAmount"] = json!("9999999999.99");
    over["allocation"]["platformFundedAmount"] = json!("0.01");
    assert_eq!(plan(&fact(REMEDY_AUTHORIZED, over)), Err(Stop::Poison));
    // A time this port does not evaluate stalls, unless another check throws.
    assert_eq!(with("/occurredAt", json!("2026-12-01")), Err(Stop::Time));
    let mut both = remedy_payload();
    both["occurredAt"] = json!("2026-12-01");
    both["reasonCode"] = json!(" ");
    assert_eq!(plan(&fact(REMEDY_AUTHORIZED, both)), Err(Stop::Poison));
}

#[test]
fn money_reads_as_money_to_cents() {
    for (text, cents) in [
        ("0", Some(0)),
        (" 1.5 ", Some(150)),
        ("001.05", Some(105)),
        ("9999999999.99", Some(999_999_999_999)),
        ("10000000000", None),
        ("1.", None),
        (".5", None),
        ("-1", None),
        ("1.234", None),
        ("\u{661}", None),
        ("1000000000000000000000", None),
    ] {
        assert_eq!(remedy::cents(Some(&json!(text))), cents, "{text}");
    }
}

fn support(
    status: &str,
    responsibility: Option<&str>,
    kind: Option<&str>,
    at: Option<&str>,
) -> Support {
    Support {
        status: status.into(),
        responsibility: responsibility.map(str::to_owned),
        resolution_type: kind.map(str::to_owned),
        resolved_at: at.map(str::to_owned),
    }
}

const DELIVERED: &str = "2026-11-20 10:00:00+00";
const CANCELLED: &str = "2026-11-21 10:00:00+00";

#[test]
fn the_decision_keeps_or_deletes_each_direction() {
    let eligible = |at: &str| Direction::Eligible(at.into());
    let both = |b, s| eligibility::Decision {
        buyer_to_seller: b,
        seller_to_buyer: s,
    };
    // Delivery makes both eligible; an open request holds but keeps them.
    assert_eq!(
        decide(Some(AT), Some(DELIVERED), None, &[]),
        Ok(both(eligible(DELIVERED), eligible(DELIVERED)))
    );
    assert_eq!(
        decide(
            Some(AT),
            Some(DELIVERED),
            None,
            &[support("open", None, None, None)]
        ),
        Ok(both(eligible(DELIVERED), eligible(DELIVERED)))
    );
    // Not delivered, or an unrecognized fact, deletes both.
    assert_eq!(
        decide(Some(AT), None, None, &[]),
        Ok(both(Direction::Delete, Direction::Delete))
    );
    for row in [
        support("escalated", None, None, None),
        support("resolved", Some("Seller"), None, Some(DELIVERED)),
        support("resolved", None, None, None),
        support("resolved", None, None, Some("infinity")),
    ] {
        assert_eq!(
            decide(Some(AT), Some(DELIVERED), None, std::slice::from_ref(&row)),
            Ok(both(Direction::Delete, Direction::Delete)),
            "{row:?}"
        );
    }
    // A cancellation is reviewable by the buyer only once a seller-responsible
    // cancel-order resolution is established, from the later of the two times.
    assert_eq!(
        decide(Some(AT), Some(DELIVERED), Some(CANCELLED), &[]),
        Ok(both(Direction::Delete, Direction::Delete))
    );
    let early = "2026-11-19 10:00:00+00";
    let late = "2026-11-22 10:00:00+00";
    let seller = |at| support("resolved", Some("seller"), Some("cancel-order"), Some(at));
    assert_eq!(
        decide(
            Some(AT),
            None,
            Some(CANCELLED),
            &[seller(late), seller(early)]
        ),
        Ok(both(eligible(CANCELLED), Direction::Delete))
    );
    assert_eq!(
        decide(Some(AT), None, Some(CANCELLED), &[seller(late)]),
        Ok(both(eligible(late), Direction::Delete))
    );
    // Another responsibility, even an undetermined one, withholds it.
    assert_eq!(
        decide(
            Some(AT),
            None,
            Some(CANCELLED),
            &[
                seller(late),
                support("resolved", None, Some("refund"), Some(late))
            ]
        ),
        Ok(both(Direction::Delete, Direction::Delete))
    );
    // A cancel-order resolution alone cancels without an order cancellation.
    assert_eq!(
        decide(
            Some(AT),
            Some(DELIVERED),
            None,
            &[support(
                "resolved",
                Some("buyer"),
                Some("cancel-order"),
                Some(late)
            )]
        ),
        Ok(both(Direction::Delete, Direction::Delete))
    );
    // Invalid times throw; NaN dominates a form this port does not read.
    assert_eq!(
        decide(None, Some(DELIVERED), None, &[]),
        Err(Refused::Throw)
    );
    assert_eq!(
        decide(Some("infinity"), None, None, &[]),
        Err(Refused::Throw)
    );
    assert_eq!(
        decide(Some("2026-12-01"), Some("infinity"), None, &[]),
        Err(Refused::Throw)
    );
    assert_eq!(
        decide(Some("2026-12-01"), Some(DELIVERED), None, &[]),
        Err(Refused::Unknown)
    );
    assert_eq!(
        decide(
            Some(AT),
            Some(DELIVERED),
            None,
            &[support("resolved", None, None, Some("2026-11-19"))]
        ),
        Err(Refused::Unknown)
    );
}
fn stored(state: &str, deadline: &str, paused: Option<i64>, cycle: i64) -> Clock {
    Clock {
        eligible_at: DELIVERED.into(),
        effective_deadline_at: deadline.into(),
        submission_state: state.into(),
        hold_started_at: paused.map(|_| "2026-11-25 10:00:00+00".into()),
        paused_remaining_ms: paused,
        reminder_armed_at: DELIVERED.into(),
        reminder_notified_at: Some("2026-11-27 10:00:00+00".into()),
        hold_cycle: cycle,
    }
}

#[test]
fn the_clock_transitions_as_the_incumbent_does() {
    // 2026-11-20 10:00 plus 60 days, and what remains of it at AT.
    let deadline = "2027-01-19T10:00:00.000Z";
    let remaining = 49 * 86_400_000;
    let fresh = transition(None, DELIVERED, false, AT).unwrap();
    assert_eq!(
        fresh,
        Clock {
            eligible_at: DELIVERED.into(),
            effective_deadline_at: deadline.into(),
            submission_state: "allowed".into(),
            hold_started_at: None,
            paused_remaining_ms: None,
            reminder_armed_at: DELIVERED.into(),
            reminder_notified_at: None,
            hold_cycle: 0,
        }
    );
    let held = transition(None, DELIVERED, true, AT).unwrap();
    assert_eq!(
        (
            held.submission_state.as_str(),
            held.hold_started_at.as_deref(),
            held.paused_remaining_ms,
            held.hold_cycle
        ),
        ("held", Some(AT), Some(remaining), 1)
    );
    let late = "2027-02-01T00:00:00.000Z";
    assert_eq!(
        transition(None, DELIVERED, true, late)
            .unwrap()
            .submission_state,
        "expired"
    );
    assert_eq!(
        transition(None, DELIVERED, false, late)
            .unwrap()
            .submission_state,
        "expired"
    );
    // A stored clock keeps its own text, eligibility and reminder state.
    let allowed = stored("allowed", "2027-01-19 10:00:00+00", None, 2);
    assert_eq!(
        transition(Some(&allowed), CANCELLED, false, AT).unwrap(),
        allowed
    );
    assert_eq!(
        transition(Some(&allowed), CANCELLED, true, AT).unwrap(),
        Clock {
            submission_state: "held".into(),
            hold_started_at: Some(AT.into()),
            paused_remaining_ms: Some(remaining),
            hold_cycle: 3,
            ..allowed.clone()
        }
    );
    assert_eq!(
        transition(Some(&allowed), CANCELLED, false, late)
            .unwrap()
            .submission_state,
        "expired"
    );
    let expired = transition(Some(&allowed), CANCELLED, true, late).unwrap();
    assert_eq!(
        (
            expired.submission_state.as_str(),
            expired.paused_remaining_ms
        ),
        ("expired", None)
    );
    for state in ["held", "expired"] {
        let kept = stored(state, "2027-01-19 10:00:00+00", Some(5), 1);
        assert_eq!(transition(Some(&kept), CANCELLED, true, AT).unwrap(), kept);
    }
    // Releasing a hold resumes with at least fourteen days and re-arms.
    let paused = stored("held", "2027-01-19 10:00:00+00", Some(86_400_000), 1);
    assert_eq!(
        transition(Some(&paused), CANCELLED, false, AT).unwrap(),
        Clock {
            effective_deadline_at: "2026-12-15T10:00:00.000Z".into(),
            submission_state: "allowed".into(),
            hold_started_at: None,
            paused_remaining_ms: None,
            reminder_armed_at: AT.into(),
            reminder_notified_at: None,
            ..paused.clone()
        }
    );
    let long = stored("held", "2027-01-19 10:00:00+00", Some(remaining), 1);
    assert_eq!(
        transition(Some(&long), CANCELLED, false, AT)
            .unwrap()
            .effective_deadline_at,
        deadline
    );
    for spent in [None, Some(0)] {
        let spent = stored("held", "2027-01-19 10:00:00+00", spent, 1);
        assert_eq!(
            transition(Some(&spent), CANCELLED, false, AT)
                .unwrap()
                .submission_state,
            "expired"
        );
    }
    // A stored deadline or pause this port cannot read stalls.
    assert_eq!(
        transition(
            Some(&stored("allowed", "infinity", None, 0)),
            CANCELLED,
            false,
            AT
        ),
        Err(Refused::Unknown)
    );
    assert_eq!(
        transition(
            Some(&stored("held", "2027-01-19 10:00:00+00", Some(1 << 53), 0)),
            CANCELLED,
            false,
            AT
        ),
        Err(Refused::Unknown)
    );
}

/// Pinned from the incumbent's `JSON.stringify` and `deriveDisplayReferenceOrRaw`.
#[test]
fn the_message_is_the_incumbent_json() {
    let order = "ord_01jabcdefghjkmnpqrstvwxyz0";
    let m = message(
        &OPPORTUNITY,
        order,
        "acc_b\u{e9}",
        Role::Buyer,
        Some("Seller \"S\""),
        Some(" b@example.com "),
        AT,
    )
    .unwrap();
    assert_eq!(
        m.message_json,
        "{\"messageType\":\"marketplace.review.opportunity\",\"criticality\":\"operational\",\"title\":\"You can now review order ORD-STVWXYZ0\",\"body\":\"Your order is delivered -- leave a review for Seller \\\"S\\\".\",\"actionHref\":\"/account/purchases/ord_01jabcdefghjkmnpqrstvwxyz0/review\",\"templateId\":\"review_opportunity\",\"templateVersion\":1,\"locale\":\"en\",\"templateData\":{\"orderId\":\"ord_01jabcdefghjkmnpqrstvwxyz0\",\"orderReference\":\"ORD-STVWXYZ0\",\"authorRole\":\"buyer\",\"actionHref\":\"/account/purchases/ord_01jabcdefghjkmnpqrstvwxyz0/review\"},\"channels\":[{\"channel\":\"email\",\"to\":[{\"email\":\"b@example.com\"}]},{\"channel\":\"web\",\"recipient\":{\"accountId\":\"acc_b\u{e9}\"},\"actionHref\":\"/account/purchases/ord_01jabcdefghjkmnpqrstvwxyz0/review\"}],\"idempotencyKey\":\"notifications:marketplace:review_opportunity:ord_01jabcdefghjkmnpqrstvwxyz0:acc_b\u{e9}:2026-12-01T10:00:00.000Z\",\"correlationId\":\"marketplace-review-eligibility:ord_01jabcdefghjkmnpqrstvwxyz0:acc_b\u{e9}:2026-12-01T10:00:00.000Z\",\"actor\":{\"userId\":null,\"accountId\":\"acc_b\u{e9}\"}}"
    );
    let ids: Vec<(&str, &str)> = m
        .deliveries
        .iter()
        .map(|d| (d.delivery_id.as_str(), d.channel))
        .collect();
    assert_eq!(
        ids,
        [
            (
                "notification-delivery:v1:notifications%3Amarketplace%3Areview_opportunity%3Aord_01jabcdefghjkmnpqrstvwxyz0%3Aacc_b%C3%A9%3A2026-12-01T10%3A00%3A00.000Z:email:1",
                "email"
            ),
            (
                "notification-delivery:v1:notifications%3Amarketplace%3Areview_opportunity%3Aord_01jabcdefghjkmnpqrstvwxyz0%3Aacc_b%C3%A9%3A2026-12-01T10%3A00%3A00.000Z:web:2",
                "web"
            ),
        ]
    );
    assert_eq!(
        m.deliveries[0].channel_json,
        "{\"channel\":\"email\",\"to\":[{\"email\":\"b@example.com\"}]}"
    );
    assert_eq!(
        m.deliveries[1].channel_json,
        "{\"channel\":\"web\",\"recipient\":{\"accountId\":\"acc_b\u{e9}\"},\"actionHref\":\"/account/purchases/ord_01jabcdefghjkmnpqrstvwxyz0/review\"}"
    );
    assert_eq!(
        m.source_event_id,
        format!("marketplace-review-eligibility:{order}:acc_b\u{e9}")
    );
    // A seller is web-only with the buyer default; a blank email is none.
    let seller = message(
        &OPPORTUNITY,
        "ord_1",
        "acc_s",
        Role::Seller,
        None,
        Some("x@example.com"),
        AT,
    )
    .unwrap();
    assert_eq!(seller.deliveries.len(), 1);
    assert!(
        seller
            .message_json
            .contains("\"body\":\"Your order is delivered -- leave a review for the buyer.\"")
    );
    assert!(
        seller
            .message_json
            .contains("\"actionHref\":\"/account/sales/ord_1/review\"")
    );
    assert!(
        seller
            .message_json
            .contains("\"title\":\"You can now review order ord_1\"")
    );
    assert!(seller.deliveries[0].delivery_id.ends_with(":web:1"));
    let blank = message(
        &OPPORTUNITY,
        "ord_1",
        "acc_b",
        Role::Buyer,
        Some(""),
        Some(" \u{a0} "),
        AT,
    )
    .unwrap();
    assert_eq!(blank.deliveries.len(), 1);
    assert!(blank.message_json.contains("leave a review for .\""));
    // The link builder refuses these order ids.
    for unsafe_id in [
        "", ".", "..", "a/b", "a b", "a%b", "a?b", "a#b", "a\\b", "a\u{7f}",
    ] {
        assert!(
            message(
                &OPPORTUNITY,
                unsafe_id,
                "acc_b",
                Role::Buyer,
                None,
                None,
                AT
            )
            .is_none(),
            "{unsafe_id:?}"
        );
    }
    assert!(
        message(
            &OPPORTUNITY,
            &"a".repeat(257),
            "acc_b",
            Role::Buyer,
            None,
            None,
            AT
        )
        .is_none()
    );
    assert!(
        message(
            &OPPORTUNITY,
            &"a".repeat(256),
            "acc_b",
            Role::Buyer,
            None,
            None,
            AT
        )
        .is_some()
    );
}

#[test]
fn a_reminder_is_told_from_its_opportunity() {
    let m = message(
        &REMINDER,
        "ord_1",
        "acc_b",
        Role::Buyer,
        None,
        None,
        "2026-12-01 10:00:00+00",
    )
    .unwrap();
    assert_eq!(
        m.message_json,
        r#"{"messageType":"marketplace.review.opportunity-reminder","criticality":"operational","title":"Reminder: review order ord_1","body":"You still have time to leave a review for the seller.","actionHref":"/account/purchases/ord_1/review","templateId":"review_opportunity_reminder","templateVersion":1,"locale":"en","templateData":{"orderId":"ord_1","orderReference":"ord_1","authorRole":"buyer","actionHref":"/account/purchases/ord_1/review"},"channels":[{"channel":"web","recipient":{"accountId":"acc_b"},"actionHref":"/account/purchases/ord_1/review"}],"idempotencyKey":"notifications:marketplace:review_opportunity_reminder:ord_1:acc_b:2026-12-01 10:00:00+00","correlationId":"marketplace-review-opportunity-reminder-sweep:ord_1:acc_b","actor":{"userId":null,"accountId":"acc_b"}}"#
    );
    assert_eq!(m.source_event_id, m.correlation_id);
    assert_eq!(
        m.deliveries[0].delivery_id,
        "notification-delivery:v1:notifications%3Amarketplace%3Areview_opportunity_reminder%3Aord_1%3Aacc_b%3A2026-12-01%2010%3A00%3A00%2B00:web:1"
    );
}

/// `deriveDisplayReferenceOrRaw` results from the incumbent.
#[test]
fn display_references_match_the_incumbent() {
    for (id, expected) in [
        ("ord_1", "ord_1"),
        ("ord_01JABCDEFGHJKMNPQRSTVWXYZ0", "ORD-STVWXYZ0"),
        (
            "ord_01jabcdefghjkmnpqrstvwxyzI",
            "ord_01jabcdefghjkmnpqrstvwxyzI",
        ),
        ("ord_01jabcdefghjkmnpqrstvwxyz\u{17f}", "ORD-STVWXYZS"),
        (
            "xyz_01JABCDEFGHJKMNPQRSTVWXYZ0",
            "xyz_01JABCDEFGHJKMNPQRSTVWXYZ0",
        ),
        ("ord_a_b", "ord_a_b"),
        ("_01JABCDEFGHJKMNPQRSTVWXYZ0", "_01JABCDEFGHJKMNPQRSTVWXYZ0"),
        (
            "shp_01JABCDEFGHJKMNPQRSTVWXYZ",
            "shp_01JABCDEFGHJKMNPQRSTVWXYZ",
        ),
    ] {
        assert_eq!(display_reference(id), expected, "{id}");
    }
}

/// The trigger the incumbent's schema puts on the written tables is the one
/// this crate declares, so a new trigger cannot become an unreviewed write.
#[test]
fn the_opportunity_work_trigger_covers_the_declared_tables() {
    let schema = include_str!("../../../opportunity-publication/schema.ts");
    let list = schema
        .split_once("export const reviewOpportunityPublicationTriggersSql = [")
        .and_then(|(_, rest)| rest.split_once(']'))
        .map(|(list, _)| list)
        .unwrap();
    let triggered: Vec<&str> = list
        .split(',')
        .map(|item| item.trim().trim_matches('"'))
        .filter(|item| !item.is_empty())
        .collect();
    let written: Vec<&str> = WRITTEN_TABLES
        .iter()
        .copied()
        .filter(|table| triggered.contains(table))
        .collect();
    assert_eq!(written, TRIGGERED_TABLES);
    assert!(schema.contains(&format!(
        "  INSERT INTO {OPPORTUNITY_WORK} (order_id) VALUES (changed_order_id)"
    )));
    // Each listed table gets the row trigger that calls it.
    assert!(schema.contains(
        "CREATE TRIGGER review_opportunity_changed AFTER INSERT OR UPDATE OR DELETE ON ${table}"
    ));
    // Every written table is one a group owns or the shared pages.
    for (_, table) in OWNED_TABLES {
        assert!(WRITTEN_TABLES.contains(&table));
    }
}

use super::order::same;
use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// An order's history from version 1.
fn history(events: Vec<(&str, Value)>) -> Vec<Fact> {
    events
        .into_iter()
        .zip(1..)
        .map(|((kind, payload), version)| Fact {
            version,
            ..fact(&format!("ordering.order.{kind}"), payload)
        })
        .collect()
}

fn resolved(extra: Value) -> Value {
    let mut data = json!({
        "supportRequestId": "sup_1",
        "orderId": "ord_1",
        "flowType": "buyer-cancel-request",
        "resolution": {"resolutionType": "cancel-order", "resolvedAt": AT},
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

fn cancel() -> Cancel {
    command(&fact(RESOLVED, resolved(json!({}))))
        .unwrap()
        .unwrap()
}

fn created() -> Value {
    json!({
        "orderId": "ord_1",
        "buyerAccountId": "acc_buyer",
        "shippingDestinationSnapshot": {"email": " buyer@example.test "},
        "reservationRequests": [
            {"reservationRequestId": "r1", "inventoryItemId": "i1", "sellerAccountId": "acc_s", "quantity": 1, "note": "dropped"},
            {"reservationRequestId": "r2", "inventoryItemId": "i2", "sellerAccountId": "acc_s", "quantity": 2, "holdId": "h2"},
        ],
    })
}

fn with(mut data: Value, key: &str, value: Option<Value>) -> Value {
    let fields = data.as_object_mut().unwrap();
    match value {
        Some(value) => fields.insert(key.into(), value),
        None => fields.remove(key),
    };
    data
}

/// The decided payload for an order with only its creation.
fn decided(created: Value) -> Result<Option<Value>, Stop> {
    decide(&history(vec![("created", created)]), &cancel())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:{}:v1", REPLAY.source)
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:ordering.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Ordering's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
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
    assert_eq!(s["handlerKind"], json!("reaction"));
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .collect::<Vec<_>>(),
        EVENT_TYPES
    );
}

/// Ordering declares a replay-only reaction group that owns no table.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |list: &str, key: &str| -> Vec<Value> {
        context[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g[key] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups", "projectionName");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions = named("eventReactions", "reactionName");
    assert_eq!(reactions.len(), 1);
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
}

/// The rules this port follows, byte for byte: the reaction, the command's
/// decision, the fold and the two helpers it calls.
#[test]
fn the_rules_are_the_incumbent_text() {
    let reaction = include_str!("../../support-cancellation-reaction.ts");
    let domain = include_str!("../../../../domain/domain.ts");
    let common = include_str!("../../../../domain/common.ts");
    let between = |text: &'static str, from: &str, to: &str| -> &'static str {
        let start = text.find(from).unwrap();
        let end = start + text[start..].find(to).unwrap();
        &text[start..end]
    };
    assert_eq!(
        between(reaction, "  return {\n    \"support.support", "\n}\n"),
        r##"  return {
    "support.support-request.resolved": async (event) => {
      const data = event.data as Readonly<{
        orderId: string;
        flowType?: string | null;
        resolution: Readonly<{ resolutionType: string; resolvedAt: string }>;
      }>;
      if (data.resolution.resolutionType !== "cancel-order") {
        return;
      }

      await dispatch({
        streamId: `ordering.order-${data.orderId}`,
        command: {
          type: "CancelOrder",
          cancelledAt: data.resolution.resolvedAt,
          reason:
            data.flowType === "seller-cannot-fulfill" ? SELLER_CANNOT_FULFILL_REASON : SUPPORT_CANCEL_ORDER_REASON,
        },
        context: {
          tenantId: event.tenantId,
          audit: event.audit,
          trace: event.trace,
        },
      });
    },
  };"##
    );
    assert_eq!(
        between(
            domain,
            "    case \"CancelOrder\":\n",
            "    case \"MarkReadyForFulfillment\":\n"
        ),
        r##"    case "CancelOrder":
      assert(state.orderId !== null, "Order must be created first.");
      if (state.status === "cancelled") {
        return [];
      }
      {
        const reason = normalizeRequiredText(command.reason, "Order cancellation must include a reason.");
        if (reason === "payment-deadline") {
          assert(state.status === "pending-payment", "Payment-deadline cancellation requires a pending-payment order.");
        }
        if (reason === "payment-dispute-lost") {
          assert(state.status === "ready-for-fulfillment", "Lost-dispute cancellation requires a paid order.");
        }
      }
      assert(
        state.status === "pending-reservation" ||
          state.status === "pending-payment" ||
          state.status === "ready-for-fulfillment",
        "Only pending or fulfillment-ready orders can be cancelled.",
      );
      return [
        {
          type: "ordering.order.cancelled",
          data: {
            orderId: state.orderId,
            cancelledAt: normalizeRequiredText(command.cancelledAt, "Order cancellation must record a timestamp."),
            reason: normalizeRequiredText(command.reason, "Order cancellation must include a reason."),
            buyerEmail: state.shippingDestinationSnapshot?.email?.trim() || null,
            buyerAccountId: state.buyerAccountId,
            // Read before the fold to cancelled, narrowed by the assertion above to the
            // three non-cancelled statuses this command accepts.
            statusBeforeCancellation: state.status,
            ...(command.packingStartedAt ? { packingStartedAt: command.packingStartedAt } : {}),
            reservationRequests: state.reservationRequests,
          },
        },
      ];
"##
    );
    assert_eq!(
        &domain[domain.find("export const evolveOrderingOrder").unwrap()..],
        r##"export const evolveOrderingOrder: AggregateEvolver<OrderingOrderState, OrderingOrderEvent> = (state, event) => {
  switch (event.type) {
    case "ordering.order.created":
      return {
        orderId: event.data.orderId,
        sourceType: event.data.sourceType,
        sourceReferenceId: event.data.sourceReferenceId,
        buyerAccountId: event.data.buyerAccountId,
        sellerAccountId: event.data.sellerAccountId,
        shippingOption: event.data.shippingOption,
        itemSubtotalAmount: event.data.itemSubtotalAmount,
        shippingBaseAmount: event.data.shippingBaseAmount,
        shippingDiscountAmount: event.data.shippingDiscountAmount,
        shippingAllowanceAmount: event.data.shippingAllowanceAmount,
        shippingOverageAmount: event.data.shippingOverageAmount,
        protectionAmount: event.data.protectionAmount ?? "0.00",
        protectionAllowanceAmount: event.data.protectionAllowanceAmount ?? "0.00",
        protectionOverageAmount: event.data.protectionOverageAmount ?? "0.00",
        shippingChargeAmount: event.data.shippingChargeAmount,
        shippingPlanSnapshot: event.data.shippingPlanSnapshot,
        salesTaxAmount: event.data.salesTaxAmount,
        totalAmount: event.data.totalAmount,
        taxSnapshot: event.data.taxSnapshot,
        commercialTermsSnapshot: event.data.commercialTermsSnapshot,
        authenticityPlanSnapshot: event.data.authenticityPlanSnapshot ?? null,
        shippingDestinationSnapshot: event.data.shippingDestinationSnapshot,
        shippingOriginSnapshot: event.data.shippingOriginSnapshot,
        lines: event.data.lines,
        reservationRequests: event.data.reservationRequests.map((request) => ({
          reservationRequestId: request.reservationRequestId,
          inventoryItemId: request.inventoryItemId,
          sellerAccountId: request.sellerAccountId,
          quantity: request.quantity,
          holdId: request.holdId ?? null,
          status: "pending",
          rejectionReason: null,
          releasedAt: null,
        })),
        status: "pending-reservation",
        cancelledAt: null,
        cancellationReason: null,
        pendingPaymentAt: null,
        paymentDeadlineAt: null,
        paymentDeadlinePolicy: null,
        readyForFulfillmentAt: null,
      };
    case "ordering.order.line-item-amounts-published":
      return state;
    case "ordering.order.reservation-confirmed":
      return {
        ...state,
        reservationRequests: state.reservationRequests.map((request) =>
          request.reservationRequestId === event.data.reservationRequestId
            ? {
                ...request,
                holdId: event.data.holdId,
                status: "confirmed",
              }
            : request,
        ),
      };
    case "ordering.order.reservation-rejected":
      return {
        ...state,
        reservationRequests: state.reservationRequests.map((request) =>
          request.reservationRequestId === event.data.reservationRequestId
            ? {
                ...request,
                status: "rejected",
                rejectionReason: event.data.reason,
              }
            : request,
        ),
      };
    case "ordering.order.pending-payment-recorded":
      return {
        ...state,
        status: "pending-payment",
        pendingPaymentAt: event.data.pendingPaymentAt,
        paymentDeadlineAt: event.data.paymentDeadlineAt,
        paymentDeadlinePolicy: event.data.paymentDeadlinePolicy,
      };
    case "ordering.order.cancelled":
      return {
        ...state,
        status: "cancelled",
        cancelledAt: event.data.cancelledAt,
        cancellationReason: event.data.reason,
      };
    case "ordering.order.reservation-released":
      return {
        ...state,
        reservationRequests: state.reservationRequests.map((request) =>
          request.reservationRequestId === event.data.reservationRequestId
            ? {
                ...request,
                status: "released",
                releasedAt: event.data.releasedAt,
              }
            : request,
        ),
      };
    case "ordering.order.ready-for-fulfillment-recorded":
      return {
        ...state,
        status: "ready-for-fulfillment",
        readyForFulfillmentAt: event.data.readyForFulfillmentAt,
      };
    default:
      return assertNever(event);
  }
};
"##
    );
    assert_eq!(
        between(
            common,
            "export function normalizeRequiredText",
            "export function normalizeOptionalText"
        ),
        r##"export function normalizeRequiredText(value: string, message: string): string {
  const normalized = value.trim();
  assert(normalized.length > 0, message);
  return normalized;
}

"##
    );
}

#[test]
fn a_cancel_order_resolution_names_the_order_and_the_reason() {
    assert_eq!(
        cancel(),
        Cancel {
            stream: "ordering.order-ord_1".into(),
            at: Some(json!(AT)),
            reason: "support-cancel-order",
        }
    );
    for (flow, reason) in [
        (json!("seller-cannot-fulfill"), "seller-cannot-fulfill"),
        (json!("other"), "support-cancel-order"),
        (json!(null), "support-cancel-order"),
        (json!(["seller-cannot-fulfill"]), "support-cancel-order"),
    ] {
        let row = fact(RESOLVED, resolved(json!({"flowType": flow})));
        assert_eq!(command(&row).unwrap().unwrap().reason, reason);
    }
}

#[test]
fn another_resolution_or_type_dispatches_nothing() {
    for resolution in [
        json!({"resolutionType": "full-refund", "resolvedAt": AT}),
        json!({"resolutionType": ["cancel-order"]}),
        json!({}),
        json!([]),
        json!("cancel-order"),
        json!(5),
        json!(false),
    ] {
        let row = fact(RESOLVED, resolved(json!({"resolution": resolution})));
        assert_eq!(command(&row), Ok(None), "{resolution}");
    }
    assert_eq!(
        command(&fact("support.support-request.opened", json!(3))),
        Ok(None)
    );
}

#[test]
fn a_missing_resolution_throws_and_a_payload_that_is_not_an_object_stalls() {
    for data in [
        with(resolved(json!({})), "resolution", None),
        resolved(json!({"resolution": null})),
    ] {
        assert_eq!(command(&fact(RESOLVED, data)), Err(Stop::Poison));
    }
    for data in [json!(null), json!([]), json!("text")] {
        assert_eq!(command(&fact(RESOLVED, data)), Err(Stop::Data));
    }
}

#[test]
fn the_stream_is_the_template_text_of_the_order_id() {
    for (id, stream) in [
        (Some(json!("a-b")), "ordering.order-a-b"),
        (Some(json!("")), "ordering.order-"),
        (Some(json!(null)), "ordering.order-null"),
        (Some(json!(1.0)), "ordering.order-1"),
        (Some(json!(true)), "ordering.order-true"),
        (None, "ordering.order-undefined"),
    ] {
        let row = fact(RESOLVED, with(resolved(json!({})), "orderId", id));
        assert_eq!(command(&row).unwrap().unwrap().stream, stream);
    }
    for id in [json!(["ord_1"]), json!({"id": "ord_1"})] {
        let row = fact(RESOLVED, resolved(json!({"orderId": id})));
        assert_eq!(command(&row), Err(Stop::OrderId));
    }
}

#[test]
fn the_event_holds_the_folded_order() {
    let events = history(vec![
        ("created", created()),
        ("line-item-amounts-published", json!({})),
        (
            "reservation-confirmed",
            json!({"reservationRequestId": "r1", "holdId": "h1"}),
        ),
        (
            "reservation-rejected",
            json!({"reservationRequestId": "r2", "reason": "sold"}),
        ),
        (
            "reservation-confirmed",
            json!({"reservationRequestId": "r9", "holdId": "h9"}),
        ),
        ("pending-payment-recorded", json!({})),
        (
            "reservation-released",
            json!({"reservationRequestId": "r1", "releasedAt": AT}),
        ),
        ("ready-for-fulfillment-recorded", json!({})),
    ]);
    assert_eq!(
        decide(&events, &cancel()),
        Ok(Some(json!({
            "orderId": "ord_1",
            "cancelledAt": AT,
            "reason": "support-cancel-order",
            "buyerEmail": "buyer@example.test",
            "buyerAccountId": "acc_buyer",
            "statusBeforeCancellation": "ready-for-fulfillment",
            "reservationRequests": [
                {"reservationRequestId": "r1", "inventoryItemId": "i1", "sellerAccountId": "acc_s", "quantity": 1,
                 "holdId": "h1", "status": "released", "rejectionReason": null, "releasedAt": AT},
                {"reservationRequestId": "r2", "inventoryItemId": "i2", "sellerAccountId": "acc_s", "quantity": 2,
                 "holdId": "h2", "status": "rejected", "rejectionReason": "sold", "releasedAt": null},
            ],
        })))
    );
    for (events, status) in [(1, "pending-reservation"), (6, "pending-payment")] {
        let data = decide(&events_until(&created(), events), &cancel())
            .unwrap()
            .unwrap();
        assert_eq!(data["statusBeforeCancellation"], json!(status));
    }
}

/// The creation alone, or followed by a recorded pending payment.
fn events_until(created: &Value, count: usize) -> Vec<Fact> {
    let mut events = vec![("created", created.clone())];
    if count > 1 {
        events.push(("pending-payment-recorded", json!({})));
    }
    history(events)
}

#[test]
fn an_undefined_member_is_left_out() {
    let order = json!({"reservationRequests": [{}, 5]});
    let request =
        json!({"holdId": null, "status": "pending", "rejectionReason": null, "releasedAt": null});
    assert_eq!(
        decided(order.clone()),
        Ok(Some(json!({
            "cancelledAt": AT,
            "reason": "support-cancel-order",
            "buyerEmail": null,
            "statusBeforeCancellation": "pending-reservation",
            "reservationRequests": [request, request],
        })))
    );
    // Two undefined ids are equal, and an undefined hold replaces null.
    let events = history(vec![
        ("created", order),
        ("reservation-confirmed", json!({})),
    ]);
    let data = decide(&events, &cancel()).unwrap().unwrap();
    assert_eq!(
        data["reservationRequests"][0],
        json!({"status": "confirmed", "rejectionReason": null, "releasedAt": null})
    );
}

#[test]
fn ids_compare_as_javascript_does() {
    let (one, float) = (json!(1), json!(1.0));
    assert!(same(None, None));
    assert!(same(Some(&one), Some(&float)));
    assert!(same(Some(&json!("a")), Some(&json!("a"))));
    assert!(same(Some(&Value::Null), Some(&Value::Null)));
    for (a, b) in [
        (Some(json!([])), Some(json!([]))),
        (Some(json!({})), Some(json!({}))),
        (Some(Value::Null), None),
        (Some(json!("1")), Some(json!(1))),
    ] {
        assert!(!same(a.as_ref(), b.as_ref()), "{a:?} {b:?}");
    }
}

#[test]
fn a_buyer_email_is_trimmed_or_null() {
    let email = |destination: Option<Value>| {
        decided(with(created(), "shippingDestinationSnapshot", destination))
            .map(|data| data.unwrap()["buyerEmail"].clone())
    };
    for destination in [
        None,
        Some(json!(null)),
        Some(json!({})),
        Some(json!("text")),
        Some(json!({"email": null})),
        Some(json!({"email": " \u{feff}"})),
    ] {
        assert_eq!(
            email(destination.clone()),
            Ok(Value::Null),
            "{destination:?}"
        );
    }
    for value in [json!(5), json!(false), json!(["a@example.test"])] {
        assert_eq!(email(Some(json!({"email": value}))), Err(Stop::Poison));
    }
}

#[test]
fn an_order_that_cannot_be_cancelled_throws_and_a_cancelled_one_appends_nothing() {
    let cancelled = json!({"cancelledAt": AT, "reason": "payment-deadline"});
    let events = history(vec![
        ("created", created()),
        ("cancelled", cancelled.clone()),
    ]);
    assert_eq!(decide(&events, &cancel()), Ok(None));
    // It is found cancelled before the resolution's time is read.
    let untimed = Cancel {
        at: None,
        ..cancel()
    };
    assert_eq!(decide(&events, &untimed), Ok(None));
    for events in [
        vec![],
        vec![("pending-payment-recorded", json!({}))],
        vec![("cancelled", cancelled)],
        vec![("created", with(created(), "orderId", Some(json!(null))))],
        vec![("created", with(created(), "reservationRequests", None))],
        vec![(
            "created",
            with(created(), "reservationRequests", Some(json!("r1"))),
        )],
        vec![(
            "created",
            with(created(), "reservationRequests", Some(json!([null]))),
        )],
        vec![("created", created()), ("shipped", json!({}))],
        // The fold ignores this type, but the store refuses to read its payload.
        vec![
            ("created", created()),
            ("line-item-amounts-published", json!([])),
        ],
    ] {
        assert_eq!(
            decide(&history(events.clone()), &cancel()),
            Err(Stop::Poison),
            "{events:?}"
        );
    }
    let order = history(vec![("created", created())]);
    for at in [
        None,
        Some(json!(null)),
        Some(json!(5)),
        Some(json!("")),
        Some(json!(" \n")),
    ] {
        let cancel = Cancel {
            at: at.clone(),
            ..cancel()
        };
        assert_eq!(decide(&order, &cancel), Err(Stop::Poison), "{at:?}");
    }
    let padded = Cancel {
        at: Some(json!(format!(" {AT} "))),
        ..cancel()
    };
    assert_eq!(
        decide(&order, &padded).unwrap().unwrap()["cancelledAt"],
        json!(AT)
    );
}

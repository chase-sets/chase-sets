use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const LATER: &str = "2026-12-02T10:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: LATER.into(),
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

fn created() -> Value {
    json!({
        "orderId": "ord_1",
        "buyerAccountId": "acc_buyer",
        "shippingDestinationSnapshot": {"email": " buyer@example.test "},
        "reservationRequests": [
            {"reservationRequestId": "r1", "inventoryItemId": "i1", "sellerAccountId": "acc_s", "quantity": 1},
            {"reservationRequestId": "r2", "inventoryItemId": "i2", "sellerAccountId": "acc_s", "quantity": 2},
        ],
    })
}

fn confirmed(id: &str) -> (&'static str, Value) {
    (
        "reservation-confirmed",
        json!({"reservationRequestId": id, "holdId": format!("h_{id}")}),
    )
}

/// The order's creation and then these events.
fn after(events: Vec<(&str, Value)>) -> Vec<Fact> {
    let mut all = vec![("created", created())];
    all.extend(events);
    history(all)
}

fn with(mut data: Value, key: &str, value: Option<Value>) -> Value {
    let fields = data.as_object_mut().unwrap();
    match value {
        Some(value) => fields.insert(key.into(), value),
        None => fields.remove(key),
    };
    data
}

/// A reservation fact about a request and its hold.
fn told(id: &str) -> Value {
    json!({
        "orderId": "ord_1",
        "reservationRequestId": id,
        "holdId": format!("h_{id}"),
        "reason": " none left ",
        "releasedAt": format!(" {AT} "),
    })
}

fn decide(kind: &str, data: Value, history: &[Fact]) -> Result<Vec<Decision>, Stop> {
    outcome(&fact(kind, data)).unwrap().unwrap().decide(history)
}

/// The part of a text from `from` up to `to`.
fn between(text: &'static str, from: &str, to: &str) -> &'static str {
    let start = text.find(from).unwrap();
    let end = start + text[start..].find(to).unwrap();
    &text[start..end]
}

#[test]
fn each_replay_names_the_incumbent_group() {
    for replay in [RESERVATION_REPLAY, PAYMENT_REPLAY] {
        assert!(replay.valid());
        assert_eq!(
            replay.checkpoint,
            format!("{}:{}:v1", replay.projection, replay.source)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:ordering.{}", replay.projection)
        );
    }
}

/// Each replay is the incumbent subscription as Ordering's worker graph
/// declares it, so a change there fails here.
#[test]
fn each_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    for replay in [RESERVATION_REPLAY, PAYMENT_REPLAY] {
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("reaction"));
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
        let mut handled: Vec<_> = s["handlers"].as_object().unwrap().keys().collect();
        let mut declared: Vec<_> = replay.event_types.to_vec();
        handled.sort();
        declared.sort_unstable();
        assert_eq!(handled, declared);
    }
}

/// Ordering declares both as replay-only reaction groups, and their tables.
#[test]
fn the_context_declares_the_reactions_and_their_resets() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    for (replay, tables) in [
        (RESERVATION_REPLAY, &[][..]),
        (PAYMENT_REPLAY, PAYMENT_TABLES),
    ] {
        let named = |list: &str, key: &str| -> Vec<Value> {
            context[list]
                .as_array()
                .unwrap()
                .iter()
                .filter(|g| g[key] == json!(replay.projection))
                .cloned()
                .collect()
        };
        let groups = named("projectionGroups", "projectionName");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["handlerKind"], json!("reaction"));
        assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
        assert_eq!(groups[0]["ownedTables"], json!(tables));
        assert_eq!(groups[0]["sourceContextNames"], json!([replay.source]));
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
        let reactions = named("eventReactions", "reactionName");
        assert_eq!(reactions.len(), 1);
        assert_eq!(reactions[0]["sourceContextName"], json!(replay.source));
        assert_eq!(reactions[0]["subscriptionVersion"], json!(replay.version));
        assert_eq!(reactions[0]["eventTypes"], json!(replay.event_types));
    }
}

/// `orderPaymentDeadlines` as the incumbent compiles it.
#[test]
fn the_deadlines_are_the_incumbent_table() {
    let policies = include_str!("../../../../domain/policies.ts");
    assert_eq!(
        between(policies, "const orderPaymentDeadlines = {", "} as const"),
        r#"const orderPaymentDeadlines = {
  card: { token: "ordering-payment-deadline-card-v1", durationMs: 60 * 60 * 1000 },
  bankAccount: { token: "ordering-payment-deadline-bank-account-v1", durationMs: 5 * 24 * 60 * 60 * 1000 },
  platformCredit: { token: "ordering-payment-deadline-platform-credit-v1", durationMs: 15 * 60 * 1000 },
  startedPayment: { token: "ordering-payment-deadline-started-payment-v1", durationMs: 10 * 60 * 1000 },
  terminalFailureGrace: {
    token: "ordering-payment-deadline-terminal-failure-grace-v1",
    durationMs: 5 * 60 * 1000,
  },
"#
    );
    for (category, at, policy) in [
        (None, "2026-12-01T01:00:00.000Z", CARD.0),
        (Some("card"), "2026-12-01T01:00:00.000Z", CARD.0),
        (Some("other"), "2026-12-01T01:00:00.000Z", CARD.0),
        (
            Some("bank-account"),
            "2026-12-06T00:00:00.000Z",
            BANK_ACCOUNT.0,
        ),
        (
            Some("platform-credit"),
            "2026-12-01T00:15:00.000Z",
            PLATFORM_CREDIT.0,
        ),
    ] {
        let at = at.to_owned();
        assert_eq!(
            payment_deadline("2026-12-01 00:00:00+00", category),
            Ok(Deadline { at, policy })
        );
    }
    assert_eq!(
        grace(Some(AT)),
        Ok(Deadline {
            at: "2026-12-01T00:05:00.000Z".into(),
            policy: TERMINAL_FAILURE_GRACE.0
        })
    );
    for (at, stop) in [
        (None, Stop::Poison),
        (Some(""), Stop::Poison),
        (Some("3 December 2026"), Stop::Shape),
    ] {
        assert_eq!(grace(at), Err(stop), "{at:?}");
    }
}

/// `resolveStartedPaymentDeadline` as the incumbent compiles it.
#[test]
fn a_started_payment_gets_ten_minutes_when_its_order_has_less() {
    let policies = include_str!("../../../../domain/policies.ts");
    assert_eq!(
        between(
            policies,
            "export function resolveStartedPaymentDeadline(",
            "export function resolveTerminalPaymentFailureDeadline("
        ),
        r#"export function resolveStartedPaymentDeadline(
  pendingPaymentAt: string,
  paymentStartedAt: string,
  paymentMethodCategory?: string | null,
) {
  const deadline = resolveOrderPaymentDeadline(pendingPaymentAt, paymentMethodCategory);
  const startedAtMs = Date.parse(paymentStartedAt);
  assert(Number.isFinite(startedAtMs), "Payment deadline requires a valid payment start timestamp.");
  const { token, durationMs } = orderPaymentDeadlines.startedPayment;
  const finishByMs = Math.min(startedAtMs + durationMs, Date.parse(pendingPaymentAt) + LONGEST_WAIT_FOR_PAYMENT_MS);

  return finishByMs > Date.parse(deadline.paymentDeadlineAt)
    ? { paymentDeadlineAt: new Date(finishByMs).toISOString(), paymentDeadlinePolicy: token }
    : deadline;
}

"#
    );
    assert!(policies.contains("\nconst LONGEST_WAIT_FOR_PAYMENT_MS = 6 * 24 * 60 * 60 * 1000;\n"));
    // Each order that awaits payment asks for its own.
    let runtime = include_str!("../../../../api/runtime.ts");
    assert_eq!(
        between(
            runtime,
            "      for (const order of startedOrders.rows) {\n",
            "        await deps.db.query("
        ),
        r#"      for (const order of startedOrders.rows) {
        const deadline = resolveStartedPaymentDeadline(
          order.pending_payment_at,
          params.paymentStartedAt,
          params.paymentMethodCategory,
        );
"#
    );
    // An order its page does not name is asked itself.
    assert_eq!(
        between(
            runtime,
            "      const onPages = new Set(",
            "      let recorded = 0;\n"
        ),
        r#"      const onPages = new Set(startedOrders.rows.map((order) => order.order_id));
      for (const orderId of new Set(params.orderIds)) {
        if (onPages.has(orderId)) continue;
        const { state } = await repository.load(`ordering.order-${orderId}`);
        if (state.pendingPaymentAt) {
          startedOrders.rows.push({ order_id: orderId, pending_payment_at: state.pendingPaymentAt });
        }
      }
"#
    );
    // The order tells the time it recorded, as this port writes it.
    assert_eq!(
        started_deadline("2026-12-01T00:00:00.123Z", Some(AT), None),
        Ok(Deadline {
            at: "2026-12-01T01:00:00.123Z".to_owned(),
            policy: CARD.0
        })
    );
    // The page's time as PostgreSQL gives it, and the payment's as Payments does.
    let since = "2026-12-01 00:00:00.123456+00";
    for (started, category, at, policy) in [
        (AT, None, "2026-12-01T01:00:00.123Z", CARD.0),
        // The same time keeps the order's own deadline and policy.
        (
            "2026-12-01T00:50:00.123Z",
            None,
            "2026-12-01T01:00:00.123Z",
            CARD.0,
        ),
        (
            "2026-11-30T19:50:00.124-05:00",
            None,
            "2026-12-01T01:00:00.124Z",
            STARTED_PAYMENT.0,
        ),
        // A retry after the order's own deadline is over.
        (
            "2026-12-01T01:01:00.000Z",
            Some("card"),
            "2026-12-01T01:11:00.000Z",
            STARTED_PAYMENT.0,
        ),
        // Six days after the order began to wait, no start adds time.
        (
            "2026-12-06T23:50:00.122Z",
            Some("card"),
            "2026-12-07T00:00:00.122Z",
            STARTED_PAYMENT.0,
        ),
        (
            "2026-12-06T23:55:00.000Z",
            Some("card"),
            "2026-12-07T00:00:00.123Z",
            STARTED_PAYMENT.0,
        ),
        (
            "2026-12-20T00:00:00.000Z",
            Some("bank-account"),
            "2026-12-07T00:00:00.123Z",
            STARTED_PAYMENT.0,
        ),
        (
            "2026-12-01T01:01:00.000Z",
            Some("bank-account"),
            "2026-12-06T00:00:00.123Z",
            BANK_ACCOUNT.0,
        ),
        (
            "2026-12-01T00:06:00.000Z",
            Some("platform-credit"),
            "2026-12-01T00:16:00.000Z",
            STARTED_PAYMENT.0,
        ),
    ] {
        let at = at.to_owned();
        assert_eq!(
            started_deadline(since, Some(started), category),
            Ok(Deadline { at, policy }),
            "{started} {category:?}"
        );
    }
    for (started, stop) in [
        (None, Stop::Poison),
        (Some(""), Stop::Poison),
        (Some("3 December 2026"), Stop::Shape),
    ] {
        assert_eq!(
            started_deadline(since, started, None),
            Err(stop),
            "{started:?}"
        );
    }
}

/// The incumbent's decisions this port follows, byte for byte, with the two
/// helpers they call. The fold and the text helper are pinned where they are
/// shared, in the support-cancellation runner.
#[test]
fn the_decisions_are_the_incumbent_text() {
    let domain = include_str!("../../../../domain/domain.ts");
    assert_eq!(
        between(
            domain,
            "function updateReservationRequest(",
            "export const decideOrderingOrder"
        ),
        r##"function updateReservationRequest(
  state: OrderingOrderState,
  reservationRequestId: string,
  transform: (request: OrderingReservationRequest) => OrderingReservationRequest,
) {
  let matched = false;
  const reservationRequests = state.reservationRequests.map((request) => {
    if (request.reservationRequestId !== reservationRequestId) {
      return request;
    }
    matched = true;
    return transform(request);
  });

  return {
    matched,
    reservationRequests,
  };
}

function hasPendingReservations(state: OrderingOrderState) {
  return state.reservationRequests.some((request) => request.status === "pending");
}

"##
    );
    assert_eq!(
        between(
            domain,
            "    case \"RecordReservationConfirmed\": {\n",
            "    case \"CancelOrder\":\n"
        ),
        r##"    case "RecordReservationConfirmed": {
      assert(state.orderId !== null, "Order must be created first.");
      if (state.status === "cancelled") {
        return [];
      }

      const holdId = normalizeRequiredText(command.holdId, "Reservation confirmation must include a hold id.");
      const reservationRequestId = normalizeRequiredText(
        command.reservationRequestId,
        "Reservation confirmation must include a request id.",
      );
      // A confirmation told again, by a redelivery or a replay of Inventory's
      // facts. Recording it twice would take a paid order back to pending payment.
      if (
        state.reservationRequests.some(
          (request) =>
            request.reservationRequestId === reservationRequestId &&
            request.holdId === holdId &&
            (request.status === "confirmed" || request.status === "released"),
        )
      ) {
        return [];
      }
      const updated = updateReservationRequest(state, reservationRequestId, (request) => {
        assert(request.status === "pending", "Only pending reservation requests can be confirmed.");
        return {
          ...request,
          holdId,
          status: "confirmed",
        };
      });

      assert(updated.matched, "Reservation confirmation must reference an existing reservation request.");

      const nextState = {
        ...state,
        reservationRequests: updated.reservationRequests,
      };
      const confirmedRequest = nextState.reservationRequests.find(
        (request) => request.reservationRequestId === reservationRequestId,
      );
      assert(confirmedRequest, "Reservation confirmation must reference an existing reservation request.");

      const events: OrderingOrderEvent[] = [
        {
          type: "ordering.order.reservation-confirmed",
          data: {
            orderId: state.orderId,
            reservationRequestId,
            inventoryItemId: confirmedRequest.inventoryItemId,
            sellerAccountId: confirmedRequest.sellerAccountId,
            quantity: confirmedRequest.quantity,
            holdId,
            confirmedAt: normalizeRequiredText(
              command.confirmedAt,
              "Reservation confirmation must record a timestamp.",
            ),
          },
        },
      ];

      if (!hasPendingReservations(nextState)) {
        const pendingPaymentAt = normalizeRequiredText(
          command.confirmedAt,
          "Reservation confirmation must record a timestamp.",
        );
        const deadline = resolveOrderPaymentDeadline(pendingPaymentAt);
        events.push({
          type: "ordering.order.pending-payment-recorded",
          data: {
            orderId: state.orderId,
            pendingPaymentAt,
            paymentDeadlineAt: deadline.paymentDeadlineAt,
            paymentDeadlinePolicy: deadline.paymentDeadlinePolicy,
          },
        });
      }

      return events;
    }
    case "RecordReservationRejected": {
      assert(state.orderId !== null && state.status !== null, "Order must be created first.");
      if (state.status === "cancelled") {
        return [];
      }

      const updated = updateReservationRequest(state, command.reservationRequestId, (request) => {
        if (
          request.status === "rejected" &&
          request.rejectionReason ===
            normalizeRequiredText(command.reason, "Reservation rejection must include a reason.")
        ) {
          return request;
        }
        assert(request.status === "pending", "Only pending reservation requests can be rejected.");
        return {
          ...request,
          status: "rejected",
          rejectionReason: normalizeRequiredText(command.reason, "Reservation rejection must include a reason."),
        };
      });

      if (!updated.matched) {
        return [];
      }

      return [
        {
          type: "ordering.order.reservation-rejected",
          data: {
            orderId: state.orderId,
            reservationRequestId: normalizeRequiredText(
              command.reservationRequestId,
              "Reservation rejection must include a request id.",
            ),
            rejectedAt: normalizeRequiredText(command.rejectedAt, "Reservation rejection must record a timestamp."),
            reason: normalizeRequiredText(command.reason, "Reservation rejection must include a reason."),
          },
        },
        {
          type: "ordering.order.cancelled",
          data: {
            orderId: state.orderId,
            cancelledAt: command.rejectedAt,
            reason: "inventory-unavailable",
            buyerEmail: state.shippingDestinationSnapshot?.email?.trim() || null,
            buyerAccountId: state.buyerAccountId,
            // Read before the fold to cancelled; `updateReservationRequest` returns new
            // arrays and never mutates `state`, so this is still the pre-transition status.
            statusBeforeCancellation: state.status,
            reservationRequests: updated.reservationRequests,
          },
        },
      ];
    }
    case "RecordReservationReleased": {
      assert(state.orderId !== null, "Order must be created first.");

      const holdId = normalizeRequiredText(command.holdId, "Reservation release must include a hold id.");
      if (
        state.reservationRequests.some(
          (request) =>
            request.reservationRequestId === command.reservationRequestId &&
            request.holdId === holdId &&
            request.status === "released",
        )
      ) {
        return [];
      }
      // Cancelling ignores a confirmation still on its way, so Inventory can release
      // a hold this order never recorded.
      if (
        state.status === "cancelled" &&
        state.reservationRequests.some(
          (request) => request.reservationRequestId === command.reservationRequestId && request.status === "pending",
        )
      ) {
        return [];
      }
      const updated = updateReservationRequest(state, command.reservationRequestId, (request) => {
        assert(request.status === "confirmed", "Only confirmed reservation requests can be released.");
        assert(request.holdId === holdId, "Reservation release must reference the confirmed hold id.");
        return {
          ...request,
          status: "released",
          releasedAt: normalizeRequiredText(command.releasedAt, "Reservation release must record a timestamp."),
        };
      });

      if (!updated.matched) {
        return [];
      }

      return [
        {
          type: "ordering.order.reservation-released",
          data: {
            orderId: state.orderId,
            reservationRequestId: normalizeRequiredText(
              command.reservationRequestId,
              "Reservation release must include a request id.",
            ),
            holdId,
            releasedAt: normalizeRequiredText(command.releasedAt, "Reservation release must record a timestamp."),
          },
        },
      ];
    }
"##
    );
    assert_eq!(
        between(
            domain,
            "    case \"MarkReadyForFulfillment\":\n",
            "    default:\n"
        ),
        r##"    case "MarkReadyForFulfillment":
      assert(state.orderId !== null, "Order must be created first.");
      if (state.status === "ready-for-fulfillment" || state.status === "cancelled") {
        return [];
      }
      assert(state.status === "pending-payment", "Only pending-payment orders can become ready for fulfillment.");
      return [
        {
          type: "ordering.order.ready-for-fulfillment-recorded",
          data: {
            orderId: state.orderId,
            readyForFulfillmentAt: normalizeRequiredText(
              command.readyForFulfillmentAt,
              "Order readiness must record a timestamp.",
            ),
          },
        },
      ];
"##
    );
}

#[test]
fn a_confirmation_waits_for_the_other_requests() {
    let first = decide(CONFIRMED, told(" r1 "), &after(vec![])).unwrap();
    let recorded = |id: &str, item: &str, quantity: i64| Decision {
        kind: "ordering.order.reservation-confirmed",
        payload: json!({
            "orderId": "ord_1", "reservationRequestId": id, "inventoryItemId": item,
            "sellerAccountId": "acc_s", "quantity": quantity, "holdId": format!("h_{id}"),
            "confirmedAt": LATER,
        }),
    };
    // Both texts are trimmed.
    let padded = with(told("r1"), "holdId", Some(json!("\u{feff}h_r1 ")));
    assert_eq!(first[0].payload["holdId"], json!("h_ r1"));
    assert_eq!(
        decide(CONFIRMED, padded, &after(vec![])),
        Ok(vec![recorded("r1", "i1", 1)])
    );
    assert_eq!(
        decide(CONFIRMED, told("r2"), &after(vec![confirmed("r1")])),
        Ok(vec![
            recorded("r2", "i2", 2),
            Decision {
                kind: "ordering.order.pending-payment-recorded",
                payload: json!({
                    "orderId": "ord_1", "pendingPaymentAt": LATER,
                    "paymentDeadlineAt": "2026-12-02T11:00:00.000Z",
                    "paymentDeadlinePolicy": "ordering-payment-deadline-card-v1",
                }),
            },
        ])
    );
}

#[test]
fn a_confirmation_told_again_records_nothing() {
    let paid = || {
        vec![
            confirmed("r1"),
            confirmed("r2"),
            ("pending-payment-recorded", json!({})),
            ("ready-for-fulfillment-recorded", json!({})),
        ]
    };
    assert_eq!(decide(CONFIRMED, told("r2"), &after(paid())), Ok(vec![]));
    let mut released = paid();
    released.push((
        "reservation-released",
        json!({"reservationRequestId": "r1", "releasedAt": AT}),
    ));
    assert_eq!(decide(CONFIRMED, told("r1"), &after(released)), Ok(vec![]));
    // A cancelled order is found before the fact is read.
    let cancelled = after(vec![("cancelled", json!({}))]);
    for kind in [CONFIRMED, REJECTED] {
        let blank = json!({"orderId": "ord_1"});
        assert_eq!(decide(kind, blank, &cancelled), Ok(vec![]), "{kind}");
    }
}

#[test]
fn a_confirmation_that_cannot_hold_throws() {
    let other = with(told("r1"), "holdId", Some(json!("h_other")));
    assert_eq!(
        decide(CONFIRMED, other, &after(vec![confirmed("r1")])),
        Err(Stop::Poison)
    );
    for data in [
        told("r9"),
        with(told("r1"), "holdId", None),
        with(told("r1"), "holdId", Some(json!(" "))),
        with(told("r1"), "holdId", Some(json!(5))),
        with(told("r1"), REQUEST, Some(json!(null))),
    ] {
        assert_eq!(
            decide(CONFIRMED, data.clone(), &after(vec![])),
            Err(Stop::Poison),
            "{data}"
        );
    }
}

#[test]
fn a_rejection_cancels_the_order() {
    let request =
        |id: &str, item: &str, quantity: i64, status: &str, hold: Value, reason: Value| {
            json!({
                "reservationRequestId": id, "inventoryItemId": item, "sellerAccountId": "acc_s",
                "quantity": quantity, "holdId": hold, "status": status, "rejectionReason": reason,
                "releasedAt": null,
            })
        };
    let rejected = |events| decide(REJECTED, told("r2"), &after(events));
    let expected = vec![
        Decision {
            kind: "ordering.order.reservation-rejected",
            payload: json!({
                "orderId": "ord_1", "reservationRequestId": "r2", "rejectedAt": LATER,
                "reason": "none left",
            }),
        },
        Decision {
            kind: CANCELLED,
            payload: json!({
                "orderId": "ord_1", "cancelledAt": LATER, "reason": "inventory-unavailable",
                "buyerEmail": "buyer@example.test", "buyerAccountId": "acc_buyer",
                "statusBeforeCancellation": "pending-reservation",
                "reservationRequests": [
                    request("r1", "i1", 1, "confirmed", json!("h_r1"), Value::Null),
                    request("r2", "i2", 2, "rejected", Value::Null, json!("none left")),
                ],
            }),
        },
    ];
    assert_eq!(rejected(vec![confirmed("r1")]), Ok(expected.clone()));
    // An order that recorded the rejection alone is told both again.
    let again = (
        "reservation-rejected",
        json!({"reservationRequestId": "r2", "reason": "none left"}),
    );
    assert_eq!(rejected(vec![confirmed("r1"), again.clone()]), Ok(expected));
    let other = with(told("r2"), "reason", Some(json!("other")));
    assert_eq!(
        decide(REJECTED, other, &after(vec![again])),
        Err(Stop::Poison)
    );
    assert_eq!(rejected(vec![confirmed("r2")]), Err(Stop::Poison));
    // Another request's rejection records nothing, whatever it holds.
    let unknown = with(told("r9"), "reason", None);
    assert_eq!(decide(REJECTED, unknown, &after(vec![])), Ok(vec![]));
    for reason in [None, Some(json!("")), Some(json!(3))] {
        let data = with(told("r2"), "reason", reason);
        assert_eq!(decide(REJECTED, data, &after(vec![])), Err(Stop::Poison));
    }
}

#[test]
fn a_release_is_recorded_once_even_after_a_cancellation() {
    let expected = vec![Decision {
        kind: "ordering.order.reservation-released",
        payload: json!({
            "orderId": "ord_1", "reservationRequestId": "r1", "holdId": "h_r1", "releasedAt": AT,
        }),
    }];
    let released = |events| decide(RELEASED, told("r1"), &after(events));
    assert_eq!(released(vec![confirmed("r1")]), Ok(expected.clone()));
    assert_eq!(
        released(vec![confirmed("r1"), ("cancelled", json!({}))]),
        Ok(expected)
    );
    let once = (
        "reservation-released",
        json!({"reservationRequestId": "r1", "releasedAt": AT}),
    );
    assert_eq!(released(vec![confirmed("r1"), once.clone()]), Ok(vec![]));
    let other = with(told("r1"), "holdId", Some(json!("h_other")));
    for events in [vec![confirmed("r1")], vec![confirmed("r1"), once]] {
        assert_eq!(
            decide(RELEASED, other.clone(), &after(events)),
            Err(Stop::Poison)
        );
    }
    assert_eq!(released(vec![]), Err(Stop::Poison));
    // Unless the order was cancelled before it recorded the hold.
    assert_eq!(released(vec![("cancelled", json!({}))]), Ok(vec![]));
    assert_eq!(decide(RELEASED, told("r9"), &after(vec![])), Ok(vec![]));
    for (key, value) in [
        ("holdId", None),
        ("releasedAt", None),
        ("releasedAt", Some(json!(" "))),
    ] {
        assert_eq!(
            decide(
                RELEASED,
                with(told("r1"), key, value),
                &after(vec![confirmed("r1")])
            ),
            Err(Stop::Poison),
            "{key}"
        );
    }
}

#[test]
fn an_order_that_was_never_created_throws() {
    let unknown = with(created(), "orderId", Some(Value::Null));
    for events in [
        vec![],
        vec![("pending-payment-recorded", json!({}))],
        vec![("created", unknown)],
        vec![("created", created()), ("archived", json!({}))],
    ] {
        let history = history(events);
        for kind in RESERVATION_TYPES {
            assert_eq!(decide(kind, told("r1"), &history), Err(Stop::Poison));
        }
        assert_eq!(ready(&history, Some(&json!(AT))), Err(Stop::Poison));
    }
}

#[test]
fn a_reservation_fact_names_the_order_stream() {
    let row = fact(CONFIRMED, told("r1"));
    assert_eq!(
        outcome(&row).unwrap().unwrap().stream,
        "ordering.order-ord_1"
    );
    let row = fact(CONFIRMED, with(told("r1"), "orderId", None));
    assert_eq!(
        outcome(&row).unwrap().unwrap().stream,
        "ordering.order-undefined"
    );
    assert!(matches!(
        outcome(&fact("inventory.reservation.requested", json!(3))),
        Ok(None)
    ));
    for data in [json!(null), json!([]), json!("text")] {
        assert_eq!(outcome(&fact(RELEASED, data)).err(), Some(Stop::Data));
    }
    for id in [json!(["ord_1"]), json!({"id": "ord_1"})] {
        let row = fact(REJECTED, with(told("r1"), "orderId", Some(id)));
        assert_eq!(outcome(&row).err(), Some(Stop::Shape));
    }
}

#[test]
fn only_an_order_that_awaits_payment_becomes_ready() {
    let pending = ("pending-payment-recorded", json!({}));
    let at = json!(format!(" {AT} "));
    assert_eq!(
        ready(&after(vec![pending.clone()]), Some(&at)),
        Ok(vec![Decision {
            kind: "ordering.order.ready-for-fulfillment-recorded",
            payload: json!({"orderId": "ord_1", "readyForFulfillmentAt": AT}),
        }])
    );
    for settled in ["ready-for-fulfillment-recorded", "cancelled"] {
        let history = after(vec![pending.clone(), (settled, json!({}))]);
        assert_eq!(ready(&history, None), Ok(vec![]), "{settled}");
    }
    assert_eq!(ready(&after(vec![]), Some(&at)), Err(Stop::Poison));
    for at in [None, Some(json!(null)), Some(json!(5)), Some(json!(" "))] {
        assert_eq!(
            ready(&after(vec![pending.clone()]), at.as_ref()),
            Err(Stop::Poison),
            "{at:?}"
        );
    }
}

#[test]
fn an_order_says_itself_since_when_it_awaits_payment() {
    let waiting = |since: Value| {
        let data = json!({"orderId": "ord_1", "pendingPaymentAt": since});
        ("pending-payment-recorded", data)
    };
    assert_eq!(awaiting(&[]), Ok(None));
    assert_eq!(awaiting(&after(vec![])), Ok(None));
    let paid = (
        "ready-for-fulfillment-recorded",
        json!({"orderId": "ord_1", "readyForFulfillmentAt": AT}),
    );
    // Paid since, it still tells when it began to wait.
    for history in [
        vec![waiting(json!(AT))],
        vec![
            waiting(json!("2026-11-01T00:00:00.000Z")),
            waiting(json!(AT)),
        ],
        vec![waiting(json!(AT)), paid],
    ] {
        assert_eq!(awaiting(&after(history)), Ok(Some(AT.to_owned())));
    }
    for none in [json!(""), Value::Null] {
        assert_eq!(awaiting(&after(vec![waiting(none)])), Ok(None));
    }
    assert_eq!(awaiting(&after(vec![waiting(json!(7))])), Err(Stop::Shape));
    // What the incumbent's fold throws on.
    let unknown = ("unknown", json!({}));
    assert_eq!(awaiting(&after(vec![unknown])), Err(Stop::Poison));
}

#[test]
fn a_payment_fact_plans_what_the_incumbent_writes() {
    let text = |value: &str| Some(value.to_owned());
    let paid = json!({
        "paymentId": "pay_1", "orderIds": ["ord_1", "ord_2"], "buyerAccountId": "acc_buyer",
        "amount": "12.50", "currencyCode": "USD", "processorName": "stripe",
        "processorPaymentReference": null, "processorStatus": 5, "capturedAt": AT,
        "paymentMethodCategory": "bank-account", "createdAt": AT, "failedAt": AT,
        "failureCode": "declined", "cancelledAt": LATER,
    });
    let orders = vec!["ord_1", "ord_2"];
    assert_eq!(
        payment(&fact(STARTED, paid.clone())),
        Ok(Some(Payment::Started {
            orders: orders.clone(),
            payment: text("pay_1"),
            category: text("bank-account"),
            at: text(AT),
        }))
    );
    assert_eq!(
        payment(&fact(CAPTURED, paid.clone())),
        Ok(Some(Payment::Captured {
            orders: orders.clone(),
            binds: [
                text("pay_1"),
                text("acc_buyer"),
                text("12.50"),
                text("USD"),
                text("stripe"),
                None,
                text("5"),
                text(AT),
            ],
            at: Some(&json!(AT)),
        }))
    );
    assert_eq!(
        payment(&fact(FAILED, paid.clone())),
        Ok(Some(Payment::Ended {
            orders: Some(orders),
            payment: text("pay_1"),
            at: text(AT),
            code: text("declined"),
        }))
    );
    // A cancelled payment names no order of its own.
    assert_eq!(
        payment(&fact(PAYMENT_CANCELLED, paid.clone())),
        Ok(Some(Payment::Ended {
            orders: None,
            payment: text("pay_1"),
            at: text(LATER),
            code: text("payment-cancelled"),
        }))
    );
    // A payment without orders is captured all the same.
    for orders in [None, Some(json!(null)), Some(json!([]))] {
        let data = with(paid.clone(), "orderIds", orders);
        for kind in [STARTED, FAILED] {
            assert_eq!(payment(&fact(kind, data.clone())), Ok(None), "{kind}");
        }
        assert!(matches!(
            payment(&fact(CAPTURED, data)),
            Ok(Some(Payment::Captured { orders, .. })) if orders.is_empty()
        ));
    }
    assert_eq!(
        payment(&fact("payments.payment-refunded", json!(3))),
        Ok(None)
    );
}

#[test]
fn a_payment_value_this_port_does_not_evaluate_stalls() {
    for kind in PAYMENT_TYPES {
        for data in [json!(null), json!([]), json!("text")] {
            assert_eq!(payment(&fact(kind, data)), Err(Stop::Data));
        }
        let data = json!({"orderIds": ["ord_1"], "paymentId": {"id": "pay_1"}});
        assert_eq!(payment(&fact(kind, data)), Err(Stop::Shape), "{kind}");
    }
    for orders in [
        json!("ord_1"),
        json!(["ord_1", 5]),
        json!([null]),
        json!({}),
    ] {
        for kind in [STARTED, CAPTURED, FAILED] {
            let data = json!({"orderIds": orders});
            assert_eq!(payment(&fact(kind, data)), Err(Stop::Shape), "{orders}");
        }
    }
}

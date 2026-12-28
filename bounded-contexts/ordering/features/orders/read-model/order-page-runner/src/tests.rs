use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const RECORDED: &str = "2026-12-09T00:00:00.000Z";
const ULID: &str = "01JFXYZ8ABCDEFGHJKMNPQRSTV";
const GROUPS: [Group; 2] = [Group::Orders, Group::Shipments];

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: RECORDED.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn group_of(kind: &str) -> Group {
    if ORDER_EVENT_TYPES.contains(&kind) {
        Group::Orders
    } else {
        Group::Shipments
    }
}

fn plan_of(kind: &str, payload: Value) -> Result<Option<Plan>, Stop> {
    plan(group_of(kind), &fact(kind, payload))
}

fn planned(kind: &str, payload: Value) -> Plan {
    plan_of(kind, payload).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

const ORDERS: &str = include_str!("../../projection.ts");
const SHIPMENTS: &str = include_str!("../../../integrations/fulfillment/fulfillment-projection.ts");
const CAPACITY: &str = include_str!("../../../api/order-capacity.ts");
const RUNTIME: &str = include_str!("../../../api/runtime.ts");

fn incumbent(group: Group) -> &'static str {
    match group {
        Group::Orders => ORDERS,
        Group::Shipments => SHIPMENTS,
    }
}

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
    assert_eq!(text.matches(from).count(), 1, "{from}");
    let start = text.find(from).unwrap();
    let end = start + text[start..].find(to).unwrap() + to.len();
    &text[start..end]
}

/// The rules this port mirrors in Rust rather than in SQL, pinned whole: the
/// display reference, the claim's release, the capacity decision and the signal.
#[test]
fn the_ported_rules_are_pinned() {
    let capacity = |name: &str| between(CAPACITY, &format!("{name}("), "\n}\n");
    for (name, text, length, hash) in [
        (
            "display-reference.ts",
            include_str!("../../display-reference.ts"),
            2274,
            0xd480_2bd0_6560_7df3,
        ),
        (
            "primitives/display-reference.ts",
            include_str!("../../../../../../../contracts/primitives/display-reference.ts"),
            4085,
            0xe2a1_ff92_cab8_46da,
        ),
        (
            "seller-capacity-signal.ts",
            include_str!("../../../domain/seller-capacity-signal.ts"),
            3499,
            0xb771_45c9_4fce_e709,
        ),
        (
            "seedAndLockCapacityRow",
            capacity("async function seedAndLockCapacityRow"),
            705,
            0x53c5_638e_ed90_1604,
        ),
        (
            "countOpenClaims",
            capacity("async function countOpenClaims"),
            415,
            0x1232_ed49_bfe3_ee35,
        ),
        (
            "releaseSellerOrderCapacityClaim",
            capacity("export async function releaseSellerOrderCapacityClaim"),
            485,
            0x1c65_d625_1e16_3fcf,
        ),
        (
            "reconcileSellerOrderCapacity",
            capacity("export async function reconcileSellerOrderCapacity"),
            888,
            0x0e73_f8ad_e742_4344,
        ),
        (
            "reconcileAndSignalSellerCapacity",
            between(
                RUNTIME,
                "  const reconcileAndSignalSellerCapacity = async (",
                "        transactionClient,\n      );\n      return;\n",
            ),
            861,
            0x9cf7_e700_e297_7961,
        ),
    ] {
        assert_eq!(
            (text.len(), fnv(text)),
            (length, hash),
            "{name} changed: revisit the port"
        );
    }
}

#[test]
fn the_replays_name_the_incumbent_groups() {
    for group in GROUPS {
        let replay = group.replay();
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
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    for (group, prefixes) in [
        (Group::Orders, json!(ORDER_STREAM_PREFIXES)),
        (Group::Shipments, json!("<undefined>")),
    ] {
        let replay = group.replay();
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
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["streamPrefixes"], prefixes);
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
    }
}

/// Ordering declares both groups' reset and tables, and gives each handler set
/// the same capacity signal.
#[test]
fn the_context_declares_the_resets_tables_and_signal() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    for group in GROUPS {
        let replay = group.replay();
        let groups: Vec<&Value> = context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
        assert_eq!(groups[0]["ownedTables"], json!(group.owned_tables()));
        assert_eq!(groups[0]["sourceContextNames"], json!([replay.source]));
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
    }
    for (source, wired) in [
        (
            RUNTIME,
            r#"      createProjectionHandlerSet({
        projectionName: "ordering-order-projection",
        handlers: buildOrderingOrderProjectionHandlers(deps.db, {
          onOrderCapacityReleased: ({ sellerAccountId, context }) =>
            reconcileAndSignalSellerCapacity(sellerAccountId, context),
        }),
      }),"#,
        ),
        (
            RUNTIME,
            "    reconcileSellerOrderCapacitySignal: (sellerAccountId, context) =>\n      reconcileAndSignalSellerCapacity(sellerAccountId, context),\n",
        ),
        (
            include_str!("../../../../../index.ts"),
            r#"          "fulfillment.ordering-fulfillment-cancellation-inputs": () =>
            buildOrderingFulfillmentCancellationProjectionHandlers(services.db, {
              onOrderCapacityReleased: ({ sellerAccountId, context }) =>
                services.orders.reconcileSellerOrderCapacitySignal(sellerAccountId, context),
            }),"#,
        ),
    ] {
        assert_eq!(source.matches(wired).count(), 1, "{wired}");
    }
}

/// A payload whose every member the incumbent reads holds its own path.
fn named() -> Value {
    let names = |prefix: &str, names: &str| -> Map<String, Value> {
        names
            .split_whitespace()
            .map(|name| (name.to_owned(), json!(format!("{prefix}{name}"))))
            .collect()
    };
    let mut payload = names(
        "",
        "orderId sourceType sourceReferenceId buyerAccountId sellerAccountId shippingOption \
         itemSubtotalAmount shippingBaseAmount shippingDiscountAmount shippingAllowanceAmount \
         shippingOverageAmount protectionAmount protectionAllowanceAmount protectionOverageAmount \
         shippingChargeAmount salesTaxAmount totalAmount shippingDestinationSnapshot \
         shippingOriginSnapshot shippingPlanSnapshot holdId inventoryItemId quantity \
         pendingPaymentAt paymentDeadlineAt paymentDeadlinePolicy cancelledAt reason releasedAt \
         readyForFulfillmentAt shipmentId createdAt startedAt preparedAt attachedAt dispatchedAt",
    );
    let tax = "taxableAmount jurisdictionCountry jurisdictionState rateBps providerName \
               providerQuoteReference quotedAt";
    let terms = "marketplaceSalesFeeAmount sellerNetAmount sellerItemNetAmount protectionAmount \
                 protectionAllowanceAmount protectionOverageAmount sellerPayoutAmount \
                 shippingAllowancePercentageBps termsScheduleId termsAgreementId termsResolvedAt";
    let line = "lineId listingId inventoryItemId catalogItemId productId itemTitle itemSubtitle \
                productSummary unitPriceAmount quantity lineTotalAmount \
                marketplaceSalesFeePercentageBps marketplaceSalesFeeFixedAmount \
                marketplaceSalesFeeCapAmount marketplaceSalesFeeUnitAmount \
                marketplaceSalesFeeTotalAmount sellerNetUnitAmount sellerNetTotalAmount \
                listingEvidenceSnapshot cardVariant";
    payload.insert("taxSnapshot".into(), Value::Object(names("tax.", tax)));
    payload.insert(
        "commercialTermsSnapshot".into(),
        Value::Object(names("terms.", terms)),
    );
    let mut line = names("line.", line);
    line.insert(
        "selectedOptions".into(),
        json!([{ "optionId": "foil", "dimensionId": "finish" }]),
    );
    payload.insert("lines".into(), json!([line]));
    Value::Object(payload)
}

/// A bind list's expressions: split at the commas outside any bracket.
fn expressions(list: &str) -> Vec<&str> {
    let (mut found, mut depth, mut from) = (Vec::new(), 0, 0);
    for (at, c) in list.char_indices() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | '}' => depth -= 1,
            ']' if depth > 0 => depth -= 1,
            ',' | ']' if depth == 0 => {
                found.push(list[from..at].trim());
                from = at + 1;
                if c == ']' {
                    break;
                }
            }
            _ => {}
        }
    }
    found.retain(|expression| !expression.is_empty());
    found
}

/// What one of the incumbent's value expressions gives over a payload.
fn value(expression: &str, data: &Value) -> Option<Value> {
    if expression.contains(" ?? ") {
        let mut last = None;
        for part in expression.split(" ?? ") {
            last = value(part, data);
            if last.as_ref().is_some_and(|value| !value.is_null()) {
                break;
            }
        }
        return last;
    }
    if let Some(path) = expression.strip_prefix("data.") {
        return path
            .split('.')
            .try_fold(data, |at, name| at.get(name))
            .cloned();
    }
    if let Some(name) = expression.strip_prefix("line.") {
        return data["lines"][0].get(name).cloned();
    }
    Some(match expression {
        "event.timing.recordedAt" => json!(RECORDED),
        "displayReference" => json!(display_reference(data["orderId"].as_str().unwrap())),
        "index" => json!(0),
        literal => serde_json::from_str(literal).unwrap_or_else(|_| panic!("{literal}")),
    })
}

/// The text node-postgres binds for one of the incumbent's expressions.
fn bound(expression: &str, data: &Value) -> Option<String> {
    let options = "Array.isArray(line.selectedOptions) ? line.selectedOptions : []";
    let evidence = "line.listingEvidenceSnapshot";
    if expression == format!("JSON.stringify({options})") {
        let options = value("line.selectedOptions", data).filter(Value::is_array);
        return Some(js::stringify(&options.unwrap_or(json!([]))));
    }
    if expression == format!("{evidence} ? JSON.stringify({evidence}) : null") {
        let evidence = value(evidence, data);
        return truthy(evidence.as_ref()).then(|| js::stringify(&evidence.unwrap()));
    }
    if let Some(inner) = expression.strip_prefix("JSON.stringify(") {
        let inner = inner.strip_suffix(')').unwrap();
        return value(inner, data).as_ref().map(js::stringify);
    }
    match value(expression, data)? {
        Value::Null => None,
        Value::String(text) => Some(text),
        other => Some(js::stringify(&other)),
    }
}

/// `named` and the payloads that take each of its `??` and `?:` branches.
fn payloads() -> Vec<Value> {
    let mut payloads = vec![named()];
    let mut edit = |change: &dyn Fn(&mut Value)| {
        let mut payload = named();
        change(&mut payload);
        payloads.push(payload);
    };
    let optional = [
        "shippingAllowanceAmount",
        "shippingOverageAmount",
        "protectionAmount",
        "protectionAllowanceAmount",
        "protectionOverageAmount",
        "shippingPlanSnapshot",
    ];
    let terms = [
        "protectionAmount",
        "protectionAllowanceAmount",
        "protectionOverageAmount",
        "sellerItemNetAmount",
        "sellerPayoutAmount",
        "shippingAllowancePercentageBps",
    ];
    let line = [
        "marketplaceSalesFeePercentageBps",
        "marketplaceSalesFeeFixedAmount",
        "marketplaceSalesFeeCapAmount",
        "selectedOptions",
        "listingEvidenceSnapshot",
    ];
    let mut clear = |null: bool, with_terms: bool| {
        edit(&|payload| {
            let unset = |at: &mut Value, names: &[&str]| {
                for name in names {
                    if null {
                        at[*name] = Value::Null;
                    } else {
                        at.as_object_mut().unwrap().remove(*name);
                    }
                }
            };
            unset(payload, &optional);
            unset(&mut payload["lines"][0], &line);
            if with_terms {
                unset(&mut payload["commercialTermsSnapshot"], &terms);
            }
        });
    };
    for null in [false, true] {
        clear(null, false);
        clear(null, true);
    }
    // Falsy and empty members that `??` keeps and `?:` does not.
    edit(&|payload| {
        payload["shippingAllowanceAmount"] = json!("");
        payload["protectionAmount"] = json!(0);
        payload["shippingPlanSnapshot"] = json!(false);
        payload["shippingDestinationSnapshot"] = Value::Null;
        payload
            .as_object_mut()
            .unwrap()
            .remove("shippingOriginSnapshot");
        payload["commercialTermsSnapshot"]["shippingAllowancePercentageBps"] = json!(0);
        payload["lines"][0]["listingEvidenceSnapshot"] = json!("");
        payload["lines"][0]["marketplaceSalesFeeFixedAmount"] = json!(0.3);
        payload["lines"][0]["selectedOptions"] = json!({ "0": "not a list" });
    });
    edit(&|payload| {
        payload["orderId"] = json!(format!("ord_{ULID}"));
        payload["lines"][0]["listingEvidenceSnapshot"] = json!({ "photos": [1e21] });
    });
    payloads
}

/// Every statement is the incumbent's text, in its handler's order, and its
/// binds are the values the incumbent's own bind expressions give over the same
/// payload, so a change to either fails until the port is revisited.
#[test]
fn the_statements_and_binds_are_the_incumbents() {
    for group in GROUPS {
        let source = incumbent(group);
        let mut total = 0;
        for kind in group.replay().event_types {
            let start = source
                .find(&format!("\"{kind}\": async (event) => {{"))
                .unwrap_or_else(|| panic!("{kind}"));
            let mut rest = &source[start..];
            let mut lists = Vec::new();
            for statement in planned(kind, named()).statements {
                total += 1;
                let text = format!("`{}`,", statement.sql);
                let at = rest.find(&text).unwrap_or_else(|| panic!("{kind} {text}"));
                // No other statement sits between this one and the last.
                assert!(!rest[..at].contains('`'), "{kind} {text}");
                rest = &rest[at + text.len()..];
                lists.push(expressions(rest.trim_start().strip_prefix('[').unwrap()));
            }
            // The handler has no further statement.
            let end = rest.find("async (event) => {").unwrap_or(rest.len());
            assert!(!rest[..end].contains('`'), "{kind}");
            for payload in payloads() {
                let statements = planned(kind, payload.clone()).statements;
                assert_eq!(statements.len(), lists.len(), "{kind}");
                for (statement, list) in statements.iter().zip(&lists) {
                    let expected: Vec<_> = list.iter().map(|e| bound(e, &payload)).collect();
                    assert_eq!(statement.values, expected, "{kind} {payload}");
                }
            }
        }
        // The order group's display reference wraps its first query's result.
        assert_eq!(source.matches("db.query").count(), total);
    }
    // The capacity statements, whose functions `the_ported_rules_are_pinned` holds.
    for (sql, binds) in [
        (RELEASE_SQL, "    [orderId, releasedAt],\n"),
        (SEED_CAPACITY_SQL, "    [sellerAccountId],\n"),
        (LOCK_CAPACITY_SQL, "    [sellerAccountId],\n"),
        (COUNT_CLAIMS_SQL, "    [sellerAccountId],\n"),
    ] {
        assert_eq!(
            CAPACITY.matches(&format!("`{sql}`,\n{binds}")).count(),
            1,
            "{sql}"
        );
    }
}

/// Each line is bound at its own index.
#[test]
fn a_created_order_binds_its_lines_in_order() {
    let mut payload = named();
    payload["lines"] = json!([{ "lineId": "l1" }, { "lineId": "l2" }, "l3", 4, []]);
    let planned = planned(CREATED, payload);
    assert!(planned.release.is_none());
    let sql: Vec<_> = planned.statements.iter().map(|s| s.sql).collect();
    assert_eq!(
        sql,
        [
            CREATED_SQL,
            DELETE_LINES_SQL,
            DELETE_HOLDS_SQL,
            LINE_SQL,
            LINE_SQL,
            LINE_SQL,
            LINE_SQL,
            LINE_SQL
        ]
    );
    let lines: Vec<_> = planned.statements[3..]
        .iter()
        .map(|s| s.values[..3].to_vec())
        .collect();
    assert_eq!(
        lines,
        [
            [s("orderId"), s("l1"), s("0")],
            [s("orderId"), s("l2"), s("1")],
            // A line that is not an object has none of its members.
            [s("orderId"), None, s("2")],
            [s("orderId"), None, s("3")],
            [s("orderId"), None, s("4")],
        ]
    );
}

/// A cancelled order ends its own claim, a dispatched shipment that of the
/// order its page names, and nothing else ends one.
#[test]
fn only_a_cancellation_and_a_dispatch_end_an_open_order() {
    for group in GROUPS {
        for kind in group.replay().event_types {
            let release = planned(kind, named()).release;
            let expected = match *kind {
                CANCELLED => Some(Release {
                    order: Ended::Named(s("orderId")),
                    at: s("cancelledAt"),
                }),
                DISPATCHED => Some(Release {
                    order: Ended::Returned,
                    at: s("dispatchedAt"),
                }),
                _ => None,
            };
            assert_eq!(release, expected, "{kind}");
        }
    }
    let statement = |order, returned| {
        let release = Release { order, at: s(AT) };
        release.statement(returned).map(|statement| {
            assert_eq!(statement.sql, RELEASE_SQL);
            statement.values
        })
    };
    // The order a cancellation names is bound whatever it is.
    for named in [s("ord_1"), s(""), None] {
        assert_eq!(
            statement(Ended::Named(named.clone()), s("ignored")),
            Some(vec![named, s(AT)])
        );
    }
    assert_eq!(
        statement(Ended::Returned, s("ord_1")),
        Some(vec![s("ord_1"), s(AT)])
    );
    for returned in [None, s("")] {
        assert_eq!(statement(Ended::Returned, returned), None);
    }
    // The incumbent's conditions, as text.
    assert!(ORDERS.contains(
        r#"      const sellerAccountId = await releaseSellerOrderCapacityClaim(db, data.orderId, data.cancelledAt);
      if (sellerAccountId) {
        await options.onOrderCapacityReleased?.({
          sellerAccountId,
          context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace } as EventStoreContext,
        });
      }
"#
    ));
    assert!(SHIPMENTS.contains(
        r#"      const orderId = updated.rows[0]?.order_id;
      if (orderId) {
        const sellerAccountId = await releaseSellerOrderCapacityClaim(db, orderId, data.dispatchedAt);
        if (sellerAccountId) {
          await options.onOrderCapacityReleased?.({
            sellerAccountId,
            context: { tenantId: event.tenantId, audit: event.audit, trace: event.trace } as EventStoreContext,
          });
        }
      }
"#
    ));
}

#[test]
fn a_crossing_signals_once() {
    let reached = || fact(REACHED, json!({ "accountId": "acc_1" }));
    let cleared = || fact(CLEARED, json!({ "accountId": "acc_1" }));
    let account = json!({ "accountId": "acc_1" });
    for (history, at_capacity, expected) in [
        (vec![], false, None),
        (vec![], true, Some(REACHED)),
        (vec![reached()], true, None),
        (vec![reached()], false, Some(CLEARED)),
        (vec![reached(), cleared()], false, None),
        (vec![reached(), cleared()], true, Some(REACHED)),
    ] {
        assert_eq!(
            signal(&history, "acc_1", at_capacity),
            Ok(expected.map(|kind| (kind, account.clone())))
        );
    }
    // The payload is trimmed; the stream's name is not.
    assert_eq!(
        signal(&[], "\u{feff} acc_1\u{a0}", true),
        Ok(Some((REACHED, account)))
    );
    assert_eq!(signal_stream(" acc_1 "), "ordering.seller-capacity- acc_1 ");
    assert_eq!(
        RUNTIME
            .matches("streamId: `ordering.seller-capacity-${sellerAccountId}`,")
            .count(),
        2
    );
    // A blank account throws before the state is compared.
    for at_capacity in [true, false] {
        assert_eq!(signal(&[], " \t", at_capacity), Err(Stop::Poison));
    }
    // So do a type the signal does not know and a payload that is not an object.
    for event in [
        fact("ordering.seller-capacity.other", json!({})),
        fact(REACHED, json!([])),
        fact(CLEARED, Value::Null),
    ] {
        assert_eq!(signal(&[event], "acc_1", true), Err(Stop::Poison));
    }
}

#[test]
fn the_incumbents_throws_quarantine() {
    let without = |name: &str| {
        let mut payload = named();
        payload.as_object_mut().unwrap().remove(name);
        payload
    };
    let with = |name: &str, value: Value| {
        let mut payload = named();
        payload[name] = value;
        payload
    };
    for payload in [
        without("taxSnapshot"),
        with("taxSnapshot", Value::Null),
        without("commercialTermsSnapshot"),
        with("commercialTermsSnapshot", Value::Null),
        without("lines"),
        with("lines", Value::Null),
        with("lines", json!({ "0": {} })),
        with("lines", json!("lines")),
        with("lines", json!([{}, null])),
    ] {
        assert_eq!(
            plan_of(CREATED, payload.clone()),
            Err(Stop::Poison),
            "{payload}"
        );
    }
    // A snapshot that is not an object has no members, which the page refuses.
    let bare = planned(CREATED, with("taxSnapshot", json!("none")));
    assert_eq!(bare.statements[0].values[17..24], [const { None }; 7]);
}

#[test]
fn an_uncoerced_scalar_or_a_non_object_payload_stalls() {
    for group in GROUPS {
        for kind in group.replay().event_types {
            let member = match group {
                Group::Orders if [RESERVATION_CONFIRMED, RESERVATION_RELEASED].contains(kind) => {
                    "holdId"
                }
                Group::Orders => "orderId",
                Group::Shipments => "shipmentId",
            };
            for value in [json!([]), json!({ "a": 1 })] {
                let mut payload = named();
                payload[member] = value;
                assert_eq!(
                    plan_of(kind, payload),
                    Err(Stop::Coercion(member)),
                    "{kind}"
                );
            }
            for payload in [Value::Null, json!("x"), json!([1]), json!(3)] {
                assert_eq!(plan_of(kind, payload), Err(Stop::Data), "{kind}");
            }
        }
    }
}

#[test]
fn a_group_passes_over_every_other_type() {
    for (group, other) in [
        (Group::Orders, Group::Shipments),
        (Group::Shipments, Group::Orders),
    ] {
        for kind in other
            .replay()
            .event_types
            .iter()
            .chain(&["ordering.order.reservation-rejected", REACHED])
        {
            assert_eq!(plan(group, &fact(kind, json!(1))), Ok(None));
        }
    }
}

#[test]
fn a_display_reference_is_the_ulids_last_eight_characters() {
    for (id, reference) in [
        (format!("ord_{ULID}"), "ORD-MNPQRSTV".to_owned()),
        (
            format!("ord_{}", ULID.to_lowercase()),
            "ORD-MNPQRSTV".to_owned(),
        ),
        (format!("sup_{ULID}"), "SUP-MNPQRSTV".to_owned()),
        // JavaScript upper-cases a long s to S before it matches.
        (
            "ord_01JFXYZ8ABCDEFGHJKMNPQRST\u{17f}".to_owned(),
            "ORD-MNPQRSTS".to_owned(),
        ),
    ] {
        assert_eq!(display_reference(&id), reference);
    }
    for raw in [
        "",
        "ord_seed_checkout_pending",
        "ord_1",
        "ORD_01JFXYZ8ABCDEFGHJKMNPQRSTV",
        "acc_01JFXYZ8ABCDEFGHJKMNPQRSTV",
        "ord_01JFXYZ8ABCDEFGHJKMNPQRSTU",
    ] {
        assert_eq!(display_reference(raw), raw);
    }
}

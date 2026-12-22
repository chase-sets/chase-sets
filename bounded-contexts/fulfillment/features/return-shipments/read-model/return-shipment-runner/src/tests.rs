use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.return-shipment-rsh_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-09T00:00:00.000Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Vec<Statement> {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn incumbent() -> String {
    include_str!("../../projection.ts").replace("\r\n", "\n")
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:fulfillment:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:fulfillment.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Fulfillment's worker graph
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
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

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
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: FULFILLMENT_RETURN_SHIPMENT_PROJECTION,
        handlers: buildFulfillmentReturnShipmentProjectionHandlers(deps.db),
      }),"#
    ));
    assert!(runtime.contains(&format!(
        "export const FULFILLMENT_RETURN_SHIPMENT_PROJECTION = \"{PROJECTION}\";"
    )));
}

/// A payload whose every scalar the incumbent reads holds its own name.
fn named(destination_type: &str) -> Value {
    let names = |names: &[&str]| -> Value {
        Value::Object(names.iter().map(|n| ((*n).into(), json!(n))).collect())
    };
    let mut payload = names(&[
        "cancelledAt",
        "carrierName",
        "costAllocationReference",
        "costPayer",
        "custodyIdentifier",
        "deliveredAt",
        "detail",
        "estimatedPostageAmountCents",
        "exceptionType",
        "expiredAt",
        "facilityId",
        "failedAt",
        "failureDetail",
        "failureReason",
        "labelDocumentUrl",
        "labelProviderReference",
        "measuredWeightOunces",
        "nextAction",
        "notes",
        "observedAt",
        "occurredAt",
        "operatorUserId",
        "orderId",
        "outboundShipmentId",
        "owner",
        "packageCondition",
        "postageAmountCents",
        "postageCurrency",
        "postageProviderLabelId",
        "postageProviderMode",
        "postageProviderName",
        "postageProviderShipmentId",
        "raisedAt",
        "readyAt",
        "reason",
        "receivedAt",
        "reconciledAt",
        "reconciledByUserId",
        "refundReference",
        "refundStatus",
        "remedyId",
        "requestedAt",
        "returnByDeadlineAt",
        "returnDirective",
        "returnShipmentId",
        "sealCondition",
        "shipByDeadlineAt",
        "stationId",
        "supportRequestId",
        "trackingIdentifier",
        "unidentifiedPackageId",
        "voidedAt",
    ]);
    payload["affectedOrderLineIds"] = json!(["orl_1", "orl_2"]);
    payload["evidence"] = json!([{ "attachmentId": "att_1" }]);
    payload["shipFromSnapshot"] = json!({ "city": "Trenton" });
    payload["packageRequirements"] = json!({ "sleeve": true });
    payload["metadata"] = names(&["policyVersion", "idempotencyKey"]);
    payload["intake"] = names(&["receivedAt", "disposition"]);
    payload["correction"] = names(&["custodyIdentifier", "owner", "nextAction", "correctedAt"]);
    payload["destinationSnapshot"] = names(&[
        "facilityId",
        "configVersion",
        "selectionPolicyVersion",
        "snapshotVersion",
        "displayName",
        "displayInstructions",
        "region",
    ]);
    payload["destinationSnapshot"]["destinationType"] = json!(destination_type);
    payload["destinationSnapshot"]["postalAddress"] = names(&["city", "state"]);
    payload
}

/// The member a TypeScript path reads from the payload.
fn at<'a>(payload: &'a Value, path: &str) -> &'a Value {
    let path = path.strip_prefix("data.").unwrap_or(path);
    let path = match path.strip_prefix("destination") {
        Some(rest) if rest.is_empty() || rest.starts_with('.') => {
            format!("destinationSnapshot{rest}")
        }
        _ => path.to_owned(),
    };
    path.split('.').fold(payload, |value, name| {
        value
            .get(name)
            .unwrap_or_else(|| panic!("{path} names nothing"))
    })
}

/// A list's or call's top-level arguments.
fn arguments(text: &str) -> Vec<String> {
    let mut depth = 0;
    let mut arguments = vec![String::new()];
    for c in text.chars() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            _ => {}
        }
        if c == ',' && depth == 0 {
            arguments.push(String::new());
        } else {
            arguments.last_mut().unwrap().push(c);
        }
    }
    arguments
        .iter()
        .map(|a| a.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|a| !a.is_empty())
        .collect()
}

/// The text up to the bracket that closes the one it starts inside.
fn enclosed(text: &str) -> &str {
    let mut depth = 1;
    for (i, c) in text.char_indices() {
        match c {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return &text[..i];
        }
    }
    panic!("unclosed");
}

fn call<'a>(expression: &'a str, name: &str) -> Option<&'a str> {
    expression
        .strip_prefix(name)?
        .strip_prefix('(')?
        .strip_suffix(')')
}

/// A literal or a payload member.
fn value(payload: &Value, expression: &str) -> Value {
    match expression {
        "null" => Value::Null,
        quoted if quoted.starts_with('"') => serde_json::from_str(quoted).unwrap(),
        path => at(payload, path).clone(),
    }
}

/// What one of the incumbent's bind expressions gives over `payload`.
fn bound(payload: &Value, expression: &str) -> Option<String> {
    if let Some((condition, branches)) = expression.split_once(" ? ") {
        assert_eq!(
            condition,
            "destination.destinationType === \"platform-facility\""
        );
        let (facility, seller) = branches.split_once(" : ").unwrap();
        let facility_return =
            payload["destinationSnapshot"]["destinationType"] == json!("platform-facility");
        return bound(payload, if facility_return { facility } else { seller });
    }
    if let Some(arguments_) = call(expression, "milestoneJson") {
        let [status, time, detail] = arguments(arguments_).try_into().unwrap();
        let [status, time, detail] = [status, time, detail].map(|e| value(payload, &e).to_string());
        return Some(format!(
            r#"[{{"status":{status},"occurredAt":{time},"detail":{detail}}}]"#
        ));
    }
    if let Some(json) = call(expression, "JSON.stringify") {
        if let Some(members) = json.strip_prefix("[{ ").and_then(|j| j.strip_suffix(" }]")) {
            let members: Vec<_> = arguments(members)
                .iter()
                .map(|member| {
                    let (name, path) = member.split_once(": ").unwrap();
                    format!("\"{name}\":{}", value(payload, path))
                })
                .collect();
            return Some(format!("[{{{}}}]", members.join(",")));
        }
        if let Some(one) = json.strip_prefix('[').and_then(|j| j.strip_suffix(']')) {
            return Some(format!("[{}]", js::stringify(at(payload, one))));
        }
        return Some(js::stringify(at(payload, json)));
    }
    match value(payload, expression) {
        Value::Null => None,
        Value::String(text) => Some(text),
        other => panic!("{expression} is {other}"),
    }
}

/// The incumbent's handler for a type; both versions of a request share one.
fn handler<'a>(source: &'a str, kind: &str) -> &'a str {
    let start = if matches!(kind, REQUESTED | REQUESTED_V2) {
        assert!(source.contains(&format!("\"{kind}\": projectRequested,")));
        "const projectRequested = async (event: Parameters<ProjectorHandlerMap[string]>[0]) => {"
            .to_owned()
    } else {
        format!("\"{kind}\": async (event) => {{")
    };
    let at = source.find(&start).unwrap_or_else(|| panic!("{kind}")) + start.len();
    enclosed(&source[at..])
}

/// Every statement is the incumbent's text, in its handler's order, and its
/// binds are the values the incumbent's bind list gives over the same payload,
/// so a change to either fails until the port is revisited.
#[test]
fn the_statements_and_binds_are_the_incumbents() {
    let source = incumbent();
    let mut statements = 0;
    let mut advanced = 0;
    for kind in EVENT_TYPES {
        for destination in ["platform-facility", "original-seller"] {
            let payload = named(destination);
            let mut rest = handler(&source, kind);
            let planned = planned(kind, payload.clone());
            if let Some(at) = rest.find("await advanceStatus(") {
                advanced += 1;
                assert_eq!(rest.matches("await ").count(), 1, "{kind}");
                let call = enclosed(&rest[at + "await advanceStatus(".len()..]);
                let [id, status, time, detail, operator, customer] =
                    arguments(call).try_into().unwrap();
                assert_eq!(id, "data.returnShipmentId");
                let status = value(&payload, &status).as_str().unwrap().to_owned();
                let set = |column: &str| match value(&payload, column) {
                    Value::Null => String::new(),
                    column => format!(", {} = $3", column.as_str().unwrap()),
                };
                assert_eq!(
                    planned[0].sql,
                    format!(
                        "UPDATE fulfillment_return_shipment_operator_pages\n       SET status = $2, updated_at = $3, milestones = milestones || $4::jsonb{}\n       WHERE return_shipment_id = $1",
                        set(&operator)
                    )
                );
                assert_eq!(
                    planned[1].sql,
                    format!(
                        "UPDATE fulfillment_return_shipment_customer_pages\n       SET status = $2, updated_at = $3{}\n       WHERE return_shipment_id = $1",
                        set(&customer)
                    )
                );
                let time_bind = bound(&payload, &time);
                let milestone = format!("milestoneJson(\"{status}\", {time}, {detail})");
                let shared = [s("returnShipmentId"), Some(status), time_bind];
                assert_eq!(planned[1].values, shared);
                let mut operator = shared.to_vec();
                operator.push(bound(&payload, &milestone));
                assert_eq!(planned[0].values, operator);
                assert_eq!(planned.len(), 2);
                continue;
            }
            for statement in planned {
                statements += 1;
                let text = format!("`{}`,", statement.sql);
                let at = rest.find(&text).unwrap_or_else(|| panic!("{kind} {text}"));
                // No other statement sits between this one and the last.
                assert!(!rest[..at].contains('`'), "{kind} {text}");
                rest = &rest[at + text.len()..];
                let list = rest.trim_start().strip_prefix('[').unwrap();
                let expected: Vec<_> = arguments(enclosed(list))
                    .iter()
                    .map(|e| bound(&payload, e))
                    .collect();
                assert_eq!(statement.values, expected, "{kind} {text}");
            }
            assert!(!rest.contains('`'), "{kind} has another statement");
        }
    }
    // Two destinations each; both versions of a request run the same two
    // statements, and `advanceStatus` holds two.
    assert_eq!(advanced, 2 * source.matches("await advanceStatus(").count());
    assert_eq!(
        source.matches("db.query(").count(),
        2 + statements / 2 - 2,
        "{statements}"
    );
}

/// `advanceStatus` and `milestoneJson` themselves, which the test above fills
/// in by hand.
#[test]
fn the_shared_helpers_are_the_incumbents() {
    let source = incumbent();
    for text in [
        r#"  return JSON.stringify([{ status, occurredAt, detail } satisfies Milestone]);"#,
        r#"    const operatorSets = [
      "status = $2",
      "updated_at = $3",
      "milestones = milestones || $4::jsonb",
      ...(operatorTimestampColumn ? [`${operatorTimestampColumn} = $3`] : []),
    ];
    await db.query(
      `UPDATE fulfillment_return_shipment_operator_pages
       SET ${operatorSets.join(", ")}
       WHERE return_shipment_id = $1`,
      [returnShipmentId, status, updatedAt, milestoneJson(status, updatedAt, milestoneDetail)],
    );
    const customerSets = [
      "status = $2",
      "updated_at = $3",
      ...(customerTimestampColumn ? [`${customerTimestampColumn} = $3`] : []),
    ];
    await db.query(
      `UPDATE fulfillment_return_shipment_customer_pages
       SET ${customerSets.join(", ")}
       WHERE return_shipment_id = $1`,
      [returnShipmentId, status, updatedAt],
    );
  }"#,
        r#"    const affectedOrderLineIds = "affectedOrderLineIds" in data ? data.affectedOrderLineIds : [];
    const destination = data.destinationSnapshot;
    await db.query("#,
    ] {
        assert!(source.contains(text), "{text}");
    }
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        for statement in planned(kind, named("platform-facility")) {
            let highest = (1..=99)
                .rev()
                .find(|n| statement.sql.contains(&format!("${n}")))
                .unwrap();
            assert_eq!(statement.values.len(), highest, "{kind}");
        }
    }
}

/// Only an absent list falls back: version 1 names no lines, and a stored null
/// stays JSON null.
#[test]
fn a_request_without_lines_binds_an_empty_list() {
    let lines = |payload: Value| planned(REQUESTED, payload)[0].values[20].clone();
    let mut payload = named("platform-facility");
    payload["affectedOrderLineIds"] = json!(null);
    assert_eq!(lines(payload.clone()), s("null"));
    payload
        .as_object_mut()
        .unwrap()
        .remove("affectedOrderLineIds");
    assert_eq!(lines(payload), s("[]"));
}

/// `JSON.stringify` leaves out an undefined member and gives undefined, bound as
/// NULL, for an undefined value.
#[test]
fn undefined_members_are_left_out_of_json() {
    let moved = planned(
        IN_TRANSIT,
        json!({ "returnShipmentId": "rsh_1", "occurredAt": AT }),
    );
    assert_eq!(
        moved[0].values[3],
        Some(format!(
            r#"[{{"status":"in-transit","occurredAt":"{AT}"}}]"#
        ))
    );
    let raised = planned(
        EXCEPTION_RAISED,
        json!({ "notes": null, "exceptionType": "lost" }),
    );
    assert_eq!(
        raised[0].values,
        [
            None,
            s("lost"),
            None,
            None,
            s(r#"[{"exceptionType":"lost","notes":null}]"#)
        ]
    );
    let recorded = planned(PACKAGE_RECORDED, json!({ "measuredWeightOunces": 1.5 }));
    assert_eq!(recorded[0].values[7..9], [s("1.5"), None]);
    let mut payload = named("platform-facility");
    payload.as_object_mut().unwrap().remove("shipFromSnapshot");
    payload["packageRequirements"] = json!(null);
    let requested = planned(REQUESTED_V2, payload);
    assert_eq!(
        (&requested[0].values[6], &requested[0].values[11]),
        (&None, &s("null"))
    );
}

/// The handler throws where it reads a member of a missing or null value, which
/// quarantines, before a bind this port does not build is reached.
#[test]
fn unreadable_objects_poison() {
    let removed = |path: &[&str], value: Option<Value>| {
        let mut payload = named("platform-facility");
        payload["remedyId"] = json!([1]);
        let (last, parents) = path.split_last().unwrap();
        let parent = parents.iter().fold(&mut payload, |v, name| &mut v[*name]);
        let parent = parent.as_object_mut().unwrap();
        match value {
            Some(value) => parent.insert((*last).into(), value),
            None => parent.remove(*last),
        };
        payload
    };
    for (kind, path) in [
        (REQUESTED, &["destinationSnapshot"][..]),
        (REQUESTED_V2, &["destinationSnapshot", "postalAddress"]),
        (REQUESTED_V2, &["metadata"]),
        (INTAKE_COMPLETED, &["intake"]),
        (INTAKE_CORRECTED, &["correction"]),
    ] {
        for value in [None, Some(json!(null))] {
            assert_eq!(
                plan(&fact(kind, removed(path, value))),
                Err(Stop::Poison),
                "{kind} {path:?}"
            );
        }
    }
    // A destination without members has no address to read.
    for value in [json!("x"), json!([]), json!(0)] {
        assert_eq!(
            plan(&fact(
                REQUESTED,
                removed(&["destinationSnapshot"], Some(value))
            )),
            Err(Stop::Poison)
        );
    }
}

/// A primitive or array is readable and has none of the members, so they bind
/// NULL and PostgreSQL decides.
#[test]
fn a_value_without_members_binds_null() {
    for value in [json!("x"), json!(false), json!(0), json!(["receivedAt"])] {
        let intake = planned(
            INTAKE_COMPLETED,
            json!({ "returnShipmentId": "rsh_1", "intake": value }),
        );
        assert_eq!(
            intake[0].values,
            [
                s("rsh_1"),
                None,
                Some(js::stringify(&value)),
                s(r#"[{"status":"received"}]"#)
            ]
        );
        let corrected = planned(INTAKE_CORRECTED, json!({ "correction": value }));
        assert_eq!(
            corrected[0].values,
            [
                None,
                Some(format!("[{}]", js::stringify(&value))),
                None,
                None,
                None,
                None
            ]
        );
        let mut payload = named("platform-facility");
        payload["metadata"] = value.clone();
        payload["destinationSnapshot"]["postalAddress"] = value;
        let requested = planned(REQUESTED, payload);
        assert_eq!(requested[0].values[16..18], [None, None]);
        assert_eq!(requested[1].values[5..7], [None, None]);
    }
}

#[test]
fn numbers_and_booleans_bind_through_string() {
    let values = &planned(
        PACKAGE_RECONCILED,
        json!({
            "unidentifiedPackageId": true,
            "returnShipmentId": 1e21,
            "reconciledByUserId": 0.5,
            "reason": -0.0,
        }),
    )[0]
    .values;
    assert_eq!(values, &[s("true"), s("1e+21"), s("0.5"), None, s("0")]);
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["fulfillment.shipment.created", "fulfillment.unhandled"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object, and array or object binds, stall.
#[test]
fn unported_shapes_stop() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
    for (kind, path) in [
        (CANCELLED, &["cancelledAt"][..]),
        (CARRIER_ACCEPTED, &["occurredAt"]),
        (DELIVERED, &["deliveredAt"]),
        (DUPLICATE_SCAN, &["observedAt"]),
        (EXCEPTION_RAISED, &["notes"]),
        (EXPIRED, &["expiredAt"]),
        (INTAKE_COMPLETED, &["intake", "receivedAt"]),
        (INTAKE_CORRECTED, &["correction", "owner"]),
        (IN_TRANSIT, &["returnShipmentId"]),
        (LABEL_FAILED, &["failureDetail"]),
        (LABEL_READY, &["postageAmountCents"]),
        (LABEL_VOIDED, &["refundReference"]),
        (REQUESTED, &["costAllocationReference"]),
        (REQUESTED_V2, &["destinationSnapshot", "configVersion"]),
        (
            REQUESTED_V2,
            &["destinationSnapshot", "postalAddress", "city"],
        ),
        (REQUESTED_V2, &["metadata", "policyVersion"]),
        (PACKAGE_RECONCILED, &["reason"]),
        (PACKAGE_RECORDED, &["measuredWeightOunces"]),
    ] {
        for value in [json!([]), json!({ "a": 1 })] {
            let mut payload = named("platform-facility");
            *path.iter().fold(&mut payload, |v, name| &mut v[*name]) = value;
            assert_eq!(
                plan(&fact(kind, payload)),
                Err(Stop::Coercion(path.last().unwrap())),
                "{kind}"
            );
        }
    }
    // A milestone keeps any JSON its detail holds.
    let moved = planned(
        IN_TRANSIT,
        json!({ "returnShipmentId": "rsh_1", "occurredAt": AT, "detail": { "a": 1 } }),
    );
    assert!(
        moved[0].values[3]
            .as_ref()
            .unwrap()
            .contains(r#""detail":{"a":1}"#)
    );
}

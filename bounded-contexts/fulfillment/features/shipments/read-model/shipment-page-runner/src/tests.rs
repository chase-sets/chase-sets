use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const ULID: &str = "01JFXYZ8ABCDEFGHJKMNPQRSTV";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.shipment-shp_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-09T00:00:00.000Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    super::plan(row, "tnt_1")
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

/// The display-reference sources this port mirrors, pinned whole.
const PINS: [(&str, usize, u64); 2] = [
    ("display-reference.ts", 2339, 0xeeb7_0b90_0f71_95d6),
    (
        "primitives/display-reference.ts",
        4085,
        0xe2a1_ff92_cab8_46da,
    ),
];

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_display_reference_sources_are_pinned_whole() {
    let sources = [
        include_str!("../../display-reference.ts"),
        include_str!("../../../../../../../contracts/primitives/display-reference.ts"),
    ];
    for ((name, length, hash), source) in PINS.into_iter().zip(sources) {
        let text = source.replace("\r\n", "\n");
        assert_eq!(
            (text.len(), fnv(&text)),
            (length, hash),
            "{name} changed: revisit the port"
        );
    }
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
        projectionName: "fulfillment-shipment-projection",
        handlers: buildFulfillmentShipmentProjectionHandlers(deps.db),
      }),"#
    ));
}

/// A payload whose every member the incumbent reads holds its own name.
fn named() -> Value {
    let names = |names: &[&str]| -> Value {
        Value::Object(names.iter().map(|n| ((*n).into(), json!(n))).collect())
    };
    let mut payload = names(&[
        "attachedAt",
        "buyerAccountId",
        "cancelledAt",
        "carrierName",
        "confirmedAt",
        "confirmedQuantity",
        "createdAt",
        "deliveredAt",
        "dispatchedAt",
        "errorCode",
        "errorMessage",
        "exceptionType",
        "failedAt",
        "labelDocumentUrl",
        "labelReference",
        "lineId",
        "notes",
        "orderId",
        "origin",
        "packageCount",
        "postageAmountCents",
        "postageCurrency",
        "postageProviderLabelId",
        "postageProviderMode",
        "postageProviderName",
        "postageProviderShipmentId",
        "postageRateId",
        "postageServiceLevel",
        "preparedAt",
        "raisedAt",
        "reason",
        "refundReference",
        "refundStatus",
        "resolvedAt",
        "returnedAt",
        "sellerAccountId",
        "setAt",
        "shipmentId",
        "shipmentStatus",
        "shippingDestinationSnapshot",
        "shippingMethod",
        "shippingOption",
        "shippingOriginSnapshot",
        "shippingPlanSnapshot",
        "startedAt",
        "trackingIdentifier",
        "unconfirmedAt",
        "voidedAt",
    ]);
    payload["addressOverrideAudit"] = names(&[
        "actor",
        "changedSide",
        "originalRecipientSnapshot",
        "originalSenderSnapshot",
        "reason",
        "submittedRecipientAddress",
        "submittedSenderAddress",
        "timestamp",
    ]);
    payload["lines"] = json!([names(&[
        "catalogItemId",
        "itemSubtitle",
        "itemTitle",
        "lineId",
        "orderLineId",
        "packingConfirmedAt",
        "packingConfirmedQuantity",
        "productId",
        "productSummary",
        "quantity",
    ])]);
    payload
}

/// What one of the incumbent's bind expressions gives over `named`.
fn bound(expression: &str) -> Option<String> {
    let member = |path: &str| {
        let path = path
            .strip_prefix("data.addressOverrideAudit.")
            .or_else(|| path.strip_prefix("data."))
            .or_else(|| path.strip_prefix("line."))
            .unwrap_or_else(|| panic!("{path}"));
        assert!(path.bytes().all(|b| b.is_ascii_alphanumeric()), "{path}");
        path.to_owned()
    };
    if let Some(json) = expression.strip_prefix("JSON.stringify(") {
        let json = json.strip_suffix(')').unwrap();
        return Some(format!("{:?}", member(json.trim_end_matches(" ?? {}"))));
    }
    Some(match expression {
        "event.tenantId" => "tnt_1".into(),
        "displayReference" => "shipmentId".into(),
        "index" => "0".into(),
        "shipmentStatus" => "awaiting-label".into(),
        "labelStatus" => "void-requested".into(),
        "event.timing.occurredAt ?? event.timing.recordedAt" => AT.into(),
        "line.packingConfirmedQuantity ?? (line.packingConfirmedAt ? line.quantity : 0)" => {
            "packingConfirmedQuantity".into()
        }
        other => member(other.trim_end_matches(" ?? null")),
    })
}

/// Every statement is the incumbent's text, in its handler's order, and its
/// binds are the values the incumbent's bind list gives over the same payload,
/// so a change to either fails until the port is revisited.
#[test]
fn the_statements_and_binds_are_the_incumbents() {
    let source = incumbent();
    let mut total = 0;
    for kind in EVENT_TYPES {
        let start = source
            .find(&format!("\"{kind}\": async (event) => {{"))
            .unwrap_or_else(|| panic!("{kind}"));
        let mut rest = &source[start..];
        for statement in planned(kind, named()) {
            if statement.sql == AUTHORITY_SQL {
                continue;
            }
            total += 1;
            let text = format!("`{}`,", statement.sql);
            let at = rest.find(&text).unwrap_or_else(|| panic!("{kind} {text}"));
            // No other statement sits between this one and the last.
            assert!(!rest[..at].contains('`'), "{kind} {text}");
            rest = &rest[at + text.len()..];
            let list = rest.trim_start().strip_prefix('[').unwrap();
            let expected: Vec<_> = list[..list.find(']').unwrap()]
                .split(',')
                .map(str::trim)
                .filter(|e| !e.is_empty())
                .map(bound)
                .collect();
            assert_eq!(statement.values, expected, "{kind} {text}");
        }
        // The handler has no further statement.
        let end = rest.find("async (event) => {").unwrap_or(rest.len());
        assert!(!rest[..end].contains('`'), "{kind}");
    }
    assert_eq!(source.matches("db.query(").count(), total);
}

#[test]
fn the_refund_statuses_are_the_incumbents() {
    let source = incumbent();
    assert!(source.contains(
        r#"  function labelStatusFromRefundStatus(refundStatus: string) {
    if (refundStatus === "refunded") {
      return "voided";
    }
    if (refundStatus === "rejected") {
      return "void-rejected";
    }
    return "void-requested";
  }

  function shipmentStatusFromRefundStatus(refundStatus: string) {
    return refundStatus === "rejected" ? "label-attached" : "awaiting-label";
  }"#
    ));
    let derived = "      const labelStatus = labelStatusFromRefundStatus(data.refundStatus);\n      const shipmentStatus = shipmentStatusFromRefundStatus(data.refundStatus);\n";
    assert_eq!(source.matches(derived).count(), 2);
    for (status, shipment, label) in [
        (json!("refunded"), "awaiting-label", "voided"),
        (json!("rejected"), "label-attached", "void-rejected"),
        (json!("submitted"), "awaiting-label", "void-requested"),
        (json!(null), "awaiting-label", "void-requested"),
        (json!(1), "awaiting-label", "void-requested"),
    ] {
        for kind in [LABEL_VOIDED, LABEL_REFUND_STATUS] {
            let values = &planned(kind, json!({ "refundStatus": status }))[0].values;
            assert_eq!(values[1..3], [s(shipment), s(label)], "{kind} {status}");
        }
    }
}

/// The authority builder is shared with channel records, so its templates are
/// filled as a shipment fills them.
#[test]
fn the_authority_is_the_incumbents() {
    assert!(incumbent().contains(
        r#"        await upsertPostageSubjectAuthority(db, {
          subjectKind: "shipment",
          subjectId: data.shipmentId,
          tenantId: event.tenantId,
          sellerAccountId: data.sellerAccountId,
          resolvedAt: data.createdAt,
        });

        await db.query(`DELETE FROM"#
    ));
    let table = "fulfillment_shipment_tenant_resolutions";
    let same = "${authority.tableName}.tenant_id = EXCLUDED.tenant_id
                AND ${authority.tableName}.seller_account_id = EXCLUDED.seller_account_id";
    let resolved = "${authority.tableName}.status = 'resolved'\n                AND ";
    let authority = include_str!("../../../../../support/runtime-support/postage-authority.ts")
        .replace("\r\n", "\n");
    assert!(authority.contains(&format!("const identityMatches = `{same}`;")));
    assert!(authority.contains(&format!(
        "const remainsAuthoritative = `{resolved}${{identityMatches}}`;"
    )));
    assert!(authority.contains(&format!(
        r#"    input.subjectKind === "shipment"
      ? {{
          tableName: "{table}",
          idColumn: "shipment_id",
        }}"#
    )));
    let filled = authority
        .replace("${remainsAuthoritative}", &format!("{resolved}{same}"))
        .replace("${authority.tableName}", table)
        .replace("${authority.idColumn}", "shipment_id");
    assert!(filled.contains(&format!(
        "`{AUTHORITY_SQL}`,\n    [input.subjectId, input.tenantId, input.sellerAccountId, input.resolvedAt],"
    )));
    let planned = planned(CREATED, named());
    assert_eq!(planned[1].sql, AUTHORITY_SQL);
    assert_eq!(
        planned[1].values,
        ["shipmentId", "tnt_1", "sellerAccountId", "createdAt"].map(s)
    );
}

/// A creation writes its page, authority and line removal, then each line at
/// its index, with the packed quantity the incumbent falls back to.
#[test]
fn a_created_shipment_binds_its_lines_in_order() {
    let planned = planned(
        CREATED,
        json!({
            "shipmentId": format!("shp_{ULID}"),
            "shippingDestinationSnapshot": { "a": null, "b": 1 },
            "shippingPlanSnapshot": null,
            "lines": [
                { "lineId": "l1", "quantity": 3 },
                { "lineId": "l2", "quantity": 3, "packingConfirmedAt": AT },
                { "lineId": "l3", "quantity": 3, "packingConfirmedAt": "" },
                { "lineId": "l4", "quantity": 3, "packingConfirmedAt": AT, "packingConfirmedQuantity": 0 },
                { "lineId": "l5", "packingConfirmedQuantity": null, "packingConfirmedAt": AT },
                "l6",
            ],
        }),
    );
    let sql: Vec<_> = planned.iter().map(|p| p.sql).collect();
    let mut expected = vec![CREATED_SQL, AUTHORITY_SQL, DELETE_LINES_SQL];
    expected.extend([LINE_SQL; 6]);
    assert_eq!(sql, expected);
    assert_eq!(
        planned[0].values[6..10],
        [s(r#"{"a":null,"b":1}"#), None, s("{}"), s("SHP-MNPQRSTV")]
    );
    let lines: Vec<_> = planned[3..]
        .iter()
        .map(|p| {
            [
                p.values[1].clone(),
                p.values[2].clone(),
                p.values[9].clone(),
                p.values[10].clone(),
            ]
        })
        .collect();
    assert_eq!(
        lines,
        [
            [s("l1"), s("0"), s("3"), s("0")],
            [s("l2"), s("1"), s("3"), s("3")],
            [s("l3"), s("2"), s("3"), s("0")],
            [s("l4"), s("3"), s("3"), s("0")],
            [s("l5"), s("4"), None, None],
            // A primitive line has no members.
            [None, s("5"), None, s("0")],
        ]
    );
}

/// `data.lines.entries()` and `line.lineId` throw where there is nothing to
/// read, which quarantines.
#[test]
fn unreadable_lines_poison() {
    for lines in [
        json!(null),
        json!("l1"),
        json!({ "0": {} }),
        json!([{}, null]),
    ] {
        assert_eq!(
            plan(&fact(CREATED, json!({ "lines": lines }))),
            Err(Stop::Poison),
            "{lines}"
        );
    }
    assert_eq!(plan(&fact(CREATED, json!({}))), Err(Stop::Poison));
}

/// Only a truthy audit is written; one that is not an object has no members.
#[test]
fn a_label_writes_only_a_truthy_audit() {
    for audit in [json!(null), json!(false), json!(0), json!("")] {
        let written = planned(LABEL_ATTACHED, json!({ "addressOverrideAudit": audit }));
        assert_eq!(written.len(), 1, "{audit}");
    }
    assert_eq!(planned(LABEL_ATTACHED, json!({})).len(), 1);
    for audit in [json!({}), json!([]), json!(true), json!("x")] {
        let written = planned(
            LABEL_ATTACHED,
            json!({ "shipmentId": "shp_1", "addressOverrideAudit": audit }),
        );
        assert_eq!(written.len(), 2, "{audit}");
        assert_eq!(written[1].sql, ADDRESS_OVERRIDE_SQL);
        assert_eq!(written[1].values[0], s("shp_1"));
        assert_eq!(written[1].values[1..], vec![None; 8]);
    }
    // A JSON null stays one; an absent snapshot binds NULL.
    let written = planned(
        LABEL_ATTACHED,
        json!({ "addressOverrideAudit": { "originalSenderSnapshot": null } }),
    );
    assert_eq!(written[1].values[5..7], [s("null"), None]);
}

/// `deriveDisplayReferenceOrRaw` at eight characters: only a two-part typed
/// ULID with a display prefix derives; anything else keeps the id.
#[test]
fn display_references_match_the_incumbent() {
    let lower = ULID.to_lowercase();
    for (id, expected) in [
        (format!("shp_{ULID}"), "SHP-MNPQRSTV".to_owned()),
        (format!("shp_{lower}"), "SHP-MNPQRSTV".to_owned()),
        (format!("ord_{ULID}"), "ORD-MNPQRSTV".to_owned()),
        // `toUpperCase` maps the long s to S, so the incumbent derives too.
        (
            format!("shp_{}\u{17f}", &ULID[..25]),
            "SHP-MNPQRSTS".to_owned(),
        ),
        (
            "shp_seed_demo_charizard".to_owned(),
            "shp_seed_demo_charizard".to_owned(),
        ),
        (format!("shp_{ULID}_x"), format!("shp_{ULID}_x")),
        (format!("xyz_{ULID}"), format!("xyz_{ULID}")),
        (format!("SHP_{ULID}"), format!("SHP_{ULID}")),
        (
            format!("shp_{}", &ULID[..25]),
            format!("shp_{}", &ULID[..25]),
        ),
        (
            format!("shp_{}I", &ULID[..25]),
            format!("shp_{}I", &ULID[..25]),
        ),
        (String::new(), String::new()),
    ] {
        assert_eq!(display_reference(&id), expected, "{id}");
    }
    // An id that is not a string is its own reference.
    let number = planned(CREATED, json!({ "shipmentId": 7, "lines": [] }));
    assert_eq!(
        (&number[0].values[0], &number[0].values[9]),
        (&s("7"), &s("7"))
    );
    let absent = planned(CREATED, json!({ "lines": [] }));
    assert_eq!(absent[0].values[9], None);
}

#[test]
fn numbers_and_booleans_bind_through_string() {
    let values = &planned(
        PACKAGE_PREPARED,
        json!({ "shipmentId": true, "packageCount": 1e21, "preparedAt": 0.5 }),
    )[0]
    .values;
    assert_eq!(values, &["true", "1e+21", "0.5"].map(s));
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        for statement in planned(kind, named()) {
            let highest = (1..=99)
                .rev()
                .find(|n| statement.sql.contains(&format!("${n}")))
                .unwrap();
            assert_eq!(statement.values.len(), highest, "{kind}");
        }
    }
}

/// The tenant is read only for the kind whose incumbent handler takes it.
#[test]
fn only_a_creation_reads_the_tenant() {
    for kind in EVENT_TYPES {
        let bound = planned(kind, named())
            .iter()
            .any(|statement| statement.values.contains(&s("tnt_1")));
        assert_eq!(reads_tenant(kind), bound, "{kind}");
    }
    assert_eq!(incumbent().matches("event.tenantId").count(), 2);
}

#[test]
fn other_types_are_passed_over() {
    for kind in [
        "fulfillment.shipment.admission-recorded",
        "fulfillment.unhandled",
    ] {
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
    for (kind, member) in [
        (CANCELLATION_CONFLICT, "reason"),
        (CANCELLED, "cancelledAt"),
        (CREATED, "shippingOption"),
        (DELIVERED, "deliveredAt"),
        (DISPATCHED, "dispatchedAt"),
        (EXCEPTION_RAISED, "notes"),
        (LABEL_ATTACHED, "postageAmountCents"),
        (LABEL_PURCHASE_FAILED, "errorCode"),
        (LABEL_REFUND_STATUS, "postageProviderLabelId"),
        (LABEL_VOIDED, "refundStatus"),
        (PACKAGE_PREPARED, "packageCount"),
        (PACKING_LINE_CONFIRMED, "lineId"),
        (PACKING_LINE_QUANTITY_SET, "setAt"),
        (PACKING_LINE_UNCONFIRMED, "unconfirmedAt"),
        (PACKING_STARTED, "startedAt"),
        (RETURNED, "returnedAt"),
    ] {
        for value in [json!([]), json!({ "a": 1 })] {
            let mut payload = named();
            payload[member] = value;
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Coercion(member)));
        }
    }
    for member in ["lineId", "quantity", "packingConfirmedQuantity"] {
        let mut payload = named();
        payload["lines"][0][member] = json!([1]);
        assert_eq!(plan(&fact(CREATED, payload)), Err(Stop::Coercion(member)));
    }
    let mut payload = named();
    payload["addressOverrideAudit"]["actor"] = json!({ "id": 1 });
    assert_eq!(
        plan(&fact(LABEL_ATTACHED, payload)),
        Err(Stop::Coercion("actor"))
    );
}

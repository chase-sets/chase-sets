use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.channel-package-1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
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
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    projector: createProjectionHandlerSet({
      projectionName: "fulfillment-channel-record-projection",
      handlers: {
        ...buildChannelRecordProjectionHandlers(pool),
        ...buildChannelPackageProjectionHandlers(pool),
      },
    }),"#
    ));
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_package_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../package-projection.ts");
    let pinned = [
        (
            PACKED_SQL,
            r#"        [
          data.packageId,
          data.batchId,
          data.purchaseRecordId,
          tenantId,
          data.sellerAccountId,
          data.packageVersion,
          data.mode === "all" ? "packed" : "packing",
          JSON.stringify(members),
          data.occurredAt,
        ],"#,
        ),
        (
            DISPATCHED_SQL,
            r#"        [
          data.packageId,
          data.packageVersion,
          data.labelReference,
          data.occurredAt,
          data.trackingIdentifier,
          data.publicTrackingUrl ?? null,
          JSON.stringify(data.members),
          data.occurredAt,
        ],"#,
        ),
        (
            RETRIED_SQL,
            r#"        [
          data.packageId,
          data.packageVersion,
          data.occurredAt,
          data.recordId,
          data.kind,
          data.labelReference,
          data.attemptKey,
          data.occurredAt,
        ],"#,
        ),
        (
            RECORDED_SQL,
            r#"        [
          data.packageId,
          data.packageVersion,
          data.occurredAt,
          data.recordId,
          data.attemptKey,
          data.state,
          data.occurredAt,
          data.reason ?? null,
          data.operationId ?? null,
        ],"#,
        ),
    ];
    let mut from = 0;
    for (sql, binds) in pinned {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = incumbent[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    // The fifth query is the pick queue's read of the same table.
    assert_eq!(incumbent.matches("db.query").count(), 5);
    assert_eq!(incumbent.matches("db.query(").count(), 4);
    assert!(incumbent.contains(
        r#"      const members = data.members.map((member) => ({
        recordId: member.recordId,
        externalOrderReference: member.externalOrderReference,
        packedQuantityByLine: Object.fromEntries(member.lines.map((line) => [line.lineId, line.packedQuantity])),
        writeBacks: [],
      }));
      await db.query("#
    ));
}

/// The record handlers call shared builders, so their templates are filled as
/// the incumbent fills them and compared with this crate's text.
#[test]
fn the_record_statements_are_the_incumbent_text() {
    let handlers = include_str!("../../projection.ts");
    assert!(handlers.contains(
        r#"    "fulfillment.channel-fulfillment-record.created": async ({ data, tenantId }) => {
      await upsertPostageSubjectAuthority(db, {
        subjectKind: "channel-fulfillment-record",
        subjectId: data.channelFulfillmentRecordId,
        tenantId,
        sellerAccountId: data.sellerAccountId,
        resolvedAt: data.createdAt,
      });
      await db.query(projectPickSummary("created"), [data.channelFulfillmentRecordId]);
    },"#
    ));
    assert!(handlers.contains(&format!(
        "`{QUARANTINED_SQL}`,\n        [data.channelFulfillmentRecordId, data.quarantinedAt],"
    )));
    assert_eq!(handlers.matches("db.query(").count(), 2);

    let table = OWNED_TABLES[0];
    let same = "${authority.tableName}.tenant_id = EXCLUDED.tenant_id
                AND ${authority.tableName}.seller_account_id = EXCLUDED.seller_account_id";
    let resolved = "${authority.tableName}.status = 'resolved'\n                AND ";
    let authority = include_str!("../../../../../support/runtime-support/postage-authority.ts");
    assert!(authority.contains(&format!("const identityMatches = `{same}`;")));
    assert!(authority.contains(&format!(
        "const remainsAuthoritative = `{resolved}${{identityMatches}}`;"
    )));
    assert!(authority.contains(&format!(
        r#"      : {{
          tableName: "{table}",
          idColumn: "channel_fulfillment_record_id",
        }};"#
    )));
    let filled = authority
        .replace("${remainsAuthoritative}", &format!("{resolved}{same}"))
        .replace("${authority.tableName}", table)
        .replace("${authority.idColumn}", "channel_fulfillment_record_id");
    assert!(filled.contains(&format!(
        "`{AUTHORITY_SQL}`,\n    [input.subjectId, input.tenantId, input.sellerAccountId, input.resolvedAt],"
    )));

    let summary = include_str!("../../pick-projection.ts");
    let writable = "(authority.pick_summary IS NULL OR authority.pick_summary ? 'repairFailedAt')";
    let predicate = "AND authority.channel_fulfillment_record_id=$1";
    assert!(summary.contains(&format!(
        "      : mode === \"created\"\n        ? \"{writable}\""
    )));
    assert!(summary.contains(&format!(
        "    mode === \"created\"\n      ? \"{predicate}\""
    )));
    let filled = summary
        .replace("${writable}", writable)
        .replace("${predicate}", predicate);
    assert!(filled.contains(&format!("  return `{PICK_SUMMARY_SQL}`;\n}}")));
}

#[test]
fn a_created_record_binds_its_authority_then_its_pick_summary() {
    let payload = json!({
        "channelFulfillmentRecordId": "cfr_1",
        "sellerAccountId": "acc_1",
        "createdAt": AT,
        "lines": [{ "quantity": 1 }],
    });
    assert_eq!(
        planned(CREATED, payload),
        vec![
            Statement {
                sql: AUTHORITY_SQL,
                values: vec![s("cfr_1"), s("tnt_1"), s("acc_1"), s(AT)],
            },
            Statement {
                sql: PICK_SUMMARY_SQL,
                values: vec![s("cfr_1")],
            },
        ]
    );
}

#[test]
fn a_quarantined_record_binds_its_id_and_time() {
    let payload = json!({ "channelFulfillmentRecordId": "cfr_1", "quarantinedAt": AT });
    assert_eq!(
        planned(QUARANTINED, payload),
        vec![Statement {
            sql: QUARANTINED_SQL,
            values: vec![s("cfr_1"), s(AT)],
        }]
    );
}
fn packed() -> Value {
    json!({
        "packageId": "pkg_1",
        "batchId": "bat_1",
        "purchaseRecordId": "pur_1",
        "sellerAccountId": "acc_1",
        "packageVersion": 1,
        "mode": "all",
        "occurredAt": AT,
        "members": [{
            "recordId": "cfr_1",
            "externalOrderReference": "ord-1",
            "lines": [
                { "lineId": "line_1", "quantity": 2, "packedQuantity": 2 },
                { "lineId": "line_2", "quantity": 1, "packedQuantity": 0.5 },
            ],
        }],
    })
}

/// The JSON a packed fact binds for its members.
fn members(value: Value) -> Result<Value, Stop> {
    let mut payload = packed();
    payload["members"] = value;
    let planned = plan(&fact(PACKED, payload))?.unwrap();
    Ok(serde_json::from_str(planned[0].values[7].as_deref().unwrap()).unwrap())
}

#[test]
fn a_packed_package_binds_its_page_and_members() {
    let planned = planned(PACKED, packed());
    assert_eq!(planned.len(), 1);
    assert_eq!(planned[0].sql, PACKED_SQL);
    let mut values = planned[0].values.clone();
    let page: Value = serde_json::from_str(values.remove(7).as_deref().unwrap()).unwrap();
    assert_eq!(
        page,
        json!([{
            "recordId": "cfr_1",
            "externalOrderReference": "ord-1",
            "packedQuantityByLine": { "line_1": 2, "line_2": 0.5 },
            "writeBacks": [],
        }])
    );
    assert_eq!(
        values,
        [
            "pkg_1", "bat_1", "pur_1", "tnt_1", "acc_1", "1", "packed", AT
        ]
        .map(s)
    );
}

/// Only `mode === "all"` packs the package, whatever the lines hold.
#[test]
fn any_other_mode_is_still_packing() {
    for mode in [None, Some(json!("lines")), Some(json!(["all"]))] {
        let mut payload = packed();
        payload.as_object_mut().unwrap().remove("mode");
        if let Some(mode) = mode {
            payload["mode"] = mode;
        }
        assert_eq!(planned(PACKED, payload)[0].values[6], s("packing"));
    }
}

/// A line id becomes a property key, the last of a repeated key wins, and
/// `JSON.stringify` drops undefined members.
#[test]
fn packed_lines_become_properties() {
    let mapped = members(json!([
        { "lines": [
            { "lineId": "a", "packedQuantity": 1 },
            { "lineId": "a", "packedQuantity": 3 },
            { "lineId": 7, "packedQuantity": null },
            { "lineId": null, "packedQuantity": "two" },
            { "packedQuantity": { "n": 1 } },
            { "lineId": "gone", "packedQuantity": 1 },
            { "lineId": "gone" },
        ] },
        { "recordId": null, "externalOrderReference": [1], "lines": [], "other": 1 },
    ]))
    .unwrap();
    assert_eq!(
        mapped,
        json!([
            {
                "packedQuantityByLine": { "a": 3, "7": null, "null": "two", "undefined": { "n": 1 } },
                "writeBacks": [],
            },
            {
                "recordId": null,
                "externalOrderReference": [1],
                "packedQuantityByLine": {},
                "writeBacks": [],
            },
        ])
    );
    // A primitive line has no members, so its key is "undefined".
    assert_eq!(
        members(json!([{ "lines": [5] }])).unwrap()[0]["packedQuantityByLine"],
        json!({})
    );
}

/// The incumbent throws where there is nothing to map, which quarantines.
#[test]
fn unmappable_members_poison() {
    for value in [
        json!(null),
        json!("cfr_1"),
        json!({ "lines": [] }),
        json!([null]),
        json!([5]),
        json!([[]]),
        json!([{ "recordId": "cfr_1" }]),
        json!([{ "lines": "line_1" }]),
        json!([{ "lines": [null] }]),
    ] {
        assert_eq!(members(value.clone()), Err(Stop::Poison), "{value}");
    }
    let mut payload = packed();
    payload.as_object_mut().unwrap().remove("members");
    assert_eq!(plan(&fact(PACKED, payload)), Err(Stop::Poison));
    for id in [json!([]), json!({ "a": 1 })] {
        assert_eq!(
            members(json!([{ "lines": [{ "lineId": id }] }])),
            Err(Stop::Coercion("lineId"))
        );
    }
}

#[test]
fn a_dispatch_binds_its_label_and_members() {
    let mut payload = json!({
        "packageId": "pkg_1",
        "packageVersion": 2,
        "labelReference": "lbl_1",
        "trackingIdentifier": "trk_1",
        "members": [{ "recordId": "cfr_1", "kind": "tracking", "attemptKey": "a1" }],
        "occurredAt": AT,
    });
    let expected = |url: Option<String>, members: Option<String>| {
        vec![Statement {
            sql: DISPATCHED_SQL,
            values: vec![
                s("pkg_1"),
                s("2"),
                s("lbl_1"),
                s(AT),
                s("trk_1"),
                url,
                members,
                s(AT),
            ],
        }]
    };
    let text = js::stringify(&payload["members"]);
    assert_eq!(
        planned(DISPATCHED, payload.clone()),
        expected(None, Some(text.clone()))
    );
    payload["publicTrackingUrl"] = json!("https://track.example/1");
    assert_eq!(
        planned(DISPATCHED, payload.clone()),
        expected(s("https://track.example/1"), Some(text))
    );
    // A JSON null stays one; only missing members bind NULL.
    payload["publicTrackingUrl"] = Value::Null;
    payload["members"] = Value::Null;
    assert_eq!(
        planned(DISPATCHED, payload.clone()),
        expected(None, s("null"))
    );
    payload.as_object_mut().unwrap().remove("members");
    assert_eq!(planned(DISPATCHED, payload), expected(None, None));
}

#[test]
fn write_backs_bind_their_attempt() {
    let payload = json!({
        "packageId": "pkg_1",
        "packageVersion": 3,
        "recordId": "cfr_1",
        "kind": "tracking",
        "labelReference": "lbl_1",
        "attemptKey": "a2",
        "state": "rejected",
        "reason": "refused",
        "occurredAt": AT,
    });
    assert_eq!(
        planned(RETRIED, payload.clone()),
        vec![Statement {
            sql: RETRIED_SQL,
            values: ["pkg_1", "3", AT, "cfr_1", "tracking", "lbl_1", "a2", AT]
                .map(s)
                .to_vec(),
        }]
    );
    let recorded = |operation: Option<String>| {
        let mut values = ["pkg_1", "3", AT, "cfr_1", "a2", "rejected", AT, "refused"]
            .map(s)
            .to_vec();
        values.push(operation);
        vec![Statement {
            sql: RECORDED_SQL,
            values,
        }]
    };
    assert_eq!(planned(RECORDED, payload.clone()), recorded(None));
    let mut operated = payload;
    operated["operationId"] = json!("op_1");
    assert_eq!(planned(RECORDED, operated), recorded(s("op_1")));
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        for statement in planned(kind, json!({ "members": [] })) {
            let highest = (1..=99)
                .rev()
                .find(|n| statement.sql.contains(&format!("${n}")))
                .unwrap();
            assert_eq!(statement.values.len(), highest, "{kind}");
        }
    }
}

/// The tenant is read only for the kinds whose incumbent handler takes it.
#[test]
fn only_created_and_packed_facts_read_the_tenant() {
    for kind in EVENT_TYPES {
        let bound = planned(kind, json!({ "members": [] }))
            .iter()
            .any(|statement| statement.values.contains(&s("tnt_1")));
        assert_eq!(reads_tenant(kind), bound, "{kind}");
    }
    let records = include_str!("../../projection.ts");
    let packages = include_str!("../../package-projection.ts");
    assert_eq!(records.matches("async ({ data, tenantId })").count(), 1);
    assert_eq!(records.matches("async (").count(), 2);
    assert_eq!(packages.matches("      tenantId,\n    }: {").count(), 1);
    assert_eq!(packages.matches("async ({").count(), 4);
}

#[test]
fn other_types_are_passed_over() {
    for kind in [
        "fulfillment.channel-fulfillment-record.snapshot-part",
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
        (CREATED, "sellerAccountId"),
        (QUARANTINED, "quarantinedAt"),
        (PACKED, "batchId"),
        (DISPATCHED, "labelReference"),
        (RETRIED, "kind"),
        (RECORDED, "reason"),
    ] {
        for value in [json!([]), json!({ "a": 1 })] {
            let mut payload = json!({ "members": [] });
            payload[member] = value;
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Coercion(member)));
        }
    }
}

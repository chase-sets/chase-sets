use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.shipping-address-book-acc_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Vec<Statement> {
    match plan(&fact(kind, payload)) {
        Ok(Some(writes)) => writes,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:identity.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Identity's worker graph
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

/// Identity declares a truncating group over its one table, with no
/// revision of its own; its handler set is the shipping address module's own.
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
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "identity-shipping-address-projection",
        handlers: buildShippingAddressProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement is the incumbent's text, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        CLEAR_DEFAULT_SQL,
        ADDED_SQL,
        UPDATED_SQL,
        DEFAULT_SET_SQL,
        ARCHIVED_SQL,
        PROMOTED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query").count(), 6);
    assert_eq!(incumbent.matches("await clearDefault(db, ").count(), 4);
    for (call, count) in [
        (
            "if (data.isDefault) {\n        await clearDefault(db, data.accountId, data.shippingAddressId);\n      }",
            2,
        ),
        (
            "await clearDefault(db, data.accountId, data.shippingAddressId);\n      await db.query(",
            1,
        ),
        (
            "if (data.promotedDefaultShippingAddressId) {\n        await clearDefault(db, data.accountId, data.promotedDefaultShippingAddressId);",
            1,
        ),
        ("[accountId, exceptShippingAddressId],", 1),
        ("JSON.stringify(data.address.verification ?? null),", 2),
        (
            "          data.isDefault,\n          data.addedAt,\n          data.addedAt,\n",
            1,
        ),
        (
            "          data.isDefault,\n          data.updatedAt,\n          data.accountId,\n",
            1,
        ),
        ("[data.accountId, data.shippingAddressId, data.setAt],", 1),
        (
            "[data.shippingAddressId, data.archivedAt, data.accountId],",
            1,
        ),
        (
            "[data.accountId, data.promotedDefaultShippingAddressId, data.archivedAt],",
            1,
        ),
    ] {
        assert_eq!(incumbent.matches(call).count(), count, "{call}");
    }
    // Each address field is bound in the same order by added and updated.
    let fields = "          data.address.name,\n          data.address.company,\n          data.address.line1,\n          data.address.line2,\n          data.address.city,\n          data.address.state,\n          data.address.postalCode,\n          data.address.country,\n          data.address.phone,\n          data.address.email,\n";
    assert_eq!(incumbent.matches(fields).count(), 2);
    assert!(incumbent.contains(
        "          data.shippingAddressId,\n          data.accountId,\n          data.label,\n          data.address.name,"
    ));
    assert!(incumbent.contains(
        "          data.shippingAddressId,\n          data.label,\n          data.address.name,"
    ));
}

fn address() -> Value {
    json!({
        "name": "Ada",
        "company": null,
        "line1": "1 Main St",
        "city": "Austin",
        "state": "TX",
        "postalCode": "78701",
        "country": "US",
        "phone": "5125550100",
        "email": "a@example.test",
        "verification": {"score": 1e21}
    })
}

fn address_values() -> Vec<Option<String>> {
    vec![
        s("Ada"),
        None,
        s("1 Main St"),
        None,
        s("Austin"),
        s("TX"),
        s("78701"),
        s("US"),
        s("5125550100"),
        s("a@example.test"),
        s(r#"{"score":1e+21}"#),
    ]
}

#[test]
fn an_added_default_address_clears_the_others_then_upserts() {
    let mut values = vec![s("addr_1"), s("acc_1"), s("Home")];
    values.extend(address_values());
    values.extend([s("true"), s(AT), s(AT)]);
    assert_eq!(
        planned(
            ADDED,
            json!({
                "accountId": "acc_1",
                "shippingAddressId": "addr_1",
                "label": "Home",
                "address": address(),
                "isDefault": true,
                "addedAt": AT
            })
        ),
        vec![
            Statement {
                sql: CLEAR_DEFAULT_SQL,
                values: vec![s("acc_1"), s("addr_1")],
            },
            Statement {
                sql: ADDED_SQL,
                values,
            },
        ]
    );
}

#[test]
fn an_update_binds_its_account_last_and_a_missing_verification_as_json_null() {
    let writes = planned(
        UPDATED,
        json!({
            "accountId": "acc_1",
            "shippingAddressId": "addr_1",
            "label": "Work",
            "address": {"name": "Ada"},
            "isDefault": false,
            "updatedAt": AT
        }),
    );
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].sql, UPDATED_SQL);
    let mut values = vec![s("addr_1"), s("Work"), s("Ada")];
    values.extend(std::iter::repeat_n(None, 9));
    values.extend([s("null"), s("false"), s(AT), s("acc_1")]);
    assert_eq!(writes[0].values, values);
}

/// `if (data.isDefault)` is JavaScript truthiness; the bind is the value.
#[test]
fn the_default_test_is_javascript_truthiness() {
    for (value, clears) in [
        (json!(true), true),
        (json!(1), true),
        (json!("no"), true),
        (json!(false), false),
        (json!(0), false),
        (json!(-0.0), false),
        (json!(""), false),
        (Value::Null, false),
    ] {
        let writes = planned(
            UPDATED,
            json!({"shippingAddressId": "addr_1", "address": {}, "isDefault": value}),
        );
        assert_eq!(writes[0].sql == CLEAR_DEFAULT_SQL, clears, "{value}");
    }
    // An array or object is truthy, but its bind stalls the fact first.
    assert!(truthy(Some(&json!({}))) && truthy(Some(&json!([]))));
    assert_eq!(
        planned(UPDATED, json!({"address": {}, "isDefault": 1}))[1].values[13],
        s("1")
    );
}

#[test]
fn setting_the_default_clears_the_others_first() {
    assert_eq!(
        planned(
            DEFAULT_SET,
            json!({"accountId": "acc_1", "shippingAddressId": "addr_2", "setAt": AT})
        ),
        vec![
            Statement {
                sql: CLEAR_DEFAULT_SQL,
                values: vec![s("acc_1"), s("addr_2")],
            },
            Statement {
                sql: DEFAULT_SET_SQL,
                values: vec![s("acc_1"), s("addr_2"), s(AT)],
            },
        ]
    );
}

#[test]
fn archiving_promotes_a_named_replacement_only() {
    let archive = Statement {
        sql: ARCHIVED_SQL,
        values: vec![s("addr_1"), s(AT), s("acc_1")],
    };
    let base = json!({"accountId": "acc_1", "shippingAddressId": "addr_1", "archivedAt": AT});
    for absent in [Value::Null, json!(""), json!(0)] {
        let mut data = base.clone();
        data["promotedDefaultShippingAddressId"] = absent;
        assert_eq!(planned(ARCHIVED, data), vec![archive.clone()]);
    }
    let mut data = base;
    data["promotedDefaultShippingAddressId"] = json!("addr_2");
    assert_eq!(
        planned(ARCHIVED, data),
        vec![
            archive,
            Statement {
                sql: CLEAR_DEFAULT_SQL,
                values: vec![s("acc_1"), s("addr_2")],
            },
            Statement {
                sql: PROMOTED_SQL,
                values: vec![s("acc_1"), s("addr_2"), s(AT)],
            },
        ]
    );
}

/// `data.address.name` throws on a missing or null address, even after a
/// default was cleared and before any stall; another non-object address
/// reads as undefined members.
#[test]
fn a_missing_address_poisons_added_and_updated() {
    for kind in [ADDED, UPDATED] {
        for data in [
            json!({"isDefault": true, "accountId": ["a"]}),
            json!({"address": null, "label": {"a": 1}}),
        ] {
            assert_eq!(
                plan(&fact(kind, data)),
                Err(Stop::Poison("address")),
                "{kind}"
            );
        }
        let writes = planned(kind, json!({"address": "x"}));
        let values = &writes[0].values;
        let at = if kind == ADDED { 3 } else { 2 };
        assert_eq!(values[at..at + 10].to_vec(), vec![None; 10]);
        assert_eq!(values[at + 10], s("null"));
    }
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(ADDED, json!({"address": {"line1": ["a"]}}))),
        Err(Stop::ArrayBind("line1"))
    );
    assert_eq!(
        plan(&fact(UPDATED, json!({"address": {}, "label": {"k": 1}}))),
        Err(Stop::ObjectBind("label"))
    );
    assert_eq!(
        plan(&fact(DEFAULT_SET, json!({"accountId": [1]}))),
        Err(Stop::ArrayBind("accountId"))
    );
    assert_eq!(
        plan(&fact(
            ARCHIVED,
            json!({"promotedDefaultShippingAddressId": {"k": 1}})
        )),
        Err(Stop::ObjectBind("promotedDefaultShippingAddressId"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("identity.shipping-address.viewed", json!("text"))),
        Ok(None)
    );
}

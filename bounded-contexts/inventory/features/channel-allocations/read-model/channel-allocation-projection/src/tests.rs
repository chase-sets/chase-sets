use super::*;
use serde_json::json;

fn set(data: Value) -> Event {
    Event {
        event_type: EVENT_TYPE.into(),
        stream_version: 4.0,
        data,
    }
}

#[test]
fn another_fact_type_writes_nothing() {
    let other = Event {
        event_type: "inventory.item.created".into(),
        stream_version: 1.0,
        data: json!(null),
    };
    assert_eq!(plan(&other), Ok(None));
}

#[test]
fn a_set_fact_binds_the_incumbents_values() {
    let planned = plan(&set(json!({
        "accountId": "acc_1",
        "inventoryItemId": "inv_1",
        "mode": "partitioned",
        "partitions": [{"channel": "ebay", "quantity": 2.0}, {"channel": "tcgplayer", "quantity": 1e21}],
        "setAt": "2026-12-01T00:00:00.000Z"
    })))
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, UPSERT);
    assert_eq!(
        planned.values,
        vec![
            Some("acc_1".into()),
            Some("inv_1".into()),
            Some("partitioned".into()),
            Some(
                r#"[{"channel":"ebay","quantity":2},{"channel":"tcgplayer","quantity":1e+21}]"#
                    .into()
            ),
            Some("2026-12-01T00:00:00.000Z".into()),
            Some("4".into()),
        ]
    );
}

#[test]
fn missing_null_and_non_string_members_bind_as_node_postgres_sends_them() {
    let planned = plan(&set(json!({
        "accountId": null,
        "mode": 7,
        "partitions": null,
        "setAt": {"at": true}
    })))
    .unwrap()
    .unwrap();
    assert_eq!(
        planned.values,
        vec![
            None,
            None,
            Some("7".into()),
            Some("null".into()),
            Some(r#"{"at":true}"#.into()),
            Some("4".into()),
        ]
    );
    let without = plan(&set(json!({}))).unwrap().unwrap();
    assert_eq!(
        without.values[3], None,
        "JSON.stringify(undefined) binds NULL"
    );
}

#[test]
fn non_object_data_and_array_binds_are_refused() {
    for data in [json!(null), json!([]), json!("set"), json!(4)] {
        assert_eq!(plan(&set(data)), Err(Refusal::Data));
    }
    assert_eq!(
        plan(&set(json!({"mode": ["shared-pool"]}))),
        Err(Refusal::ArrayBind("mode"))
    );
    // An object whose text depends on member order stalls; one whose text
    // does not binds its JSON text, and partitions bind to jsonb, which keeps
    // no order.
    for id in [
        json!({"a": 1, "b": 2}),
        json!({"a": {"b": 1, "c": 2}}),
        json!({"a": [{"b": 1, "c": 2}]}),
    ] {
        assert_eq!(
            plan(&set(json!({"inventoryItemId": id}))),
            Err(Refusal::ObjectBind("inventoryItemId"))
        );
    }
    let single = plan(&set(json!({"inventoryItemId": {"id": [1.0, {"n": "x"}]}})))
        .unwrap()
        .unwrap();
    assert_eq!(single.values[1].as_deref(), Some(r#"{"id":[1,{"n":"x"}]}"#));
    let partitions = plan(&set(json!({"partitions": {"a": 1, "b": 2}})))
        .unwrap()
        .unwrap();
    assert_eq!(partitions.values[3].as_deref(), Some(r#"{"a":1,"b":2}"#));
}

#[test]
fn stringify_escapes_strings_like_json_stringify() {
    assert_eq!(
        stringify(&json!({"a\"b": "line\nbreak\u{1}", "big": 9007199254740993u64, "n": -0.0})),
        r#"{"a\"b":"line\nbreak\u0001","big":9007199254740992,"n":0}"#
    );
}

#[test]
fn stored_numbers_stringify_as_json_parse_then_json_stringify_do() {
    // Parsed from text, as the reader receives them, so the nearest double is
    // what JSON.parse reads.
    let stored: Value = serde_json::from_str(
        r#"[0.9259338926496359,0.30000000000000004,5e-324,9007199254740993,18446744073709551617,1.5e300,-0]"#,
    )
    .unwrap();
    assert_eq!(
        stringify(&stored),
        "[0.9259338926496359,0.30000000000000004,5e-324,9007199254740992,18446744073709552000,1.5e+300,0]"
    );
}

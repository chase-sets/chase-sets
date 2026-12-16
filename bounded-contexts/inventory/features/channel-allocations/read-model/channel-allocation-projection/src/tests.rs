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
fn null_data_and_array_binds_are_refused() {
    assert_eq!(plan(&set(json!(null))), Err(Refusal::Data));
    assert_eq!(
        plan(&set(json!({"mode": ["shared-pool"]}))),
        Err(Refusal::ArrayBind("mode"))
    );
}

#[test]
fn stringify_escapes_strings_like_json_stringify() {
    assert_eq!(
        stringify(&json!({"a\"b": "line\nbreak\u{1}", "n": -0.0, "big": 9007199254740993u64})),
        r#"{"a\"b":"line\nbreak\u0001","big":9007199254740992,"n":0}"#
    );
}

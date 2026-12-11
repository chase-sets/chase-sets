use catalog_source_observation_list::{Parameter, detail};
use serde_json::{Value, json};

#[test]
fn binds_the_only_id_without_trimming_or_interpolating_it() {
    let id = "  obs'--/01 ";
    let statement = detail::plan(id);
    assert_eq!(statement.parameters, vec![Parameter::Text(id)]);
    assert!(!statement.sql.contains(id));
    assert!(
        statement
            .sql
            .ends_with("FROM catalog_source_observations WHERE observation_id = $1")
    );
}

#[test]
fn keeps_null_distinct_from_a_missing_payload_or_row() {
    assert_eq!(detail::body(vec![]), Ok(None));
    assert!(detail::body(vec![Value::Null]).is_err());
    assert!(detail::body(vec![json!({"observation_id": "id"})]).is_err());
    let row = json!({"source_payload": null, "normalized": {"price": 1}});
    assert_eq!(
        detail::body(vec![row.clone(), json!({"source_payload": "second"})]),
        Ok(Some(row))
    );
}

#[test]
fn redacts_substrings_in_nested_keys_not_values_and_preserves_punctuation() {
    let rows = vec![json!({
        "source_payload": {
            "result": [
                {"SeLLerID": null, "market.price": [2], "seller-id": 3, "label": "token"},
                {"checksum": true, "auth": {"AUTHORIZATION": "synthetic"}},
                {"İNVENTORY": "not an ASCII occurrence"},
            ],
            "credential": {"refreshToken": { "ignore": "synthetic" }},
        },
        "normalized": {"inventory": true},
    })];
    assert_eq!(
        detail::body(rows),
        Ok(Some(json!({
            "source_payload": {
                "result": [
                    {"SeLLerID": "<redacted>", "market.price": "<redacted>", "seller-id": 3, "label": "token"},
                    {"checksum": true, "auth": {"AUTHORIZATION": "<redacted>"}},
                    {"İNVENTORY": "not an ASCII occurrence"},
                ],
                "credential": {"refreshToken": "<redacted>"},
            },
            "normalized": {"inventory": true},
        })))
    );
}

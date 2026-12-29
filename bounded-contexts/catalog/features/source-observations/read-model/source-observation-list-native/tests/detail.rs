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
    let expected = json!({"source_payload": null, "normalized": {"price": 1}, "picture_url": null});
    assert_eq!(
        detail::body(vec![row.clone(), json!({"source_payload": "second"})]),
        Ok(Some(expected))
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
            "picture_url": null,
        })))
    );
}

#[test]
fn chooses_the_first_picture_on_a_known_host_only() {
    let row = json!({
        "provider_key": "scrydex",
        "normalized": {"imageUrls": [
            "https://images.example/nope.png",
            "https://cdn.scrydex.com/card.png",
            "https://images.scrydex.com/later.png"
        ]},
        "source_payload": null,
    });
    assert_eq!(
        detail::body(vec![row]),
        Ok(Some(json!({
            "provider_key": "scrydex",
            "normalized": {"imageUrls": [
                "https://images.example/nope.png",
                "https://cdn.scrydex.com/card.png",
                "https://images.scrydex.com/later.png"
            ]},
            "source_payload": null,
            "picture_url": "https://cdn.scrydex.com/card.png",
        })))
    );
}

#[test]
fn refuses_unknown_hosts_credentials_ports_queries_and_fragments() {
    for (provider, url) in [
        ("scrydex", "https://images.example/card.png"),
        ("scrydex", "https://user@images.scrydex.com/card.png"),
        ("scrydex", "https://images.scrydex.com:443/card.png"),
        ("scrydex", "https://images.scrydex.com:444/card.png"),
        ("scrydex", "https://:@images.scrydex.com/card.png"),
        ("scrydex", "https://images.scrydex.com/card.png?x=1"),
        ("scrydex", "https://images.scrydex.com/card.png#x"),
        ("lorcast", "https://cards.lorcast.io/card.png?abc"),
        ("lorcast", "https://cards.lorcast.io/card.png?123"),
    ] {
        let row = json!({
            "provider_key": provider,
            "normalized": {"imageUrls": [url]},
            "source_payload": null,
        });
        let expected =
            if url.ends_with("?123") || url.contains(":443/") || url.contains("https://:@") {
                Value::String(url.into())
            } else {
                Value::Null
            };
        let mut expected_row = row;
        expected_row["picture_url"] = expected;
        assert_eq!(
            detail::body(vec![expected_row.clone()]),
            Ok(Some(expected_row))
        );
    }
}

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
    let of = |provider: &str, first: &str, later: &str| {
        let urls = json!(["https://images.example/nope.png", first, later]);
        let row = json!({
            "provider_key": provider,
            "normalized": {"imageUrls": urls},
            "source_payload": null,
        });
        let body = detail::body(vec![row]).unwrap().unwrap();
        body["picture_url"].clone()
    };
    let own = "https://assets.tcgdex.net/en/base/base1/4/high.webp";
    let other = "https://images.pokemontcg.io/base1/4_hires.png";
    assert_eq!(of("tcgdex", own, other), own);
    assert_eq!(of("tcgdex", other, own), other);
}

#[test]
fn gives_no_page_an_address_at_scrydex() {
    for (provider, url) in [
        ("scrydex", "https://cdn.scrydex.com/card.png"),
        ("scrydex", "https://images.scrydex.com/card.png"),
        (
            "tcgdex",
            "https://images.scrydex.com/pokemon/base1-4u/large",
        ),
    ] {
        let row = json!({
            "provider_key": provider,
            "normalized": {"imageUrls": [url]},
            "source_payload": null,
        });
        let body = detail::body(vec![row]).unwrap().unwrap();
        assert_eq!(body["picture_url"], Value::Null, "{url}");
    }
}

#[test]
fn refuses_unknown_hosts_credentials_ports_queries_and_fragments() {
    for (provider, url) in [
        ("tcgdex", "https://images.example/card.png"),
        ("tcgdex", "https://user@assets.tcgdex.net/card.png"),
        ("tcgdex", "https://assets.tcgdex.net:443/card.png"),
        ("tcgdex", "https://assets.tcgdex.net:444/card.png"),
        ("tcgdex", "https://:@assets.tcgdex.net/card.png"),
        ("tcgdex", "https://assets.tcgdex.net/card.png?x=1"),
        ("tcgdex", "https://assets.tcgdex.net/card.png#x"),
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

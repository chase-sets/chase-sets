use super::*;
use serde_json::json;

fn told(said: Value) -> Option<Said> {
    facts(said.to_string().as_bytes(), " SV1 ")
}

fn found(code: Option<&str>, released: Option<&str>) -> Option<Said> {
    Some(Said::Facts {
        code: code.map(str::to_owned),
        released: released.map(str::to_owned),
    })
}

#[test]
fn a_set_says_its_code_and_its_day() {
    for (said, facts) in [
        (json!({ "id": "sv1" }), found(None, None)),
        (
            json!({
                "id": "Sv1", "releaseDate": " 2023-03-31 ", "tcgOnline": "SVI",
                "abbreviation": { "official": " SVA " }, "serie": { "id": "sv" },
            }),
            found(Some("SVA"), Some("2023-03-31")),
        ),
        (
            json!({ "id": "sv1", "releaseDate": "2023/03/31", "tcgOnline": "SVI" }),
            found(Some("SVI"), None),
        ),
        (
            json!({ "id": "sv1", "abbreviation": { "official": "" }, "tcgOnline": "SVI" }),
            found(None, None),
        ),
        (
            json!({ "id": "sv1", "serie": { "id": "tcgp" } }),
            Some(Said::NeverPrinted),
        ),
    ] {
        assert_eq!(told(said.clone()), facts, "{said}");
    }
    for other in [
        json!({ "id": "sv2" }),
        json!({ "id": 1 }),
        json!({}),
        json!(null),
        json!([]),
        json!({ "id": "sv1", "releaseDate": 2023 }),
        json!({ "id": "sv1", "tcgOnline": 1 }),
    ] {
        assert_eq!(told(other.clone()), None, "{other}");
    }
    assert_eq!(facts(b"<html>", "sv1"), None);
}

#[test]
fn a_set_is_asked_for_by_its_own_id() {
    let tcgdex = json!({
        "kind": "tcgdex-json", "baseUrl": "https://api.tcgdex.net/v2",
        "endpoints": {
            "seriesList": "/{language}/series", "seriesDetail": "/{language}/series/{seriesId}",
            "expansionList": "/{language}/sets", "expansionDetail": "/{language}/sets/{expansionId}",
        },
    });
    let tcgdex = Tcgdex::deserialize(&tcgdex).unwrap();
    let question = Question {
        proposal: "a".into(),
        language: " JA".into(),
        set: " SV 1a ".into(),
    };
    let url = address(&tcgdex, &question);
    assert_eq!(url, "https://api.tcgdex.net/v2/ja/sets/SV%201a");
    assert!(url.starts_with(HOST));
}

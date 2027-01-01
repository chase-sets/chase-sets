use super::*;
use chase_sets_projection_runner::js;

const ID: &str = "0123abcd-4567-89EF-0123-456789abcdef";

fn plan(unit: &str, values: &[(&'static str, &str)]) -> Result<Plan, String> {
    let values = values.iter().map(|(name, of)| (*name, (*of).to_owned()));
    Plan::read(unit, &values.collect())
}

fn of(unit: &str, values: &[(&'static str, &str)]) -> Result<String, String> {
    plan(unit, values).map(|plan| plan.url().replace(HOST, ""))
}

#[test]
fn a_file_is_asked_for_by_an_id() {
    assert_eq!(
        of(SETS, &[("setId", " abc "), ("setName", "Starter Deck")]),
        Ok("individual/sets/abc.json".into())
    );
    assert_eq!(
        of(SETS, &[("setId", ID), ("setName", ID)]),
        Ok(format!("individual/sets/{ID}.json"))
    );
    assert_eq!(
        of(SEALED, &[("sealedProductId", "box")]),
        Ok("individual/sealedProducts/box.json".into())
    );
    for name in [
        "Starter Deck",
        "0123abcd-4567-89ef-0123-456789abcdeg",
        "0123abcd456789ef0123456789abcdef",
    ] {
        let words = format!(
            "'{name}' is a set name, not a YGOJSON set id. Accept the set that provider discovery found, or enter its id."
        );
        assert_eq!(of(SETS, &[("setId", name), ("setName", name)]), Err(words));
    }
    let words = "YGOJSON set import planning requires setId.";
    assert_eq!(of(SETS, &[("cardId", "1")]), Err(words.into()));
    let words = "YGOJSON sealed-product import planning requires sealedProductId.";
    assert_eq!(of(SEALED, &[("setId", "1")]), Err(words.into()));
    let words = "YGOJSON adapter does not support Catalog integration unit 'a:b:c'.";
    assert_eq!(of("a:b:c", &[]), Err(words.into()));
}

#[test]
fn a_file_is_recorded_as_it_was_sent() {
    let set = plan(SETS, &[("setId", "abc")]).unwrap();
    let url = set.url();
    for sent in [
        r#"{"id":"abc","name":{"en":"A"}}"#,
        r#"{"id":null}"#,
        r#"{"id":5}"#,
        "[1]",
    ] {
        let payload = set.payload(sent).unwrap();
        let wanted = format!(r#"{{"kind":"set-reference","set":{sent},"sourceUrl":"{url}"}}"#);
        assert_eq!(js::stringify(&payload), wanted);
    }
    for sent in [r#"{"id":" "}"#, r#"{"id":{}}"#] {
        let words = "YGOJSON set payload is missing id.";
        assert_eq!(set.payload(sent), Err(words.into()), "{sent}");
    }
    let sealed = plan(SEALED, &[("sealedProductId", "box")]).unwrap();
    let payload = sealed.payload(r#"{"id":"box"}"#).unwrap();
    assert_eq!(payload["kind"], "sealed-product-reference");
    assert_eq!(payload["sealedProduct"]["id"], "box");
    for sent in ["null", "<html>", ""] {
        let words = "YGOJSON sealed-product 'box' cannot be read.";
        assert_eq!(sealed.payload(sent), Err(words.into()), "{sent}");
    }
}

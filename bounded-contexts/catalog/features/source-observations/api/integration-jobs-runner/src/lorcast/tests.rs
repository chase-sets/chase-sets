use super::*;

fn plan(unit: &str, values: &[(&'static str, &str)]) -> Result<Plan, String> {
    let values = values.iter().map(|(name, of)| (*name, (*of).to_owned()));
    Plan::read(unit, &values.collect())
}

fn of(unit: &str, values: &[(&'static str, &str)]) -> Result<String, String> {
    plan(unit, values).map(|plan| plan.url().replace(HOST, ""))
}

#[test]
fn a_set_is_asked_for_by_its_code() {
    assert_eq!(of(SETS, &[("setCode", " p1 ")]), Ok("sets/P1".into()));
    assert_eq!(
        of(CARDS, &[("setCode", "a/b c"), ("setName", "The First")]),
        Ok("sets/A%2FB%20C/cards".into())
    );
    for code in ["1", "123", "D23", "abc100"] {
        let values = [("setCode", code), ("setName", code)];
        assert!(of(CARDS, &values).is_ok(), "{code}");
    }
    for name in ["The First Chapter", "1234", "abcd", "D1234", "1a", "-"] {
        let words = format!(
            "'{name}' is a set name, not a Lorcast set code. Accept the set that provider discovery found, or enter its code."
        );
        let values = [("setCode", name), ("setName", name)];
        assert_eq!(of(SETS, &values), Err(words));
    }
    let words = "Lorcast import planning requires setCode.";
    assert_eq!(of(CARDS, &[("cardId", "1")]), Err(words.into()));
    let words = "Lorcast adapter does not support Catalog integration unit 'a:b:c'.";
    assert_eq!(of("a:b:c", &[]), Err(words.into()));
}

#[test]
fn a_card_goes_by_its_name_and_version() {
    let named = |said: &str, version: Value| name(&json!({ "name": said, "version": version }));
    assert_eq!(
        named(" Elsa ", "Snow Queen".into()),
        Some("Elsa - Snow Queen".into())
    );
    assert_eq!(
        named("Elsa - SNOW queen", "Snow Queen".into()),
        Some("Elsa - SNOW queen".into())
    );
    assert_eq!(named("Elsa", Value::Null), Some("Elsa".into()));
    assert_eq!(named("Elsa", " ".into()), Some("Elsa".into()));
    assert_eq!(named(" ", "Snow Queen".into()), None);
}

#[test]
fn a_card_says_what_it_lacks() {
    let set = plan(CARDS, &[("setCode", "1")]).unwrap();
    let whole = json!({
        "id": "crd_1", "name": "Elsa", "collector_number": 41, "type": ["Character", 5, null],
        "set": { "code": "p1", "name": "Promo" }, "tcgplayer_id": 7, "released_at": "2023-08-18",
        "image_uris": { "digital": { "small": "s", "large": " l " } },
    });
    let card = set.card(&whole, 3).unwrap();
    assert_eq!(card["cardNumber"], "41");
    assert_eq!(card["cardType"], "Character 5 ");
    assert_eq!(card["setId"], "P1");
    assert_eq!(card["imageUrls"], json!(["l", "s"]));
    assert_eq!(card["releaseYear"], "2023");
    assert_eq!(card["sourcePayload"]["set"]["cardCount"], 3);
    let sold = &card["externalCatalogItemReferences"];
    assert_eq!(sold[0]["externalKey"], "product:7");
    for (member, words) in [
        ("id", "Lorcast card payload did not include id."),
        ("name", "Lorcast card payload did not include a name."),
        (
            "collector_number",
            "Lorcast card payload did not include collector_number.",
        ),
        ("set", "Lorcast set payload did not include code."),
    ] {
        let mut card = whole.clone();
        card[member] = Value::Null;
        assert_eq!(set.card(&card, 1), Err(words.into()));
    }
    let words = "Lorcast card payload did not include id.";
    assert_eq!(set.card(&Value::Null, 1), Err(words.into()));
    let words = "Lorcast set payload did not include name.";
    assert_eq!(set.set(r#"{"code":"1"}"#), Err(words.into()));
    for body in ["null", "<html>"] {
        let words = "Lorcast set '1' cannot be read.";
        assert_eq!(set.set(body), Err(words.into()));
        assert_eq!(set.cards(body), Err(words.into()));
    }
}

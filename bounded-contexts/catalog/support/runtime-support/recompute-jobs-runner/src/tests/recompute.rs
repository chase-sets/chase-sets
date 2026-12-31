//! What `catalog.display-identity-recompute` publishes.
use crate::{
    aliases::{self, Alias, Target, resolve},
    identities::{matches, payload},
    language,
};
use chase_sets_catalog_admin_item_runner::{Collation, identity::Identity};
use serde_json::json;

const NOW: &str = "2026-12-01T02:03:04.005Z";

fn collation() -> Collation {
    Collation::new().unwrap()
}

fn identity() -> Identity {
    Identity {
        language: "en".into(),
        title: " Charizard 4 ".into(),
        subtitle: Some(" ".into()),
        template: Some(("card".into(), "global".into(), None)),
        hash: "hash".into(),
        status: "degraded",
        missing: vec!["b".into(), " a".into(), "B".into(), "a".into(), " ".into()],
    }
}

#[test]
fn a_language_is_a_canonical_tag() {
    for (code, to) in [
        ("en", "en"),
        (" zh-hant-TW ", "zh-Hant-TW"),
        ("EN-us", "en-US"),
    ] {
        assert_eq!(language(code).as_deref(), Ok(to));
    }
    assert_eq!(language("\u{a0}"), Err("Locale codes are required."));
    assert_eq!(
        language("JP"),
        Err("Use the BCP 47 language code \"ja\" for Japanese.")
    );
    for code in ["not a language", "e", "\u{e9}n"] {
        let why = "Locale codes must be valid BCP 47 language tags.";
        assert_eq!(language(code), Err(why), "{code}");
    }
}

#[test]
fn the_same_words_are_not_published_again() {
    let last = |language: &str, title: &str, subtitle: Option<&str>| {
        let own = |text: &str| Some(text.to_owned());
        (own(language), own(title), subtitle.map(str::to_owned))
    };
    let of = |last| matches(Some(&last), &identity());
    assert!(of(last("en", "Charizard 4", None)));
    assert!(!of(last("fr", "Charizard 4", None)));
    assert!(!of(last("en", " Charizard 4 ", None)));
    assert!(!of(last("en", "Charizard 4", Some(""))));
    assert!(!of((None, None, None)));
    assert!(!matches(None, &identity()));
}

#[test]
fn an_identity_is_published_as_the_item_normalizes_it() {
    let event = payload("cat_1", &identity(), NOW, collation()).unwrap();
    let expected = json!({
        "catalogItemId": "cat_1",
        "languageCode": "en",
        "title": "Charizard 4",
        "subtitle": null,
        "displayTemplateKey": "card",
        "displayTemplateTargetKind": "global",
        "displayTemplateTargetId": null,
        "displayIdentityHash": "hash",
        "resolverVersion": 3,
        "resolvedAt": NOW,
        "resolutionStatus": "degraded",
        "missingTokens": ["a", "b", "B"],
    });
    assert_eq!(event.to_string(), expected.to_string());
    let blank = Identity {
        title: " ".into(),
        ..identity()
    };
    let why = "Resolved display identity requires a title.";
    assert_eq!(payload("cat_1", &blank, NOW, collation()), Err(why));
}

fn alias(hash: &str, text: &str, language: &str) -> Alias {
    Alias {
        hash: hash.into(),
        text: text.into(),
        normalized: text.to_lowercase(),
        language: language.into(),
        kind: "official-equivalent".into(),
        confidence: "exact".into(),
        provider: "tcgdex".into(),
        source: "c".into(),
        is_broad: false,
    }
}

#[test]
fn aliases_are_one_fact_for_each_language() {
    let found = vec![
        alias("h2", "Zeta", "FR"),
        alias("h1", "\u{e9}ta", "fr "),
        alias("h3", "Glurak", "de"),
        alias("h0", "Zeta", "fr"),
    ];
    let published = ["de".to_owned(), "it".to_owned()];
    let resolved = resolve(Target::Item, "cat_1", found, &published, collation());
    let said = resolved.iter().map(|fact| {
        let hashes: Vec<&str> = fact.aliases.iter().map(|alias| &*alias.hash).collect();
        (&*fact.language, hashes)
    });
    let expected = [
        ("fr", vec!["h1", "h0", "h2"]),
        ("de", vec!["h3"]),
        ("it", vec![]),
    ];
    assert_eq!(said.collect::<Vec<_>>(), expected);
    // sha256 of {"targetKind":"catalog-item","targetId":"cat_1","aliasLanguageCode":"it","resolverVersion":1,"aliases":[]}
    assert_eq!(
        resolved[2].hash,
        "e9754bf7f2246ac78979af3044779e9f0f55b78d30595188c1c94553a2aa613c"
    );
    let record = resolve(Target::Record, "cat_1", Vec::new(), &published, collation());
    assert_ne!(record[1].hash, resolved[2].hash);
}

#[test]
fn resolved_aliases_are_published_as_their_target_normalizes_them() {
    let of = |target, language: &str, aliases: Vec<Alias>| {
        let fact = aliases::Resolved {
            language: language.into(),
            aliases,
            hash: "hash".into(),
        };
        aliases::payload(target, "id_1", &fact, NOW, collation())
    };
    let one = alias(" h1", " Glurak ", "de");
    let event = of(Target::Item, "zh-tw", vec![one.clone()]).unwrap();
    let expected = json!({
        "catalogItemId": "id_1",
        "aliasLanguageCode": "zh-TW",
        "aliases": [{
            "aliasHash": "h1",
            "aliasText": "Glurak",
            "normalizedAliasText": "glurak",
            "aliasType": "official-equivalent",
            "confidence": "exact",
            "broad": false,
            "providerKey": "tcgdex",
            "sourceCategory": "c",
        }],
        "resolvedAliasHash": "hash",
        "resolverVersion": 1,
        "resolvedAt": NOW,
    });
    assert_eq!(event.to_string(), expected.to_string());
    let event = of(Target::Record, "zh-tw", Vec::new()).unwrap();
    assert_eq!(event["referenceRecordId"], "id_1");
    assert_eq!(event["aliasLanguageCode"], "zh-tw");

    let refused = |aliases| of(Target::Item, "de", aliases).unwrap_err();
    let why = "Resolved alias entries require an alias hash.";
    assert_eq!(refused(vec![alias(" ", "a", "de")]), why);
    let why = "Resolved alias entries require alias text.";
    assert_eq!(refused(vec![alias("h", " ", "de")]), why);
    let why = "Resolved aliases must be unique per alias hash.";
    assert_eq!(refused(vec![one.clone(), one]), why);
}

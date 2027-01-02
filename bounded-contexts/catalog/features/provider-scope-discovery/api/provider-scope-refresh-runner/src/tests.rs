use crate::{
    Event,
    mapping::{ACTOR, Candidate, Mapping, Standing},
    matching::{Codes, Matcher, ScopeRecord},
    observation::{Listed, Observation, ProviderScope, Target},
    options::{self, Key},
    profile::{self, Asking, Question, Row},
    proposal::{Proposal, Proposing, Review},
    rollout::{self, Access, Rollout},
    scope::{Domain, Kind},
    sources::{self, Source},
    text,
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::time::Duration;

const SCAN: &str = "job_scan";

fn mtgjson() -> Target {
    Target {
        provider_key: "mtgjson".into(),
        profile_key: "MTG-Sets ".into(),
        unit_key: "mtgjson:mtg:single-card:catalog-reference-data".into(),
        domain: Domain::Magic,
        query_kind: "sets".into(),
        scope: ProviderScope::SetName,
        parent_scope: None,
        language_code: "en",
    }
}

fn tcgdex(language_code: &'static str) -> Target {
    Target {
        provider_key: "tcgdex".into(),
        profile_key: "pokemon-reference-data".into(),
        unit_key: "tcgdex:pokemon:single-card:reference-data".into(),
        domain: Domain::Pokemon,
        query_kind: "expansions".into(),
        scope: ProviderScope::Expansion,
        parent_scope: Some(ProviderScope::Series),
        language_code,
    }
}

fn listed(value: &str, label: &str, metadata: Value) -> Listed {
    Listed {
        value: value.into(),
        label: label.into(),
        parent_value: None,
        image_url: None,
        metadata,
    }
}

fn record(id: &str, name: &str, code: Option<&str>, released: Option<&str>) -> ScopeRecord {
    ScopeRecord {
        id: id.into(),
        reference_id: id.into(),
        reference_key: text::match_key(name).replace(' ', "-"),
        kind: Kind::Set,
        name: name.into(),
        code: code.map(str::to_owned),
        released: released.map(str::to_owned),
        aliases: Vec::new(),
    }
}

fn proposal(name: &str, code: Option<&str>, review: Review, accepted: Option<&str>) -> Proposal {
    Proposal {
        scope_record_id: "proposed-scope-1".into(),
        kind: Kind::Set,
        name: name.into(),
        code: code.map(str::to_owned),
        released: None,
        review,
        accepted_as: accepted.map(str::to_owned),
    }
}

/// The payload of the event a candidate is proposed with on an empty stream.
fn proposed(candidate: &Candidate) -> Value {
    let (kind, payload): Event = Mapping::default().propose(candidate, ACTOR).unwrap();
    assert_eq!(kind, "catalog.provider-scope-mapping.proposed");
    payload
}

// The expected values marked as the incumbent's were printed by it.

#[test]
fn names_and_codes_are_matched_by_the_incumbents_latin_letters_and_digits() {
    for (value, key, identifier) in [
        (
            "Pok\u{e9}mon \u{2013} \u{c9}volutions, Set 2!",
            "pokemon evolutions set 2",
            "pokemonevolutionsset2",
        ),
        ("\u{fb01}re & \u{c6}ther \u{df}", "fire ther", "firether"),
        (
            "\u{130}stanbul \u{212b}ngstr\u{f6}m",
            "istanbul angstrom",
            "istanbulangstrom",
        ),
        ("\u{30ef}\u{30a4}\u{30eb}\u{30c9}", "", ""),
        ("\u{2460}\u{bd}\u{b2} x\u{2075}", "11 22 x5", "1122x5"),
        ("  --  ", "", ""),
        ("a\u{301}\u{327}b", "ab", "ab"),
        ("\u{1e9b}\u{323} \u{1c5}", "s dz", "sdz"),
    ] {
        assert_eq!(text::match_key(value), key, "{value}");
        assert_eq!(text::identifier_key(value), identifier, "{value}");
    }
}

#[test]
fn names_sort_in_the_incumbents_locale() {
    let sorted = [
        "\0",
        "_x",
        "-1",
        "\u{1f600}",
        "01",
        "10",
        "9",
        "a",
        "A",
        "a b",
        "a-b",
        "a.b",
        "a'b",
        "ab",
        "ae",
        "\u{e6}",
        "b",
        "B",
        "co-op",
        "Co-op",
        "coop",
        "ete",
        "Ete",
        "\u{e9}t\u{e9}",
        "set_code",
        "setcode",
        "setCode",
        "SetCode",
        "ss",
        "\u{df}",
        "z",
        "Z",
        "\u{30ef}",
        "\u{4e00}",
    ];
    let mut names = sorted;
    names.reverse();
    names.sort_by(|left, right| text::compare(left, right));
    assert_eq!(names, sorted);
}

#[test]
fn a_release_text_counts_only_as_the_calendar_date_it_starts_with() {
    for text in [
        "2026-12-24",
        "2026-12-24T10:00:00Z",
        "2026-12-24T10:00:00.000Z",
        "2026-12-24T10:00:00+02:00",
        "2026-12-24T10:00:00",
        "2026-12-24 10:00:00",
    ] {
        assert_eq!(text::date(text), Some("2026-12-24"), "{text}");
    }
    // The incumbent finds no date in these either.
    for text in ["", "TBD", "2026-13-01", "2026-12-24T25:00:00Z"] {
        assert_eq!(text::date(text), None, "{text}");
    }
    // From these it takes ten characters that PostgreSQL refuses or misreads.
    for text in [
        "2026",
        "2026-12",
        "2026-02-30",
        "Dec 24, 2026",
        " 2026-12-24",
    ] {
        assert_eq!(text::date(text), None, "{text}");
    }
}

#[test]
fn an_observation_is_normalized_and_hashed_as_the_incumbent_does() {
    let target = Target {
        provider_key: " MTGJSON ".into(),
        ..mtgjson()
    };
    let option = Listed {
        image_url: Some("  ".into()),
        ..listed(
            " LEA ",
            " Limited Edition Alpha ",
            json!({
                "setCode": "LEA",
                "name": "Limited Edition Alpha",
                "releaseDate": "1993-08-05",
                "totalSetSize": 295,
                "type": "core",
                "mtgjsonVersion": "5.2.2+20261224",
            }),
        )
    };
    let observation = Observation::of(&target, &option);
    assert_eq!(
        observation.hash,
        "34f6cfe6f17b17ff86ac4bf68d898285b121c54c1b13c1cf11552944fd63671a"
    );
    assert_eq!(
        observation.identity(),
        r#"["mtgjson","mtgjson:mtg:single-card:catalog-reference-data","set","en","LEA"]"#
    );
    assert_eq!(
        (observation.label.as_str(), &observation.image_url),
        ("Limited Edition Alpha", &None)
    );
    assert_eq!(observation.codes(), ["LEA"]);
    assert_eq!(observation.released(), Some("1993-08-05"));
    assert_eq!(observation.metadata, option.metadata);

    // What describes only the file changes no option, unless it is nested.
    let with = |name: &str, value: Value| {
        let mut option = option.clone();
        option.metadata[name] = value;
        Observation::of(&target, &option).hash
    };
    for name in ["mtgjsonVersion", "formatVersion", "generatedOn"] {
        assert_eq!(with(name, json!("another")), observation.hash, "{name}");
        assert_ne!(with("nested", json!({ name: "another" })), observation.hash);
    }
    assert_ne!(with("type", json!("expansion")), observation.hash);
}

#[test]
fn metadata_is_hashed_in_the_incumbents_member_order() {
    let option = Listed {
        parent_value: Some(" b ".into()),
        image_url: Some(" https://assets.example/xy2.png ".into()),
        ..listed(
            "XY2",
            "\u{30ef}\u{30a4}\u{30eb}\u{30c9}\u{30d6}\u{30ec}\u{30a4}\u{30ba}",
            serde_json::from_str(
                r#"{"zeta":null,"Zeta":[1.50,1e21,-0,{"b":true,"a":"\u2028\"\\"}],"10":"ten","9":"nine",
                "01":"padded","_x":false,"a-b":1,"ab":2,"a b":3,"\u00e9t\u00e9":4,"ete":5,"Ete":6,
                "aliases":[{"aliasText":"Wild Blaze","evidence":{"providerId":"tcgdex","englishEndpointLanguageCode":"en"}}]}"#,
            )
            .unwrap(),
        )
    };
    let observation = Observation::of(&tcgdex("ja"), &option);
    assert_eq!(observation.parents, ["b"]);
    assert_eq!(
        observation.hash,
        "f9ef2837ba4c73bd295a6ecda68f0939c90b600b653a6272a041e4d108ebb9af"
    );
    assert_eq!(text::list([" b ", "a", "B", "a", ""]), ["a", "b", "B"]);
}

#[test]
fn a_proposed_scope_record_is_identified_by_code_then_name_and_edition() {
    let magic = Observation::of(
        &mtgjson(),
        &listed(
            "LEA",
            "Limited Edition Alpha",
            json!({ "code": " LEA ", "releaseDate": "1993-08-05" }),
        ),
    );
    let by_code = Proposing::of(&mtgjson(), &magic, SCAN);
    assert_eq!(
        by_code.id,
        "64827bc8531a77517d7af48b0194a1a4ca95ee9393d8a55e55abe8cfb6392aec"
    );
    assert_eq!(
        by_code.scope_record_id,
        format!("proposed-scope-{}", by_code.id)
    );
    assert_eq!(
        (by_code.code.as_deref(), by_code.released.as_deref()),
        (Some("LEA"), Some("1993-08-05"))
    );
    assert_eq!(by_code.normalized_name, "limited edition alpha");
    assert_eq!(
        by_code.evidence,
        json!({
            format!("observation:{}", magic.hash): {
                "providerKey": "mtgjson",
                "unitKey": "mtgjson:mtg:single-card:catalog-reference-data",
                "externalId": "LEA",
                "label": "Limited Edition Alpha",
                "languageCode": "en",
                "parents": [],
                "profileKey": "MTG-Sets ",
                "scanId": SCAN,
            },
        })
    );

    let yugioh = Target {
        domain: Domain::Yugioh,
        ..mtgjson()
    };
    let named = Observation::of(&yugioh, &listed("1", "Starter Deck: Yugi", json!({})));
    let by_name = Proposing::of(&yugioh, &named, SCAN);
    assert_eq!(
        by_name.id,
        "b96308ccccec8297a15199c723cad7030cdf2e1b65a6702907ab88888a3ad443"
    );
    assert_eq!(by_name.code, None);

    // A Japanese name leaves nothing to match by, so the provider's id is the code.
    let japanese = Observation::of(
        &tcgdex("ja"),
        &listed("XY2", "\u{30ef}\u{30a4}\u{30eb}\u{30c9}", json!({})),
    );
    let edition = Proposing::of(&tcgdex("ja"), &japanese, SCAN);
    assert_eq!(
        edition.id,
        "1d4157fe26ca136eb3cb25b0526a133dc38ba412a69f82d06cd5d69c4da43816"
    );
    assert_eq!(
        (edition.code.as_deref(), edition.languages),
        (Some("XY2"), vec!["ja".to_owned()])
    );
}

fn alpha() -> Observation {
    Observation::of(
        &mtgjson(),
        &listed(
            "LEA",
            "Limited Edition Alpha",
            json!({ "setCode": "LEA", "releaseDate": "1993-08-05" }),
        ),
    )
}

/// The mappings an observation is given, or None where a scope record is proposed.
fn matched(
    target: &Target,
    observation: &Observation,
    records: &[ScopeRecord],
    proposals: &[Proposal],
) -> Option<Vec<(String, String, String)>> {
    let mut codes = Codes::default();
    codes.add(target, std::slice::from_ref(observation));
    beside(target, observation, &codes, records, proposals)
}

/// The same with the codes of everything the scan read.
fn beside(
    target: &Target,
    observation: &Observation,
    codes: &Codes<'_>,
    records: &[ScopeRecord],
    proposals: &[Proposal],
) -> Option<Vec<(String, String, String)>> {
    let candidates = Matcher::new(target, records, proposals).candidates(observation, codes)?;
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    Some(
        candidates
            .iter()
            .map(|candidate| {
                let of = proposed(candidate);
                (
                    text(&of["scopeRecordId"]),
                    text(&of["evidence"]["matchedBy"]),
                    text(&of["reviewStatus"]),
                )
            })
            .collect(),
    )
}

fn mapped(id: &str, method: &str, review: &str) -> (String, String, String) {
    (id.into(), method.into(), review.into())
}

#[test]
fn an_exact_match_is_proposed_as_the_incumbent_records_it() {
    let record = record(
        "ref_lea",
        "Limited Edition Alpha",
        Some("LEA"),
        Some("1993-08-05"),
    );
    let mut observation = alpha();
    observation.hash = "hash-lea".into();
    let target = mtgjson();
    let candidates = Matcher::new(&target, &[record], &[])
        .candidates(&observation, &Codes::default())
        .unwrap();
    let [candidate] = candidates.as_slice() else {
        panic!("{candidates:?}");
    };
    assert_eq!(
        candidate.stream(),
        "catalog.provider-scope-mapping-fb618f8c9b981f3afdf76d4498f1bdc921b3ef01d3367562fc53ec05894c3b7c"
    );
    assert_eq!(
        proposed(candidate),
        json!({
            "mappingId": "fb618f8c9b981f3afdf76d4498f1bdc921b3ef01d3367562fc53ec05894c3b7c",
            "scopeRecordId": "ref_lea",
            "providerKey": "mtgjson",
            "unitKey": "mtgjson:mtg:single-card:catalog-reference-data",
            "coordinates": {
                "productLineId": null,
                "seriesId": null,
                "setId": null,
                "setName": "LEA",
                "language": {
                    "languageCode": "en",
                    "providerLanguageCode": null,
                    "providerLanguageId": null,
                    "providerLocale": null,
                    "providerLanguageName": null,
                },
            },
            "confidence": "exact",
            "reviewStatus": "auto-accepted",
            "provenance": {
                "source": "provider-scope-observation",
                "sourceId": "hash-lea",
                "sourceProfileKey": "mtg-sets",
                "sourceProfileVersion": null,
                "mappingFingerprint": "hash-lea",
            },
            "evidence": {
                "observationHash": "hash-lea",
                "scopeKind": "set",
                "externalId": "LEA",
                "label": "Limited Edition Alpha",
                "parents": [],
                "languageCode": "en",
                "matchedBy": "exact-id-or-code",
                "scopeRecordName": "Limited Edition Alpha",
                "scopeRecordOfficialSetCode": "LEA",
                "proposedCanonicalScopeRecord": false,
            },
            "disposition": null,
            "dispositionReason": null,
            "actor": "system:scheduled-provider-scope-refresh",
            "policyVersion": "provider-scope-mapping-v1",
        })
    );
}

#[test]
fn a_code_is_tried_before_a_name_and_a_name_before_an_alias() {
    let target = mtgjson();
    let alias = ScopeRecord {
        aliases: vec![("set-equivalent".into(), "limited edition alpha".into())],
        ..record("ref_alias", "Alpha", None, None)
    };
    let series = ScopeRecord {
        aliases: vec![("series-equivalent".into(), "limited edition alpha".into())],
        ..record("ref_series_alias", "Alphabet", None, None)
    };
    let name = record("ref_name", "Limited Edition: Alpha", None, None);
    let code = record("ref_code", "Another name", Some("lea"), None);
    let other = ScopeRecord {
        kind: Kind::ProductLine,
        ..record("ref_other", "Limited Edition Alpha", Some("LEA"), None)
    };
    let all = [
        alias.clone(),
        series.clone(),
        name.clone(),
        code,
        other.clone(),
    ];
    let auto = "auto-accepted";
    assert_eq!(
        matched(&target, &alpha(), &all, &[]),
        Some(vec![mapped("ref_code", "exact-id-or-code", auto)])
    );
    let named = [alias.clone(), series.clone(), name, other.clone()];
    assert_eq!(
        matched(&target, &alpha(), &named, &[]),
        Some(vec![mapped("ref_name", "normalized-name", auto)])
    );
    let aliased = [alias, series.clone(), other.clone()];
    assert_eq!(
        matched(&target, &alpha(), &aliased, &[]),
        Some(vec![mapped("ref_alias", "accepted-alias", auto)])
    );
    assert_eq!(matched(&target, &alpha(), &[series, other], &[]), None);
}

#[test]
fn several_matches_go_to_the_nearest_release_or_all_to_review() {
    let target = mtgjson();
    let near = record("ref_b", "Alpha", Some("LEA"), Some("1993-08-06"));
    let far = record("ref_a", "Alpha", Some("LEA"), Some("1994-01-01"));
    let undated = record("ref_c", "Alpha", Some("LEA"), None);
    let method = "exact-id-or-code";
    assert_eq!(
        matched(
            &target,
            &alpha(),
            &[undated.clone(), far.clone(), near.clone()],
            &[]
        ),
        Some(vec![mapped("ref_b", "release-date-proximity", "proposed")])
    );
    // The day before and the day after are as near.
    let level = ScopeRecord {
        released: Some("1993-08-04".into()),
        ..far.clone()
    };
    assert_eq!(
        matched(&target, &alpha(), &[undated, near.clone(), level], &[]),
        Some(vec![
            mapped("ref_a", method, "proposed"),
            mapped("ref_b", method, "proposed"),
            mapped("ref_c", method, "proposed"),
        ])
    );
    let unreleased = Observation::of(&target, &listed("LEA", "Alpha", json!({})));
    assert_eq!(
        matched(&target, &unreleased, &[near, far], &[]),
        Some(vec![
            mapped("ref_a", method, "proposed"),
            mapped("ref_b", method, "proposed")
        ])
    );
}

/// How a set of TCGplayer's is matched beside the others of its scan. Its id there is a name.
fn by_code(others: &[Observation], language_code: &'static str, name: &str, ours: &str) -> String {
    let target = Target {
        unit_key: "tcgplayer:pokemon:single-card:source-observation-import".into(),
        scope: ProviderScope::SetName,
        domain: Domain::Pokemon,
        language_code,
        ..mtgjson()
    };
    let metadata = json!({ "abbreviation": "PR", "cleanSetName": name });
    let one = Observation::of(&target, &listed(name, name, metadata));
    let mut codes = Codes::default();
    codes.add(&target, std::slice::from_ref(&one));
    codes.add(&target, others);
    let record = ScopeRecord {
        kind: target.scope.kind(target.domain),
        ..record("ref_pr", ours, Some("PR"), None)
    };
    let found = beside(&target, &one, &codes, &[record], &[]).unwrap();
    let [(id, method, review)] = found.as_slice() else {
        panic!("{found:?}");
    };
    assert_eq!(
        (id.as_str(), method.as_str()),
        ("ref_pr", "exact-id-or-code")
    );
    review.clone()
}

#[test]
fn a_code_is_certain_where_one_set_has_it_and_the_names_agree() {
    let (sure, unsure) = ("auto-accepted", "proposed");
    for (name, ours, review) in [
        ("SV: Promos", "SV Promo Cards", unsure),
        ("SV: Promos and Cards", "SV Promo", sure),
        ("Pokemon Celebrations", "Celebration", sure),
        ("Celebrations", "Pokemon Celebrations", sure),
        ("Celebrations", "Celebrations: Classic Collection", unsure),
        ("Base Set (Shadowless)", "Base Set", sure),
        // Too short to be taken for a plural.
        ("Gym Ace", "Gym Aces", sure),
        ("Gym Ac", "Gym Acs", unsure),
        ("Pokemon", "Pokemon", unsure),
        ("Promo", "\u{30ef}", unsure),
    ] {
        assert_eq!(by_code(&[], "en", name, ours), review, "{name} for {ours}");
    }
    // Names of another language are not compared.
    assert_eq!(by_code(&[], "ja", "Promo", "Another"), sure);
}

#[test]
fn a_code_that_several_sets_of_a_scan_have_is_never_certain() {
    let of = |id: &str, metadata: Value| Observation::of(&mtgjson(), &listed(id, id, metadata));
    let name = "Promo";
    for (other, metadata, review) in [
        ("Promo 2", json!({ "abbreviation": "pr" }), "proposed"),
        ("Promo 2", json!({ "code": " P.R. " }), "proposed"),
        ("Promo 2", json!({ "setCode": "P R" }), "proposed"),
        ("Promo 2", json!({ "abbreviation": "PRE" }), "auto-accepted"),
        // The same set once more.
        ("Promo", json!({ "abbreviation": "PR" }), "auto-accepted"),
    ] {
        let others = [of(other, metadata.clone())];
        for language in ["en", "ja"] {
            let found = by_code(&others, language, name, name);
            assert_eq!(found, review, "{other} {metadata} {language}");
        }
    }
    // Another unit, scope or language has codes of its own.
    let target = mtgjson();
    let elsewhere = [
        Target {
            unit_key: "another".into(),
            ..target.clone()
        },
        Target {
            scope: ProviderScope::Expansion,
            ..target.clone()
        },
        Target {
            language_code: "ja",
            ..target.clone()
        },
    ];
    let alpha = Observation::of(&target, &listed("Alpha", "Alpha", json!({ "code": "LEA" })));
    let others = [of("Beta", json!({ "code": "LEA" }))];
    let record = [record("ref_lea", "Alpha", Some("LEA"), None)];
    let review = |beside_it: &[Target]| {
        let mut codes = Codes::default();
        for target in beside_it {
            codes.add(target, &others);
        }
        beside(&target, &alpha, &codes, &record, &[]).unwrap()[0]
            .2
            .clone()
    };
    assert_eq!(review(&elsewhere), "auto-accepted");
    assert_eq!(review(std::slice::from_ref(&target)), "proposed");
}

#[test]
fn a_provider_s_own_id_is_certain_unless_it_is_only_the_name() {
    let target = mtgjson();
    let record = [record("ref_lea", "Another name", Some("LEA"), None)];
    let others = [Observation::of(
        &target,
        &listed("Beta", "Beta", json!({ "code": "LEA" })),
    )];
    for (label, metadata, review) in [
        ("Alpha", json!({ "code": "LEA" }), "auto-accepted"),
        ("lea", json!({}), "proposed"),
        ("Alpha", json!({ "cleanSetName": "L\u{e9}a" }), "proposed"),
        ("Alpha", json!({ "setName": "LEA" }), "proposed"),
        ("Alpha", json!({ "setName": 7 }), "auto-accepted"),
    ] {
        let one = Observation::of(&target, &listed("LEA", label, metadata.clone()));
        let mut codes = Codes::default();
        codes.add(&target, &others);
        let found = beside(&target, &one, &codes, &record, &[]).unwrap();
        assert_eq!(found[0].2, review, "{label} {metadata}");
    }
}

#[test]
fn an_accepted_proposal_stands_for_the_record_it_was_accepted_onto() {
    let target = mtgjson();
    let code = Some("LEA");
    let accepted = proposal(
        "Limited Edition Alpha",
        code,
        Review::Accepted,
        Some("ref_lea"),
    );
    let method = "exact-id-or-code";
    assert_eq!(
        matched(
            &target,
            &alpha(),
            &[record("ref_lea", "Alpha", None, None)],
            std::slice::from_ref(&accepted)
        ),
        Some(vec![mapped("ref_lea", method, "auto-accepted")])
    );
    // The record is not projected yet.
    assert_eq!(
        matched(&target, &alpha(), &[], &[accepted]),
        Some(vec![mapped("ref_lea", method, "proposed")])
    );
    let waiting = proposal("Limited Edition Alpha", code, Review::Proposed, None);
    assert_eq!(
        matched(&target, &alpha(), &[], &[waiting]),
        Some(vec![mapped("proposed-scope-1", method, "proposed")])
    );
    let rejected = proposal("Limited Edition Alpha", code, Review::Rejected, None);
    assert_eq!(
        matched(&target, &alpha(), &[], &[rejected]),
        Some(Vec::new())
    );
}

#[test]
fn a_japanese_scope_is_matched_by_code_within_its_own_edition_only() {
    let target = tcgdex("ja");
    let expansion = |id, name, code| ScopeRecord {
        kind: Kind::Expansion,
        ..record(id, name, code, None)
    };
    let name = "Wild Blaze";
    let observation = Observation::of(&target, &listed("XY2", name, json!({})));
    assert_eq!(
        matched(
            &target,
            &observation,
            &[expansion("ref_1", name, None)],
            &[]
        ),
        None
    );
    assert_eq!(
        matched(
            &target,
            &observation,
            &[expansion("ref_xy2", "Other", Some("XY2"))],
            &[]
        ),
        Some(vec![mapped("ref_xy2", "exact-id-or-code", "auto-accepted")])
    );
    // The record it was accepted onto is of another edition, or not projected yet.
    let accepted = Proposal {
        kind: Kind::Expansion,
        ..proposal(name, Some("XY2"), Review::Accepted, Some("ref_xy2"))
    };
    assert_eq!(
        matched(&target, &observation, &[], std::slice::from_ref(&accepted)),
        None
    );
    let mut matcher = Matcher::new(&target, &[], &[]);
    assert_eq!(matcher.proposed(&observation, &accepted), None);
    let english = tcgdex("en");
    assert_eq!(
        matched(&english, &observation, &[], &[accepted]),
        Some(vec![mapped("ref_xy2", "exact-id-or-code", "proposed")])
    );
}

#[test]
fn a_stored_proposal_is_mapped_onto_and_matched_by_later_observations() {
    let target = mtgjson();
    let mut matcher = Matcher::new(&target, &[], &[]);
    assert_eq!(matcher.candidates(&alpha(), &Codes::default()), None);
    let stored = proposal("Limited Edition Alpha", Some("LEA"), Review::Proposed, None);
    let mapping = proposed(&matcher.proposed(&alpha(), &stored).unwrap());
    assert_eq!(mapping["scopeRecordId"], "proposed-scope-1");
    assert_eq!(mapping["confidence"], "generated");
    assert_eq!(mapping["evidence"]["matchedBy"], "new-canonical-scope");
    assert_eq!(mapping["evidence"]["proposedCanonicalScopeRecord"], true);
    let again = matcher.candidates(&alpha(), &Codes::default()).unwrap();
    assert_eq!(proposed(&again[0])["confidence"], "candidate");
    let rejected = proposal("Other", Some("OTH"), Review::Rejected, None);
    assert_eq!(matcher.proposed(&alpha(), &rejected), None);
}

#[test]
fn a_scope_under_a_series_keeps_the_series_and_its_own_id() {
    let target = tcgdex("en");
    let option = Listed {
        parent_value: Some("sv".into()),
        ..listed("sv09", "Journey Together", json!({}))
    };
    let observation = Observation::of(&target, &option);
    let expansion = ScopeRecord {
        kind: Kind::Expansion,
        ..record("ref_sv09", "Journey Together", None, None)
    };
    let candidates = Matcher::new(&target, &[expansion], &[])
        .candidates(&observation, &Codes::default())
        .unwrap();
    let coordinates = &proposed(&candidates[0])["coordinates"];
    assert_eq!(coordinates["seriesId"], "sv");
    assert_eq!(coordinates["setId"], "sv09");
    assert_eq!(coordinates["setName"], Value::Null);
}

#[test]
fn a_mapping_is_proposed_until_it_is_reviewed_and_only_in_new_words() {
    let target = mtgjson();
    let candidate = |standing, evidence| {
        Candidate::new(
            &target,
            &alpha(),
            " ref_lea ",
            json!({ "setId": null }),
            standing,
            evidence,
        )
    };
    let first = candidate(Standing::Candidate, json!({ "a": 1, "b": 2 }));
    let payload = proposed(&first);
    assert_eq!(payload["scopeRecordId"], "ref_lea");
    let kind = "catalog.provider-scope-mapping.proposed";
    let stands = Mapping::after(kind, payload.clone()).unwrap();
    assert_eq!(stands.propose(&first, ACTOR), None);
    let changed = candidate(Standing::Candidate, json!({ "a": 1, "b": 3 }));
    assert!(stands.propose(&changed, ACTOR).is_some());
    // Another observation alone is no news, and is named with what is.
    let observed = |hash: &str, label: &str| {
        let observation = Observation {
            hash: hash.into(),
            ..alpha()
        };
        let evidence = json!({ "observationHash": hash, "label": label });
        let standing = Standing::Candidate;
        Candidate::new(
            &target,
            &observation,
            "ref_lea",
            json!({}),
            standing,
            evidence,
        )
    };
    let seen = Mapping::after(kind, proposed(&observed("one", "Alpha"))).unwrap();
    assert_eq!(seen.propose(&observed("two", "Alpha"), ACTOR), None);
    let (_, renamed) = seen.propose(&observed("two", "Beta"), ACTOR).unwrap();
    assert_eq!(renamed["provenance"]["sourceId"], "two");
    assert_eq!(renamed["evidence"]["observationHash"], "two");
    let exact = candidate(Standing::AutoAccepted, json!({ "a": 1, "b": 2 }));
    assert!(stands.propose(&exact, ACTOR).is_some());
    // Someone found that there is no equivalent, and has yet to say so for good.
    let mut none = payload;
    none["disposition"] = json!("no-equivalent");
    let none = Mapping::after(kind, none).unwrap();
    assert!(none.propose(&first, ACTOR).is_some());
    let settled = Mapping::after(kind, proposed(&exact)).unwrap();
    assert_eq!(settled.propose(&changed, ACTOR), None);
    for review in ["accepted", "rejected", "revoked"] {
        let kind = format!("catalog.provider-scope-mapping.{review}");
        let reviewed = Mapping::after(&kind, json!({ "reviewStatus": review })).unwrap();
        assert_eq!(reviewed.propose(&changed, ACTOR), None, "{review}");
    }
    assert!(Mapping::after("catalog.provider-scope-mapping.renamed", json!({})).is_err());
}

/// The active profiles of the scheduled providers, answers to every page they are
/// asked for and what the incumbent, given both, printed.
const PRINTED: &str = include_str!("../tests/fixtures/options.json");

fn printed() -> Value {
    serde_json::from_str(PRINTED).unwrap()
}

fn str_of<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap()
}

/// What a scheduled provider is asked, in the order of the statement that reads its
/// profiles.
fn questions(printed: &Value, provider_key: &str) -> Vec<Question> {
    let rows: Vec<Row> = printed["profiles"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|row| row["providerKey"] == provider_key)
        .map(|row| Row {
            profile_key: str_of(row, "profileKey").into(),
            version: str_of(row, "version").into(),
            unit_key: str_of(row, "unitKey").into(),
            profile: row["profile"].to_string(),
        })
        .collect();
    assert!(!rows.is_empty(), "{provider_key}");
    ask(provider_key, &rows).unwrap()
}

/// What a provider is asked while no stop is set.
fn ask(provider_key: &str, rows: &[Row]) -> Result<Vec<Question>, String> {
    let asking = profile::questions(provider_key, rows, &Rollout::default())?;
    assert_eq!((asking.left_out(), asking.stopped), (None, Vec::new()));
    Ok(asking.questions)
}

fn url(question: &Question) -> Option<String> {
    let language_code = question.target.language_code;
    question.source.url(question.tcgdex.as_ref(), language_code)
}

#[test]
fn every_target_gets_the_options_the_incumbent_makes_of_the_same_answers() {
    let printed = printed();
    let expected = printed["options"].as_array().unwrap();
    let mut seen = 0;
    let mut providers: Vec<_> = expected
        .iter()
        .map(|of| str_of(of, "providerKey"))
        .collect();
    providers.dedup();
    assert_eq!(providers.len(), 7);
    for question in providers.iter().flat_map(|key| questions(&printed, key)) {
        let target = &question.target;
        let expected = expected
            .iter()
            .find(|of| {
                of["unitKey"] == target.unit_key.as_str()
                    && of["queryKind"] == target.query_kind.as_str()
                    && of["languageCode"] == target.language_code
            })
            .unwrap_or_else(|| panic!("the incumbent has no such target: {target:?}"));
        seen += 1;

        let mut asked = Vec::new();
        let mut page = |url: String| {
            let answer = &printed["answers"][&url];
            let body = (answer["status"].is_null())
                .then(|| answer["body"].as_str())
                .flatten();
            asked.push(url);
            body.map(str::to_owned)
        };
        let mut records = match url(&question) {
            None => sources::languages(&question.languages),
            Some(url) => {
                let body = page(url).unwrap();
                question.source.records(body.as_bytes()).unwrap()
            }
        };
        if target.language_code != "en" && url(&question).is_some() {
            let tcgdex = question.tcgdex.as_ref().unwrap();
            for record in &mut records {
                let id = question.source.id(record).unwrap().to_owned();
                let alias = page(question.source.english_url(tcgdex, &id)).and_then(|page| {
                    question
                        .source
                        .alias(&id, target.language_code, page.as_bytes())
                });
                record["aliases"] = alias.into_iter().collect();
            }
        }
        assert_eq!(json!(asked), expected["asked"], "{target:?}");
        let options = options::options(&question, &records);
        // Numbers are compared as JavaScript prints them. The column is jsonb, which keeps
        // members in an order of its own.
        assert_eq!(
            js::identity(&json!(options)),
            js::identity(&expected["options"]),
            "{target:?}"
        );
        assert_eq!(
            Key::of(&question).hash(),
            str_of(expected, "cacheKey"),
            "{target:?}"
        );
        assert_eq!(options::listed(&options).unwrap().len(), options.len());
    }
    assert_eq!(seen, expected.len());
}

#[test]
fn the_world_championship_decks_are_offered_one_by_one() {
    let decks = include_str!("../tests/fixtures/championship-decks.json");
    let decks: Value = serde_json::from_str(decks).unwrap();
    let question = questions(&printed(), "scryfall").remove(0);
    let records = question.source.records(str_of(&decks, "answer").as_bytes());
    let options = options::options(&question, &records.unwrap());
    assert_eq!(
        js::identity(&json!(options)),
        js::identity(&decks["options"])
    );
}

#[test]
fn a_provider_that_refuses_fails_in_the_incumbents_words() {
    let printed = printed();
    for case in printed["refused"].as_array().unwrap() {
        let of: Vec<_> = str_of(case, "of").split(' ').collect();
        let [provider_key, kind, language] = of.as_slice() else {
            panic!("{of:?}");
        };
        let question = questions(&printed, provider_key)
            .into_iter()
            .find(|question| {
                question.target.query_kind == *kind && question.target.language_code == *language
            })
            .unwrap();
        let says = match (case["status"].as_u64(), case["code"].as_str()) {
            (Some(status), _) => question
                .source
                .refused(status.try_into().unwrap(), &url(&question).unwrap()),
            (None, Some(code)) => question.source.unreached(Some(code)),
            _ => question
                .source
                .records(str_of(case, "body").as_bytes())
                .unwrap_err(),
        };
        assert_eq!(says, str_of(case, "says"), "{case}");
    }
}

#[test]
fn an_answer_that_is_not_the_list_asked_for_is_refused() {
    let mtgjson = "MTGJSON returned something other than the list that was asked for.";
    let tcgdex = "TCGdex returned something other than the list that was asked for.";
    for (source, body, says) in [
        (Source::Mtgjson, "", "MTGJSON did not return valid JSON."),
        (
            Source::Mtgjson,
            "{\"data\":[]} x",
            "MTGJSON did not return valid JSON.",
        ),
        (Source::Mtgjson, "null", mtgjson),
        (Source::Mtgjson, "[]", mtgjson),
        (Source::Mtgjson, "{\"data\":{}}", mtgjson),
        (Source::Mtgjson, "{\"data\":[null]}", mtgjson),
        (Source::Mtgjson, "{\"data\":[{\"code\":1}]}", mtgjson),
        (Source::TcgdexSeries, "[{\"id\":\"sv\"}]", tcgdex),
        (Source::TcgdexExpansions, "{\"sets\":[]}", tcgdex),
        (
            Source::Lorcanajson,
            "{\"sets\":{\"1\":null}}",
            "LorcanaJSON returned something other than the list that was asked for.",
        ),
        (
            Source::Ygoprodeck,
            "{\"error\":5}",
            "YGOPRODeck returned something other than the list that was asked for.",
        ),
    ] {
        assert_eq!(
            source.records(body.as_bytes()),
            Err(says.into()),
            "{source:?} {body}"
        );
    }
    // Bytes that are no UTF-8 stand for no text.
    assert_eq!(
        Source::Mtgjson.records(b"{\"data\":[{\"code\":\"\xff\"}]}"),
        Err("MTGJSON did not return valid JSON.".into())
    );
    // What TCGdex gives no id is no option, and needs no name.
    let body =
        br#"[{"id":null},{"id":7,"name":"Seven"},{"id":"sv","name":"Scarlet"},{"id":" "},{}]"#;
    for (source, id) in [
        (Source::TcgdexSeries, "seriesId"),
        (Source::TcgdexExpansions, "expansionId"),
    ] {
        let listed = source.records(body).unwrap();
        let ids: Vec<_> = listed.iter().map(|of| &of[id]).collect();
        assert_eq!(ids, ["sv"]);
    }
    // A list the answer leaves out is an empty one.
    for body in ["{}", "\u{feff}{\"data\":null}"] {
        assert_eq!(Source::Mtgjson.records(body.as_bytes()), Ok(Vec::new()));
    }
    assert_eq!(
        Source::Lorcanajson.late(Duration::from_secs(30)),
        "LorcanaJSON request timed out before the provider returned a response."
    );
    assert_eq!(
        Source::Mtgjson.late(Duration::from_secs(40)),
        "MTGJSON request did not finish within 40000 ms."
    );
}

/// A profile that lists sets, with `queries` in place of its own where given.
fn profiled(queries: Value) -> Value {
    json!({
        "providerKey": "mtgjson",
        "status": "active",
        "capabilities": ["provider-option-query"],
        "languageOptions": ["en", "ja"],
        "optionQueries": queries,
        "connector": { "kind": "mtgjson-json" },
    })
}

fn sets() -> Value {
    json!({
        "queryKind": "Sets ",
        "queryKeySynonyms": ["sets"],
        "scope": "set-name",
        "parentScope": null,
        "operation": "mtgjson-list-sets",
        "output": { "valuePath": "setCode", "labelPath": "name", "metadataPaths": {} },
    })
}

fn row(profile_key: &str, unit_key: &str, profile: &Value) -> Row {
    Row {
        profile_key: profile_key.into(),
        version: "1".into(),
        unit_key: unit_key.into(),
        profile: profile.to_string(),
    }
}

const UNIT: &str = "mtgjson:mtg:set:reference-data";

#[test]
fn a_provider_is_asked_for_each_list_of_a_unit_once() {
    let first = row("a", UNIT, &profiled(json!([sets(), sets()])));
    let second = row("b", UNIT, &profiled(json!([sets()])));
    let other = row(
        "c",
        "mtgjson:mtg:single-card:reference-data",
        // As a JSON string, as older rows keep it.
        &json!(profiled(json!([sets()])).to_string()),
    );
    let asked = ask("mtgjson", &[first, second, other]).unwrap();
    let asked: Vec<_> = asked
        .iter()
        .map(|question| {
            let target = &question.target;
            (
                target.profile_key.as_str(),
                target.query_kind.as_str(),
                question.answers.as_str(),
                target.language_code,
            )
        })
        .collect();
    // Only Pokemon is asked for in Japanese.
    assert_eq!(
        asked,
        [("a", "sets", "Sets ", "en"), ("c", "sets", "Sets ", "en")]
    );
}

#[test]
fn a_profile_with_no_list_to_discover_asks_for_nothing() {
    let with = |change: fn(&mut Value)| {
        let mut profile = profiled(json!([sets()]));
        change(&mut profile);
        ask("mtgjson", &[row("a", UNIT, &profile)]).unwrap()
    };
    assert_eq!(with(|_| {}).len(), 1);
    assert!(with(|profile| profile["capabilities"] = json!([])).is_empty());
    assert!(with(|profile| profile["optionQueries"] = json!([])).is_empty());
    assert!(
        with(|profile| profile["optionQueries"][0]["scope"] = json!("product/card")).is_empty()
    );
    let supplies = row(
        "a",
        "mtgjson:supplies:sealed-product:reference-data",
        &profiled(json!([sets()])),
    );
    assert!(ask("mtgjson", &[supplies]).unwrap().is_empty());
}

#[test]
fn a_stopped_unit_is_left_out_and_named_with_the_reason() {
    let other = "mtgjson:mtg:single-card:reference-data";
    let supplies = "mtgjson:supplies:sealed-product:reference-data";
    let mut later = sets();
    later["queryKind"] = json!("later");
    let mut unknown = later.clone();
    unknown["operation"] = json!("mtgjson-list-cards");
    let rows = [
        row("a", UNIT, &profiled(json!([sets(), later]))),
        row("b", other, &profiled(json!([sets()]))),
        row("c", supplies, &profiled(json!([sets()]))),
    ];
    let asking = |set: &[(usize, &str)], rows: &[Row]| {
        profile::questions("mtgjson", rows, &stops(set).unwrap()).unwrap()
    };
    let units = |asking: &Asking| {
        let units = asking.questions.iter().map(|of| of.target.unit_key.clone());
        units.collect::<Vec<_>>()
    };

    let disabled = "Provider option queries are disabled for the configured ingestion-unit scope.";
    let one = asking(&[(6, UNIT)], &rows);
    assert_eq!(units(&one), [other]);
    assert_eq!(one.stopped, [(UNIT.to_owned(), disabled)]);
    assert_eq!(
        one.left_out(),
        Some(format!("{disabled} Not refreshed: {UNIT}."))
    );

    // One reason is told once, and a unit without lists to ask for is not named.
    let provider = "Provider option queries are disabled for the configured provider scope.";
    let every = asking(&[(5, "mtgjson"), (6, UNIT)], &rows);
    assert_eq!(units(&every), [""; 0]);
    assert!(!every.is_empty());
    assert_eq!(
        every.left_out(),
        Some(format!("{provider} Not refreshed: {UNIT}, {other}."))
    );
    let adapter = "Provider adapter access is disabled for the configured ingestion-unit scope.";
    assert_eq!(
        asking(&[(1, other), (6, UNIT)], &rows).left_out(),
        Some(format!(
            "{disabled} {adapter} Not refreshed: {UNIT}, {other}."
        ))
    );

    // Stored options are still read, and a stopped unit's queries are not looked at.
    assert_eq!(asking(&[(8, UNIT)], &rows).stopped, []);
    let odd = [
        row("a", UNIT, &profiled(json!([unknown]))),
        row("b", other, &profiled(json!([sets()]))),
    ];
    assert_eq!(units(&asking(&[(6, UNIT)], &odd)), [other]);
}

#[test]
fn a_profile_that_cannot_be_asked_by_fails_its_provider_and_says_why() {
    let malformed = "Catalog provider profile mtgjson/a is malformed.";
    let unread = |says: &str| format!("An active provider profile could not be read: {says}");
    let refused = |change: fn(&mut Value)| {
        let mut profile = profiled(json!([sets()]));
        change(&mut profile);
        ask("mtgjson", &[row("a", UNIT, &profile)]).unwrap_err()
    };
    assert_eq!(refused(|profile| *profile = json!([])), unread(malformed));
    assert_eq!(
        refused(|profile| profile["optionQueries"] = json!({})),
        unread(malformed)
    );
    assert_eq!(
        refused(|profile| profile["optionQueries"][0]["output"] = json!({})),
        malformed
    );
    for change in [
        |profile: &mut Value| profile["status"] = json!("draft"),
        |profile: &mut Value| profile["providerKey"] = json!("scryfall"),
    ] {
        assert_eq!(
            refused(change),
            "Unsupported Catalog integration provider: mtgjson."
        );
    }
    assert_eq!(
        refused(|profile| profile["optionQueries"][0]["queryKeySynonyms"] = json!(null)),
        "Unsupported Catalog integration query 'sets' for provider 'mtgjson'. Supported queries: Sets ."
    );
    assert_eq!(
        refused(|profile| profile["optionQueries"][0]["operation"] = json!("mtgjson-list-cards")),
        "Catalog integration option query operation 'mtgjson-list-cards' is not available in this runtime."
    );
    assert_eq!(
        refused(|profile| profile["optionQueries"][0]["queryKind"] = json!("providers")),
        "Catalog provider 'mtgjson' lists 'providers', which is not a query of its own."
    );
    let under = "Catalog provider 'mtgjson' lists 'sets' under a parent, which this refresh does not ask for.";
    assert_eq!(
        refused(|profile| {
            profile["optionQueries"][0]["parentValue"] = json!({ "required": true });
        }),
        under
    );
    assert_eq!(
        refused(|profile| {
            profile["optionQueries"][0]["scope"] = json!("product-line/category");
        }),
        under
    );
    for (unit_key, says) in [
        (
            "mtgjson:mtg",
            "Catalog integration unit key 'mtgjson:mtg' must have 3 or 4 segments.",
        ),
        (
            "mtgjson:MTG:set",
            "Catalog integration unit key 'mtgjson:MTG:set' contains an invalid segment.",
        ),
    ] {
        let row = row("a", unit_key, &profiled(json!([sets()])));
        assert_eq!(ask("mtgjson", &[row]), Err(unread(says)));
    }
    // One that cannot be read is told of first, wherever it stands.
    let mut draft = profiled(json!([sets()]));
    draft["status"] = json!("draft");
    let rows = [row("b", UNIT, &draft), row("a", UNIT, &json!([]))];
    assert_eq!(ask("mtgjson", &rows), Err(unread(malformed)));
}

#[test]
fn tcgdex_is_reached_by_its_one_active_profile() {
    let unit = "tcgdex:pokemon:single-card:source-observation-import";
    let profile = |change: fn(&mut Value)| {
        let mut profile = profiled(json!([{
            "queryKind": "series",
            "scope": "series",
            "parentScope": "language",
            "operation": "tcgdex-list-series",
            "output": { "valuePath": "seriesId", "labelPath": "name", "metadataPaths": {} },
        }]));
        profile["providerKey"] = json!("tcgdex");
        profile["capabilities"] = json!(["provider-option-query", "source-observation-import"]);
        profile["connector"] = json!({
            "kind": "tcgdex-json",
            "baseUrl": "https://tcgdex.example",
            "endpoints": {
                "seriesList": "/{language}/series",
                "seriesDetail": "/{language}/series/{seriesId}",
                "expansionList": "/{language}/sets",
                "expansionDetail": "/{language}/sets/{expansionId}",
            },
        });
        change(&mut profile);
        row("a", unit, &profile)
    };
    let asked = ask("tcgdex", &[profile(|_| {})]).unwrap();
    let urls: Vec<_> = asked.iter().filter_map(url).collect();
    assert_eq!(
        urls,
        [
            "https://tcgdex.example/en/series",
            "https://tcgdex.example/ja/series"
        ]
    );
    assert_eq!(asked[1].target.parent_scope, Some(ProviderScope::Language));
    for (rows, says) in [
        (
            vec![profile(|_| {}), profile(|_| {})],
            "Catalog provider 'tcgdex' has multiple active profile units for no profileKey or ingestionUnitKey.",
        ),
        (
            vec![profile(|profile| {
                profile["capabilities"] = json!(["provider-option-query"]);
            })],
            "Provider 'tcgdex' does not support background import.",
        ),
        (
            vec![profile(|profile| {
                profile["connector"]["kind"] = json!("other");
            })],
            "Catalog provider 'tcgdex' does not use the TCGdex JSON connector.",
        ),
    ] {
        assert_eq!(ask("tcgdex", &rows), Err(says.into()));
    }
}

/// The stops of some settings, each by its place in `SETTINGS`.
fn stops(set: &[(usize, &str)]) -> Result<Rollout, &'static str> {
    let mut values = [None; 9];
    for (at, value) in set {
        values[*at] = Some(*value);
    }
    Rollout::read(values)
}

const CONTROLS: &str = include_str!(
    "../../../../source-observations/api/governance/catalog-integration-rollout-controls.ts"
);

#[test]
fn every_stop_is_set_and_told_as_the_incumbents() {
    for (at, name) in rollout::SETTINGS.into_iter().enumerate() {
        assert!(CONTROLS.contains(&format!(" env.{name},")), "{name}");
        let all = if at == 4 { "disabled" } else { "all" };
        match stops(&[(at, all)]).unwrap().access("mtgjson", UNIT) {
            Access::Closed(says) => assert!(CONTROLS.contains(&format!("\"{says}\"")), "{says}"),
            access => assert!(at > 6 && access == Access::CacheOnly, "{name}"),
        }
        for open in ["", "  ", "open", "False", "none"] {
            let access = stops(&[(at, open)]).unwrap().access("mtgjson", UNIT);
            assert_eq!(access, Access::Open, "{name}={open}");
        }
    }
}

#[test]
fn a_stop_covers_whom_it_names_and_only_cache_only_ones_leave_stored_options() {
    let access = |set: &[(usize, &str)]| stops(set).unwrap().access("mtgjson", UNIT);
    let adapters = "Provider adapter access is disabled for the configured provider scope.";
    let cache_only = "Provider option queries are restricted to cache-only mode.";
    assert_eq!(access(&[(0, "scryfall, ygojson")]), Access::Open);
    assert_eq!(
        access(&[(0, "Scryfall, MTGJSON,")]),
        Access::Closed(adapters)
    );
    assert_eq!(access(&[(4, "cache-only")]), Access::CacheOnly);
    assert_eq!(access(&[(4, "cache-only"), (7, "*")]), Access::CacheOnly);
    // The first that covers it says why, whatever it is.
    assert_eq!(
        access(&[(4, "cache-only"), (5, "mtgjson")]),
        Access::Closed(cache_only)
    );
    assert_eq!(access(&[(7, "all"), (0, "all")]), Access::Closed(adapters));
    let unit = "Provider option queries are disabled for the configured ingestion-unit scope.";
    assert_eq!(access(&[(6, UNIT)]), Access::Closed(unit));
    assert_eq!(access(&[(8, UNIT)]), Access::CacheOnly);
    assert_eq!(
        access(&[(6, "mtgjson:mtg:single-card:reference-data")]),
        Access::Open
    );
    assert_eq!(access(&[(6, "x,*")]), Access::Closed(unit));
    // A provider's own stop says why before its unit's, which is set before it.
    let provider = "Provider option queries are disabled for the configured provider scope.";
    let adapter = "Provider adapter access is disabled for the configured ingestion-unit scope.";
    assert_eq!(access(&[(1, UNIT)]), Access::Closed(adapter));
    assert_eq!(
        access(&[(1, UNIT), (5, "mtgjson")]),
        Access::Closed(provider)
    );
    assert_eq!(
        access(&[(1, UNIT), (7, "mtgjson")]),
        Access::Closed(adapter)
    );
}

#[test]
fn a_stop_that_names_nobody_is_refused() {
    for (at, value) in [
        (0, "mtgjosn"),
        (5, "mtgjson,*"),
        (4, "off"),
        (1, ","),
        (8, " , "),
    ] {
        assert_eq!(stops(&[(at, value)]), Err(rollout::SETTINGS[at]), "{value}");
    }
}

#[test]
fn stored_options_count_only_when_each_is_one() {
    let option = json!({
        "providerKey": "mtgjson", "queryKind": "sets", "value": "LEA", "label": "Alpha",
        "description": null, "parentValue": "mtg", "imageUrl": null, "aliases": [],
        "metadata": { "setCode": "LEA" },
    });
    let read = options::listed(std::slice::from_ref(&option)).unwrap();
    assert_eq!(
        read,
        [Listed {
            parent_value: Some("mtg".into()),
            ..listed("LEA", "Alpha", json!({ "setCode": "LEA" }))
        }]
    );
    for (name, value) in [
        ("providerKey", json!(null)),
        ("queryKind", json!(1)),
        ("value", json!(1)),
        ("label", json!(null)),
        ("description", json!(1)),
        ("parentValue", json!(1)),
        ("imageUrl", json!([])),
        ("aliases", json!(null)),
        ("metadata", json!([])),
    ] {
        let mut wrong = option.clone();
        wrong[name] = value;
        assert_eq!(options::listed(&[option.clone(), wrong]), None, "{name}");
    }
    // A refresh takes 25 pages of 50.
    let many = vec![option; 1_251];
    assert_eq!(options::listed(&many).unwrap().len(), 1_250);
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The one section of a source from a declaration up to a later one.
fn section<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let start = source.find(from).unwrap();
    let length = source[start..].find(to).unwrap();
    &source[start..start + length]
}

/// What this port copies in Rust. A change to any of it fails here until the port has
/// been looked at again. `../provider-scope-refresh-native-parity.test.ts` holds what the
/// incumbent makes of each provider's answers.
#[test]
fn the_incumbent_s_code_is_the_code_this_port_follows() {
    let runtime = include_str!("../../runtime.ts");
    let contract = include_str!("../../../../scope-registry/domain/contract.ts");
    let sections = [
        (
            "a provider's refresh",
            section(
                runtime,
                "  async function writeObservations(input: {",
                "\n  return {\n",
            ),
        ),
        (
            "the providers due",
            section(
                runtime,
                "    async processScheduledRefresh(input) {",
                "    async runProviderRefreshNow(input) {",
            ),
        ),
        (
            "a provider refreshed now",
            section(
                runtime,
                "    async runProviderRefreshNow(input) {",
                "    listRefreshSchedules: async",
            ),
        ),
        (
            "a target's options",
            section(
                runtime,
                "async function collectTargetOptions(",
                "function extensionSetNameTarget(",
            ),
        ),
        (
            "what is proposed of them",
            &runtime[runtime
                .find("async function proposeMappingsForTarget(")
                .unwrap()..],
        ),
        ("the targets", include_str!("../../discovery-targets.ts")),
        (
            "the cadences",
            include_str!("../../provider-refresh-cadence.ts"),
        ),
        (
            "schedules and observations",
            include_str!("../../refresh-schedule-store.ts"),
        ),
        (
            "the matches",
            include_str!("../../scope-observation-matcher.ts"),
        ),
        (
            "proposed scope records",
            include_str!("../../scope-record-proposal-store.ts"),
        ),
        (
            "a mapping",
            include_str!("../../../../provider-scope-mapping/domain/mapping.ts"),
        ),
        (
            "a mapping's decisions",
            include_str!("../../../../provider-scope-mapping/domain/domain.ts"),
        ),
        (
            "product domains",
            section(
                contract,
                "export const catalogScopeProductDomains =",
                "export const representativeCatalogScopeRecordFixtures:",
            ),
        ),
        (
            "a product domain's names",
            section(
                contract,
                "export function normalizeCatalogScopeProductDomain(",
                "export function catalogScopeRecordKindForReferenceTypeKey(",
            ),
        ),
        (
            "the stops",
            section(
                CONTROLS,
                "function buildCatalogIntegrationRolloutControlSnapshot(",
                "function modeControl(",
            ),
        ),
        (
            "a stop's settings",
            section(
                CONTROLS,
                "function scopeMatches(",
                "function catalogIntegrationProviderKeySet(",
            ),
        ),
        (
            "kept options",
            include_str!(
                "../../../../source-observations/api/providers/provider-option-query-cache.ts"
            ),
        ),
        (
            "the options of a record",
            include_str!(
                "../../../../source-observations/api/providers/provider-option-query-resolver.ts"
            ),
        ),
        (
            "what a question counts as",
            section(
                include_str!(
                    "../../../../source-observations/api/providers/provider-option-queries.ts"
                ),
                "      cacheStatus: page.cache.status,",
                "\n}\n",
            ),
        ),
        (
            "its labels",
            section(
                include_str!("../../../../../../../infrastructure/observability/index.ts"),
                "export function catalogIntegrationOptionQueryAttributes(",
                "\n}\n",
            ),
        ),
    ];
    let pins = sections.map(|(name, text)| (name, text.len(), fnv(text)));
    assert_eq!(
        pins,
        [
            ("a provider's refresh", 6772, 0xdf18_61e5_4dde_fc67),
            ("the providers due", 1458, 0xae3a_be52_95a3_685c),
            ("a provider refreshed now", 1089, 0x64e1_7a60_4d83_6356),
            ("a target's options", 4462, 0xfb51_a9bf_3b5d_93ef),
            ("what is proposed of them", 957, 0x263e_3b9a_b7a9_1c9e),
            ("the targets", 5040, 0x35b9_ac6e_45e8_90fd),
            ("the cadences", 3887, 0x0509_4c0a_2832_2b6e),
            ("schedules and observations", 17053, 0xd7a3_e465_0a48_b1bb),
            ("the matches", 25753, 0xe92a_5420_0ad4_d32d),
            ("proposed scope records", 9781, 0x0db4_0dd6_2daf_3b3e),
            ("a mapping", 8574, 0x5270_6b91_824b_aed5),
            ("a mapping's decisions", 16558, 0x2336_4c3b_1a2e_151c),
            ("product domains", 4616, 0xf04c_3be8_5d50_82ca),
            ("a product domain's names", 388, 0x490d_0221_5560_7258),
            ("the stops", 5356, 0x0bef_a77b_1076_4b74),
            ("a stop's settings", 3933, 0x441a_0413_f067_37ef),
            ("kept options", 15955, 0x1f83_7c67_43c2_428a),
            ("the options of a record", 18466, 0x29d6_9b0e_8db5_c092),
            ("what a question counts as", 544, 0x290d_c58d_818d_595c),
            ("its labels", 501, 0xbbd7_c6a2_f28c_b1e2),
        ]
    );
}

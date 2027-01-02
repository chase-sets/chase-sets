//! The card a row names. The values are what the incumbent's own functions make of the
//! same text.
use super::unchanged;
use crate::{
    selection::{Choice, Schema},
    slab::{Slab, company},
};
use serde_json::json;

const COMPANIES: &str = include_str!("../../../../../inventory-items/domain/grading-company.ts");
const STATED: &str =
    include_str!("../../../../../inventory-items/integrations/catalog/stated-certificate.ts");
const SLABS: &str = include_str!("../../../../domain/ebay-import-conflicts.ts");

/// As the pins of the rules that make a batch.
#[test]
fn the_rules_are_the_incumbent_text() {
    unchanged(&[
        (COMPANIES, "", "", 0xb17d_ae2c_3934_cfad),
        (STATED, "", "", 0x64c8_2bee_ce0e_be59),
        (
            SLABS,
            "export function rowSlab(",
            "\n}\n",
            0x08fc_0157_3ee4_d171,
        ),
    ]);
}

#[test]
fn a_grading_company_has_one_name() {
    for (name, key) in [
        ("psa", "PSA"),
        (" Professional  Sports Authenticator ", "PSA"),
        ("Beckett (BGS)", "BGS"),
        ("BGS/Beckett", "BGS"),
        ("Beckett Grading Services", "BGS"),
        ("BGS / Beckett", "BGS / BECKETT"),
        ("CGC Cards", "CGC"),
        ("Certified Guaranty Company (CGC)", "CGC"),
        ("\u{ff30}\u{ff33}\u{ff21}", "PSA"),
        ("PSA (old)", "PSA (OLD)"),
        ("PSA(CGC)", "CGC"),
        ("(psa)", "PSA"),
        ("Tag\u{a0}Grading", "TAG"),
        ("ACE GRADING LTD (ACE)", "ACE"),
        ("AGS", "AGS"),
        ("Revolution Card Grading (RCG)", "RCG"),
        ("Revolution Card Grading", "RCG"),
        ("Beckett Collectors Club Grading (BCCG)", "BCCG"),
        ("Beckett Collectors Club Grading", "BCCG"),
        ("Automated Grading Systems", "AGS"),
        ("Slabs (AGS)", "AGS"),
        ("Forensic Card Grading", "FCG"),
        ("Slabs (FCG)", "FCG"),
        ("straße", "STRASSE"),
        (" ", ""),
    ] {
        assert_eq!(company(name), key, "{name}");
    }
}

#[test]
fn a_row_names_a_card_by_its_grader_and_number() {
    let of = |company: &str, number: &str| {
        Slab::of(&json!({ "ebayGrader": company, "ebayCertificate": number }))
    };
    for (company, number, kept) in [
        ("PSA", "1001", "PSA 1001"),
        ("psa", " #\u{ff10}\u{ff10} 12ab ", "PSA 0012AB"),
        ("PSA", "0-0", "PSA 0-0"),
        ("PSA", "A-1", "PSA A-1"),
        ("PSA", "\u{2460}", "PSA 1"),
        ("CGC Cards", "12\u{2009}3", "CGC 123"),
    ] {
        let slab = of(company, number).unwrap();
        assert_eq!(format!("{} {}", slab.company, slab.number), kept);
    }
    for (company, number) in [
        ("PSA", "##1"),
        ("PSA", "000"),
        ("PSA", "N/A"),
        ("PSA", "ABC"),
        ("PSA", "1_2"),
        ("PSA", "\u{661}\u{662}"),
        ("PSA", "é1"),
        ("PSA", ""),
        ("", "1001"),
        (" ", "1001"),
    ] {
        assert_eq!(of(company, number), None, "{company} {number}");
    }
    assert_eq!(Slab::of(&json!({ "namesOneCard": "true" })), None);
}

#[test]
fn an_item_takes_the_number_its_own_grader_gave() {
    let option = |id: &str, label: &str| json!({ "optionId": id, "code": id, "label": label });
    let dimension = |id: &str, name: &str, options| {
        json!({
            "dimensionId": id, "dimensionName": name, "required": false, "appliesWhen": [],
            "allowedOptions": options,
        })
    };
    let schema = Schema::read(&json!({
        "canonicalDimensionOrder": [
            { "dimensionId": "form" }, { "dimensionId": "company" }, { "dimensionId": "grade" },
        ],
        "dimensions": [
            dimension("form", "Form", json!([option("raw", "Raw"), option("graded", "Graded")])),
            dimension("company", "Grading Company", json!([option("cgc", "CGC Cards")])),
            dimension("grade", "Grade", json!([option("ten", "10")])),
        ],
    }))
    .unwrap();
    let choices = |of: &[(&str, &str)]| {
        let choice = |(dimension, option): &(&str, &str)| Choice {
            dimension: (*dimension).into(),
            option: (*option).into(),
        };
        of.iter().map(choice).collect::<Vec<_>>()
    };
    let graded = choices(&[("form", "graded"), ("company", "cgc"), ("grade", "ten")]);
    let slab = |company: &str| Slab {
        company: company.into(),
        number: "1001".into(),
    };
    let own = slab("CGC");
    assert_eq!(own.stated(Some(&schema), &graded), Some("1001"));
    assert_eq!(slab("PSA").stated(Some(&schema), &graded), None);
    assert_eq!(own.stated(None, &graded), None);
    for other in [&[][..], &[("form", "raw")], &[("form", "graded")]] {
        assert_eq!(
            own.stated(Some(&schema), &choices(other)),
            None,
            "{other:?}"
        );
    }
}

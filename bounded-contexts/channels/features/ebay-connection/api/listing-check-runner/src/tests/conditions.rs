use super::IDS_TS;
use crate::condition::{
    Condition, certificate, identifying, key, of, title_names_grader, unnamed_grader,
};

/// The options Catalog offers whose ids start with `prefix`.
fn offered(prefix: &str) -> Vec<&'static str> {
    let texts = IDS_TS.split('"').skip(1).step_by(2);
    texts.filter(|text| text.starts_with(prefix)).collect()
}

fn options(chosen: &[(&str, &str)]) -> Vec<(String, String)> {
    let pairs = chosen.iter();
    pairs
        .map(|(id, option)| ((*id).into(), (*option).into()))
        .collect()
}

fn raw(condition: &str) -> Vec<(String, String)> {
    options(&[
        ("dim_seed_form", "chc_seed_form_raw"),
        ("dim_seed_condition", condition),
    ])
}

fn slab(company: &str, grade: &str) -> Vec<(String, String)> {
    options(&[
        ("dim_seed_form", "chc_seed_form_graded"),
        ("dim_seed_grading_company", company),
        ("dim_seed_grade", grade),
    ])
}

#[test]
fn raw_cards_are_on_the_four_steps_ebay_has() {
    let steps = [
        ("chc_seed_condition_pristine", "400010"),
        ("chc_seed_condition_mint", "400010"),
        ("chc_seed_condition_near_mint", "400010"),
        ("chc_seed_condition_excellent", "400015"),
        ("chc_seed_condition_good", "400016"),
        ("chc_seed_condition_poor", "400017"),
        ("chc_seed_condition_damaged", "400017"),
    ];
    assert_eq!(
        offered("chc_seed_condition_"),
        steps.map(|(option, _)| option)
    );
    for (option, step) in steps {
        let condition = Condition {
            condition: "USED_VERY_GOOD".into(),
            descriptors: options(&[("40001", step)]),
        };
        assert_eq!(of(&raw(option), false), Some(condition), "{option}");
    }
}

#[test]
fn every_grader_and_grade_of_the_catalog_has_a_descriptor() {
    let companies = offered("chc_seed_grading_company_");
    let grades = offered("chc_seed_grade_");
    assert_eq!((companies.len(), grades.len()), (10, 34));
    for company in companies {
        for grade in &grades {
            let known = of(&slab(company, grade), true).unwrap();
            assert_eq!(known.condition, "LIKE_NEW");
            let [(grader, _), (awarded, _)] = known.descriptors.as_slice() else {
                panic!("{company} {grade}");
            };
            assert_eq!([grader, awarded], ["27501", "27502"]);
        }
    }
    let known = of(
        &slab("chc_seed_grading_company_psa", "chc_seed_grade_gem_mint_10"),
        true,
    );
    assert_eq!(
        known.unwrap().descriptors,
        options(&[("27501", "275010"), ("27502", "275020")])
    );
}

#[test]
fn a_company_ebay_has_no_name_for_is_another_one() {
    let described = |company: &str| {
        let company = format!("chc_seed_grading_company_{company}");
        let options = slab(&company, "chc_seed_grade_7_5");
        (
            of(&options, true).unwrap().descriptors,
            unnamed_grader(&options),
        )
    };
    for (company, grader) in [("rcg", "2750117"), ("bccg", "275011")] {
        let stated = options(&[("27501", grader), ("27502", "275025")]);
        assert_eq!(described(company), (stated, None), "{company}");
    }
    for company in ["ags", "fcg"] {
        let (stated, unnamed) = described(company);
        assert_eq!(stated[0], ("27501".into(), "2750123".into()));
        assert_eq!(
            unnamed,
            Some(format!("chc_seed_grading_company_{company}").as_str())
        );
    }
    assert_eq!(unnamed_grader(&raw("chc_seed_condition_mint")), None);
}

#[test]
fn a_title_names_a_company_only_where_it_is_the_only_one() {
    let named = |title: &str| {
        let of = |company: &str| {
            title_names_grader(Some(title), &format!("chc_seed_grading_company_{company}"))
        };
        [of("ags"), of("fcg")]
    };
    for title in [
        "Dragonite AGS 9",
        "Dragonite ags9 holo",
        "AGS-9",
        "x (Automated Grading Systems)",
        // As a pattern without regard to case has it, a long s is an s.
        "ag\u{17f} 9",
        "bags AGS 9",
    ] {
        assert_eq!(named(title), [true, false], "{title}");
    }
    for title in ["FCG-9 Dragonite", "Dragonite Forensic Card Grading 9"] {
        assert_eq!(named(title), [false, true], "{title}");
    }
    for title in [
        "Dragonite 9",
        "Dragonite bags 9",
        "Dragonite AGSX 9",
        "Dragonite 9AGS",
        "Dragonite AGS FCG 9",
        "",
    ] {
        assert_eq!(named(title), [false, false], "{title}");
    }
    assert!(!title_names_grader(None, "chc_seed_grading_company_ags"));
    assert!(!title_names_grader(
        Some("PSA 9"),
        "chc_seed_grading_company_psa"
    ));
}

#[test]
fn nothing_to_choose_is_new_and_nothing_unknown_is_claimed() {
    let new = Condition {
        condition: "NEW".into(),
        descriptors: Vec::new(),
    };
    assert_eq!(of(&[], false), Some(new));
    let psa = "chc_seed_grading_company_psa";
    assert_eq!(of(&raw("another-scale"), false), None);
    assert_eq!(of(&raw("chc_seed_condition_near_mint"), true), None);
    assert_eq!(of(&slab(psa, "another-grade"), true), None);
    assert_eq!(of(&slab(psa, "chc_seed_grade_mint_9"), false), None);
}

#[test]
fn the_order_of_descriptors_makes_no_difference() {
    let known = of(
        &slab("chc_seed_grading_company_bgs", "chc_seed_grade_mint_95"),
        true,
    );
    let Condition {
        condition,
        mut descriptors,
    } = known.unwrap();
    let own = key(&condition, &descriptors);
    assert_eq!(own, r#"["LIKE_NEW",["27501","275013"],["27502","275021"]]"#);
    descriptors.reverse();
    assert_eq!(key(&condition, &descriptors), own);
    assert_eq!(key("NEW", &[]), "NEW");
}

#[test]
fn a_certificate_is_read_however_it_was_typed() {
    for (typed, read) in [
        (Some(" #00 12-ab "), Some("0012-AB")),
        // Full-width digits, as some keyboards type them.
        (Some("\u{ff11}\u{ff12}"), Some("12")),
        (Some("#"), None),
        (None, None),
    ] {
        assert_eq!(certificate(typed).as_deref(), read, "{typed:?}");
    }
    assert_eq!(identifying(Some("0012")), Some("0012"));
    for placeholder in [None, Some("N/A"), Some("000")] {
        assert_eq!(identifying(placeholder), None);
    }
}

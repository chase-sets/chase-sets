use crate::{
    editions::{
        LISTED, Printed, YUGIOH_CARD, names_only_edition, proves_only_edition, single_edition,
    },
    resolution::{
        Form, PRINTING_CONFIRMATION, Resolution, Statement, Target, is_same_printing, resolve,
    },
    selection::{Choice, Schema, choices_json, read_choices},
    vocabulary::{
        CONDITIONS, Facts, LANGUAGE_CODES, LANGUAGES, PRINTINGS, SHARED_PRINTINGS, SPECIAL_PRINT,
        Synonym, VARIANTS, YUGIOH_PRINTINGS, language_code, proven_printings, shared_printing,
    },
};
use serde_json::{Value, json};
use std::collections::HashSet;

const VOCABULARY_TS: &str = include_str!(
    "../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);
const FACTS_TS: &str =
    include_str!("../../../../../../../contracts/tcgplayer-market-observations/sku-facts.ts");

/// The text after `from`, up to `to`.
fn between<'a>(text: &'a str, from: &str, to: &str) -> &'a str {
    let (_, text) = text.split_once(from).unwrap_or_else(|| panic!("{from}"));
    text.split_once(to).unwrap_or_else(|| panic!("{to}")).0
}

/// Every quoted text, in order.
fn quoted(text: &str) -> Vec<&str> {
    text.split('"').skip(1).step_by(2).collect()
}

/// The entries of one of the vocabulary's lists: its key, then its names.
fn entries(list: &str) -> Vec<Vec<&'static str>> {
    let list = between(VOCABULARY_TS, &format!("export const {list} = ["), "\n]");
    list.lines()
        .map(quoted)
        .filter(|line| !line.is_empty())
        .collect()
}

fn listed(lists: &[Synonym]) -> Vec<Vec<&'static str>> {
    let entry = |(key, names): &Synonym| [&[*key][..], names].concat();
    lists.iter().map(entry).collect()
}

#[test]
fn its_vocabulary_is_the_one_catalog_and_inventory_share() {
    assert_eq!(listed(CONDITIONS), entries("tcgplayerConditionSynonyms"));
    assert_eq!(listed(LANGUAGES), entries("tcgplayerLanguageSynonyms"));
    assert_eq!(listed(VARIANTS), entries("catalogCardVariantPrintings"));
    let (prefix, printings) = SPECIAL_PRINT;
    let keys = between(VOCABULARY_TS, "const specialPrintPrintingKeys = [", "]");
    assert_eq!(quoted(keys), printings);
    assert!(VOCABULARY_TS.contains(&format!(
        "catalogSpecialPrintCardVariantPrefix = \"{prefix}\";"
    )));
    assert_eq!(
        proven_printings(Some("Special Print - Snowflake Stamp")),
        Some(printings)
    );
    assert_eq!(
        listed(YUGIOH_PRINTINGS),
        entries("tcgplayerYugiohPrintingSynonyms")
    );
    assert_eq!(
        listed(SHARED_PRINTINGS),
        entries("tcgplayerSharedPrintings")
    );
    assert!(VOCABULARY_TS.contains("return `product:${productId}:${printing}`;"));
    let any = between(
        VOCABULARY_TS,
        "export const tcgplayerAnyPrintingSynonyms: readonly TcgplayerOptionSynonym[] = Object.freeze([",
        "]);",
    );
    let every: Vec<_> = any
        .split(',')
        .filter_map(|list| list.trim().strip_prefix("..."))
        .flat_map(entries)
        .collect();
    assert_eq!(listed(PRINTINGS), every);
    let codes = between(
        FACTS_TS,
        "tcgplayerLanguageCodes: Readonly<Record<string, string>> = Object.freeze({",
        "});",
    );
    let codes: Vec<_> = codes
        .lines()
        .filter_map(|line| line.trim().trim_end_matches(',').split_once(": "))
        .map(|(name, code)| (name.trim_matches('"'), code.trim_matches('"')))
        .collect();
    assert_eq!(LANGUAGE_CODES, codes);
}

#[test]
fn a_printing_that_can_share_a_product_ends_its_key() {
    for (printing, ending) in [
        ("Holofoil", Some("foil")),
        ("Cold Foil", Some("foil")),
        ("Unlimited Holofoil", Some("foil")),
        ("1st Edition", Some("1st-edition")),
        ("First Edition Holofoil", Some("1st-edition")),
        ("Reverse Holo", Some("reverse-holofoil")),
        ("Normal", None),
        ("Unlimited", None),
        ("Surge Foil", None),
    ] {
        assert_eq!(shared_printing(printing), ending, "{printing}");
    }
}

fn dimension(id: &str, name: &str, codes: &[&str]) -> Value {
    let options: Vec<_> = codes
        .iter()
        .map(|code| json!({ "optionId": format!("opt_{code}"), "code": code, "label": code }))
        .collect();
    json!({ "dimensionId": id, "dimensionName": name, "required": true, "appliesWhen": [], "allowedOptions": options })
}

fn schema(dimensions: &[Value]) -> Option<Schema> {
    let order: Vec<_> = dimensions
        .iter()
        .map(|of| json!({ "dimensionId": of["dimensionId"], "dimensionName": of["dimensionName"] }))
        .collect();
    let stored = json!({ "canonicalDimensionOrder": order, "dimensions": dimensions });
    Schema::read(Some(&stored)).expect("a schema")
}

fn condition() -> Value {
    dimension(
        "dim_condition",
        "Condition",
        &["near-mint", "excellent", "good"],
    )
}
fn printing() -> Value {
    dimension("dim_printing", "Printing", &["normal", "holofoil"])
}

/// Catalog's seeded card: Form, then Condition for raw cards or a grade for slabs.
fn card(forms: &[&str]) -> Option<Schema> {
    let mut condition = condition();
    condition["appliesWhen"] = json!([{ "dimensionId": "dim_form", "optionIds": ["opt_raw"] }]);
    let mut grade = dimension("dim_grade", "Grade", &["gem-mint-10"]);
    grade["appliesWhen"] = json!([{ "dimensionId": "dim_form", "optionIds": ["opt_graded"] }]);
    schema(&[dimension("dim_form", "Form", forms), condition, grade])
}

fn target(schema: Option<Schema>) -> Target {
    Target {
        item: "cat_eevee".into(),
        active: true,
        language: "en".into(),
        schema,
        exact: None,
        product_item: Some("cat_eevee".into()),
        variant: None,
        number: None,
        blueprint: None,
        holds_other_printing: false,
    }
}

fn facts(condition: &str, printing: &str, language: &str) -> Facts {
    let facts = json!({
        "skuId": "7001001", "productId": "610001", "condition": condition, "printing": printing, "language": language,
    });
    Facts::read(&facts).expect("facts")
}

fn choices(pairs: &[(&str, &str)]) -> Vec<Choice> {
    let choice = |(dimension, option): &(&str, &str)| Choice {
        dimension: format!("dim_{dimension}"),
        option: format!("opt_{option}"),
    };
    pairs.iter().map(choice).collect()
}

fn raw(assertion: &str) -> Form {
    Form {
        raw: Some(Statement {
            assertion: assertion.into(),
            asserted_at: "2026-12-14T18:00:00.000Z".into(),
        }),
        may_be_slab: false,
    }
}

/// A resolution in short: the Product, what is asked, or why it is held out.
fn short(resolution: Resolution) -> String {
    match resolution {
        Resolution::Matched { product, .. } => product.id,
        Resolution::NeedsYou {
            question,
            dimension,
            options,
            raw,
            ..
        } => {
            let raw = raw.map_or(String::new(), |raw| format!(" or {}", raw.id));
            format!("{question} {dimension} {}{raw}", options.join(","))
        }
        Resolution::Excluded(reason) => reason.into(),
    }
}

fn short_of(facts: &Facts, target: &Target, form: &Form) -> String {
    short(resolve(facts, Some(target), &[], form, None))
}

#[test]
fn facts_are_a_closed_record_of_plain_values() {
    let stored = json!({
        "skuId": "7", "productId": "6", "condition": "Near Mint", "printing": "Normal", "language": "English",
    });
    assert!(Facts::read(&stored).is_some());
    for (key, value) in [
        ("skuId", json!(7)),
        ("skuId", json!("07")),
        ("productId", json!("12345678901234567")),
        ("condition", json!(" Near Mint")),
        ("printing", json!("")),
        ("language", json!("a\tb")),
        ("language", json!("x".repeat(65))),
        ("extra", json!("more")),
    ] {
        let mut changed = stored.clone();
        changed[key] = value;
        assert!(Facts::read(&changed).is_none(), "{changed}");
    }
    assert!(Facts::read(&json!(null)).is_none());
}

#[test]
fn it_maps_the_facts_onto_the_items_options() {
    let both = target(schema(&[condition(), printing()]));
    let none = Form::default();
    let near = facts("Near Mint", "Holofoil", "English");
    let Resolution::Matched {
        product,
        evidence,
        settled_by_card: false,
    } = resolve(&near, Some(&both), &[], &none, None)
    else {
        panic!("not matched");
    };
    assert_eq!(
        product.id,
        "cat_eevee::dim_condition:opt_near-mint|dim_printing:opt_holofoil"
    );
    assert_eq!(
        product.choices,
        choices(&[("condition", "near-mint"), ("printing", "holofoil")])
    );
    assert_eq!(evidence, None);
    for (condition, printing, language, expected) in [
        (
            "LP",
            "Holo",
            "EN",
            "cat_eevee::dim_condition:opt_excellent|dim_printing:opt_holofoil",
        ),
        ("Damaged", "Normal", "English", "condition-not-in-catalog"),
        (
            "Near Mint",
            "Surge Foil",
            "English",
            "printing-not-in-catalog",
        ),
        ("Near Mint", "Normal", "Japanese", "language-not-in-catalog"),
        (
            "Near Mint",
            "Normal",
            "Phyrexian",
            "language-not-in-catalog",
        ),
    ] {
        assert_eq!(
            short_of(&facts(condition, printing, language), &both, &none),
            expected
        );
    }
    assert_eq!(language_code(" Chinese (S) "), Some("zh-hans"));

    let mut inactive = both.clone();
    inactive.active = false;
    assert_eq!(short_of(&near, &inactive, &none), "not-in-catalog");
    assert_eq!(
        short(resolve(&near, None, &[], &none, None)),
        "not-in-catalog"
    );
    // Two options the printing may mean, and one the facts do not reach.
    let holo = dimension("dim_printing", "Printing", &["normal", "holofoil", "foil"]);
    let asked = target(schema(&[condition(), holo]));
    assert_eq!(
        short_of(&near, &asked, &none),
        "choose-printing dim_printing opt_holofoil,opt_foil"
    );
    let edition = dimension("dim_edition", "Edition", &["first", "unlimited"]);
    let details = target(schema(&[condition(), printing(), edition]));
    assert_eq!(
        short_of(&near, &details, &none),
        "choose-details dim_edition opt_first,opt_unlimited"
    );
    // A sealed product has nothing to choose, and only a neutral printing fits it.
    let sealed = target(None);
    assert_eq!(
        short_of(&facts("Sealed", "Normal", "English"), &sealed, &none),
        "cat_eevee::"
    );
    assert_eq!(
        short_of(&facts("Sealed", "Holofoil", "English"), &sealed, &none),
        "printing-not-in-catalog"
    );
    assert_eq!(short_of(&near, &sealed, &none), "condition-not-in-catalog");
}

/// `of` with one option applying only with one of another dimension.
fn only(mut of: Value, option: &str, (dimension, wanted): (&str, &str)) -> Value {
    let options = of["allowedOptions"].as_array_mut().expect("options");
    let option = options
        .iter_mut()
        .find(|of| of["code"] == option)
        .expect("option");
    option["appliesWhen"] = json!([
        { "dimensionId": format!("dim_{dimension}"), "optionIds": [format!("opt_{wanted}")] }
    ]);
    of
}

#[test]
fn an_option_is_asked_for_or_matched_only_where_it_applies() {
    let near = facts("Near Mint", "Holofoil", "English");
    let edition = || dimension("dim_edition", "Edition", &["first", "unlimited"]);
    let first = |when| only(edition(), "first", when);
    let holofoil = |when| only(printing(), "holofoil", when);
    for (dimensions, expected) in [
        (
            vec![condition(), printing(), first(("printing", "normal"))],
            "choose-details dim_edition opt_unlimited",
        ),
        (
            vec![condition(), printing(), first(("printing", "holofoil"))],
            "choose-details dim_edition opt_first,opt_unlimited",
        ),
        (
            vec![condition(), holofoil(("condition", "near-mint"))],
            "cat_eevee::dim_condition:opt_near-mint|dim_printing:opt_holofoil",
        ),
        (
            vec![condition(), holofoil(("condition", "good"))],
            "printing-not-in-catalog",
        ),
        // The dimension it waits on is still to be chosen.
        (
            vec![condition(), holofoil(("edition", "first")), edition()],
            "choose-details dim_edition opt_first,opt_unlimited",
        ),
        // The item has no such dimension, and nothing else to choose.
        (
            vec![
                condition(),
                printing(),
                only(
                    dimension("dim_edition", "Edition", &["first"]),
                    "first",
                    ("gone", "x"),
                ),
            ],
            "not-in-catalog",
        ),
    ] {
        let item = target(schema(&dimensions));
        assert_eq!(short_of(&near, &item, &Form::default()), expected);
    }
}

#[test]
fn an_exact_reference_stands_only_where_the_facts_agree() {
    let near = facts("Near Mint", "Holofoil", "English");
    let edition = dimension("dim_edition", "Edition", &["first", "unlimited"]);
    let with = |exact: &[(&str, &str)], item: Option<&str>| Target {
        exact: Some(choices(exact)),
        product_item: item.map(str::to_owned),
        ..target(schema(&[condition(), printing(), edition.clone()]))
    };
    let agreeing = [
        ("condition", "near-mint"),
        ("printing", "holofoil"),
        ("edition", "first"),
    ];
    let matched =
        "cat_eevee::dim_condition:opt_near-mint|dim_printing:opt_holofoil|dim_edition:opt_first";
    for (exact, item, expected) in [
        (&agreeing[..], Some("cat_eevee"), matched),
        (&agreeing[..], None, matched),
        (
            &agreeing[..],
            Some("cat_flareon"),
            "catalog-reference-conflict",
        ),
        (
            &[("printing", "normal")][..],
            None,
            "catalog-reference-conflict",
        ),
        (
            &[("edition", "gone")][..],
            None,
            "choose-details dim_edition opt_first,opt_unlimited",
        ),
    ] {
        assert_eq!(
            short_of(&near, &with(exact, item), &Form::default()),
            expected
        );
    }
    let stored = json!([{ "dimensionId": "dim_edition", "optionId": "opt_first" }]);
    let read = read_choices(&stored).expect("choices");
    assert_eq!(choices_json(&read), stored);
}

#[test]
fn a_dimension_of_two_kinds_keeps_the_option_chosen_last() {
    let mut both = dimension("condition", "Printing", &["near-mint", "normal"]);
    both["required"] = json!(false);
    let edition = dimension("dim_edition", "Edition", &["first"]);
    let card = target(schema(&[both, edition]));
    let near = facts("Near Mint", "Normal", "English");
    let Resolution::NeedsYou {
        question, selected, ..
    } = resolve(&near, Some(&card), &[], &Form::default(), None)
    else {
        panic!("not asked");
    };
    assert_eq!(question, "choose-details");
    assert_eq!(
        choices_json(&selected),
        json!([{ "dimensionId": "condition", "optionId": "opt_normal" }])
    );
}

#[test]
fn a_raw_card_needs_the_sellers_word() {
    // Said of every listing, it outweighs a graded copy in stock.
    let is_of_all = |assertion| raw(assertion).raw.is_some_and(|said| said.is_of_all());
    assert!(is_of_all("all-raw") && !is_of_all("raw-except-marked"));
    let mut slab = target(card(&["raw", "graded"]));
    slab.variant = Some("Standard Set".into());
    let near = facts("NM", "Normal", "English");
    let product = "cat_eevee::dim_form:opt_raw|dim_condition:opt_near-mint|dim_grade:-";
    assert_eq!(
        short_of(&near, &slab, &Form::default()),
        format!("confirm-raw-listings dim_form opt_raw,opt_graded or {product}")
    );
    for assertion in ["all-raw", "raw-except-marked"] {
        let resolved = resolve(&near, Some(&slab), &[], &raw(assertion), None);
        let Resolution::Matched {
            product: of,
            evidence,
            ..
        } = resolved
        else {
            panic!("not matched");
        };
        assert_eq!(of.id, product);
        assert_eq!(
            evidence,
            Some(json!({
                "source": "seller-confirmed-raw", "assertion": assertion, "assertedAt": "2026-12-14T18:00:00.000Z",
                "dimensionId": "dim_form", "optionIds": ["opt_raw", "opt_graded"],
            }))
        );
    }
    let marked = Form {
        may_be_slab: true,
        ..raw("all-raw")
    };
    assert_eq!(
        short_of(&near, &slab, &marked),
        "choose-form dim_form opt_raw,opt_graded"
    );
    let graded = target(card(&["graded"]));
    assert_eq!(
        short_of(
            &near,
            &Target {
                variant: slab.variant.clone(),
                ..graded
            },
            &raw("all-raw")
        ),
        "condition-not-in-catalog"
    );
    assert_eq!(
        short_of(
            &facts("PSA 10", "Normal", "English"),
            &slab,
            &raw("all-raw")
        ),
        "condition-not-in-catalog"
    );
}

#[test]
fn a_seller_answers_where_the_facts_leave_it_open() {
    let near = facts("Near Mint", "Holofoil", "English");
    let answered = |target: &Target, seller: &[(&str, &str)], form: &Form| {
        short(resolve(&near, Some(target), &choices(seller), form, None))
    };
    let none = Form::default();
    let marked = Form {
        may_be_slab: true,
        ..raw("all-raw")
    };

    let mut item = target(card(&["raw", "graded"]));
    item.variant = Some("Premium Parallel Set - Poke Ball".into());
    let of_raw = "cat_eevee::dim_form:opt_raw|dim_condition:opt_near-mint|dim_grade:-";
    for form in [&none, &marked, &raw("all-raw")] {
        assert_eq!(answered(&item, &[("form", "raw")], form), of_raw);
    }
    let slab = [("form", "graded"), ("grade", "gem-mint-10")];
    assert_eq!(
        answered(&item, &slab, &none),
        "cat_eevee::dim_form:opt_graded|dim_condition:-|dim_grade:opt_gem-mint-10"
    );
    assert_eq!(
        answered(&item, &slab[..1], &none),
        "choose-details dim_grade opt_gem-mint-10"
    );
    // An answer that is none of the options is none.
    assert_eq!(
        answered(&item, &[("form", "gone")], &marked),
        "choose-form dim_form opt_raw,opt_graded"
    );
    let resolved = resolve(&near, Some(&item), &choices(&slab), &none, None);
    let Resolution::Matched { evidence, .. } = resolved else {
        panic!("not matched");
    };
    assert_eq!(evidence, Some(json!({ "source": "seller-answer" })));

    let holo = dimension("dim_printing", "Printing", &["normal", "holofoil", "foil"]);
    let edition = dimension("dim_edition", "Edition", &["first", "unlimited"]);
    let asked = target(schema(&[condition(), holo, edition]));
    let both = [("printing", "foil"), ("edition", "first")];
    let product =
        "cat_eevee::dim_condition:opt_near-mint|dim_printing:opt_foil|dim_edition:opt_first";
    assert_eq!(answered(&asked, &both, &none), product);
    // What the facts say stands against an answer.
    let against = [("condition", "good"), both[0], both[1]];
    assert_eq!(answered(&asked, &against, &none), product);
    assert_eq!(
        answered(&asked, &[("printing", "normal")], &none),
        "choose-printing dim_printing opt_holofoil,opt_foil"
    );
    let referenced = |exact: &[(&str, &str)]| Target {
        exact: Some(choices(exact)),
        ..asked.clone()
    };
    assert_eq!(
        answered(&referenced(&[("printing", "holofoil")]), &both, &none),
        "catalog-reference-conflict"
    );
    assert_eq!(
        answered(&referenced(&[("edition", "unlimited")]), &both, &none),
        product.replace("opt_first", "opt_unlimited")
    );

    // A printing nothing proves is confirmed for that printing alone.
    let plain = target(card(&["raw", "graded"]));
    let confirm = |printing: &str| {
        let confirmed = Choice {
            dimension: PRINTING_CONFIRMATION.into(),
            option: format!("printing:{printing}"),
        };
        let raw = raw("all-raw");
        short(resolve(&near, Some(&plain), &[confirmed], &raw, None))
    };
    assert_eq!(confirm("holofoil"), of_raw);
    assert_eq!(
        confirm("normal"),
        format!("choose-printing {PRINTING_CONFIRMATION} printing:holofoil")
    );
}

#[test]
fn a_card_variant_proves_a_printing_or_the_seller_is_asked() {
    let near = |printing: &str| facts("NM", printing, "English");
    let of = |variant: Option<&str>| Target {
        variant: variant.map(str::to_owned),
        ..target(card(&["raw", "graded"]))
    };
    let product = "cat_eevee::dim_form:opt_raw|dim_condition:opt_near-mint|dim_grade:-";
    for (variant, printing, expected) in [
        (Some("Standard Set"), "Standard", product.to_owned()),
        (
            Some("Standard Set"),
            "Holofoil",
            "printing-not-in-catalog".into(),
        ),
        (
            Some("Premium Parallel Set - Poke Ball"),
            "Normal",
            "printing-not-in-catalog".into(),
        ),
        (
            Some("Premium Parallel Set - Poke Ball"),
            "Holofoil",
            product.to_owned(),
        ),
        (
            Some("Premium Parallel Set - Poke Ball"),
            "Reverse Holofoil",
            product.to_owned(),
        ),
        (
            Some("Parallel Set - Energy Foil"),
            "Holofoil",
            "printing-not-in-catalog".into(),
        ),
        (Some("Standard Set"), "Unlimited", product.to_owned()),
        (
            Some("1st Edition"),
            "1st Edition Holofoil",
            product.to_owned(),
        ),
        (
            Some("1st Edition"),
            "Unlimited Holofoil",
            "printing-not-in-catalog".into(),
        ),
        (Some("Etched Foil"), "Foil", product.to_owned()),
        (
            None,
            "Normal",
            format!("choose-printing {PRINTING_CONFIRMATION} printing:normal"),
        ),
        (
            Some("Character"),
            "Reverse Holofoil",
            format!("choose-printing {PRINTING_CONFIRMATION} printing:reverseholofoil"),
        ),
        (
            Some("Character"),
            "Foil Etched",
            "printing-not-in-catalog".into(),
        ),
    ] {
        assert_eq!(
            short_of(&near(printing), &of(variant), &raw("all-raw")),
            expected
        );
    }
}

#[test]
fn a_listing_for_another_card_number_is_another_card() {
    let near = facts("Near Mint", "Holofoil", "English");
    let agree = |listing: Option<&str>, item: Option<&str>| {
        let target = Target {
            number: item.map(str::to_owned),
            ..target(schema(&[condition(), printing()]))
        };
        short(resolve(
            &near,
            Some(&target),
            &[],
            &Form::default(),
            listing,
        )) != "catalog-reference-conflict"
    };
    for (listing, item) in [
        ("025/165", "25"),
        ("25", "025/165"),
        ("TG05/TG30", "TG5"),
        ("LOB-EN001", "LOB-001"),
        ("LOB-001", "LOB-EN001"),
        ("tg05/tg30", "TG5"),
        ("GG05/GG70", "5"),
        ("Promo", "25"),
    ] {
        assert!(agree(Some(listing), Some(item)), "{listing} {item}");
    }
    for (listing, item) in [
        ("026/165", "25"),
        ("4", "40"),
        ("TG05/TG30", "GG05/GG70"),
        ("SWSH050", "SM050"),
        ("LOB-EN001", "MRD-EN001"),
    ] {
        assert!(!agree(Some(listing), Some(item)), "{listing} {item}");
    }
    assert!(agree(None, Some("25")) && agree(Some("025/165"), None));
}

#[test]
fn its_list_of_single_editions_is_the_one_of_the_contracts() {
    const SHARED: &str = include_str!(
        "../../../../../../../contracts/tcgplayer-market-observations/yugioh-single-editions.json"
    );
    assert!(
        LISTED == SHARED,
        "src/yugioh-single-editions.json is no longer the list of contracts/tcgplayer-market-observations: \
         copy that file over this crate's"
    );
    const IDS_TS: &str = include_str!("../../../../../../../contracts/catalog-seed/ids.ts");
    assert!(IDS_TS.contains(&format!("yugiohCardPrint: \"{YUGIOH_CARD}\"")));
    let list: Value = serde_json::from_str(LISTED).expect("a list");
    let editions = list["printedNumbers"].as_object().expect("editions");
    let keys: HashSet<_> = YUGIOH_PRINTINGS.iter().map(|(key, _)| *key).collect();
    let mut numbers = HashSet::new();
    for (edition, prefixes) in editions {
        assert!(keys.contains(edition.as_str()), "{edition}");
        for (prefix, ranges) in prefixes.as_object().expect("prefixes") {
            for range in ranges.as_str().expect("ranges").split(',') {
                let (from, to) = range.split_once('-').unwrap_or((range, range));
                let digits = from.len();
                let end = |of: &str| of.parse::<u32>().expect("digits");
                for number in end(from)..=end(to) {
                    let number = format!("{prefix}{number:0digits$}");
                    assert_eq!(single_edition(&number), Some(edition.as_str()), "{number}");
                    assert!(numbers.insert(number.clone()), "{number} is there twice");
                }
            }
        }
    }
    assert_eq!(numbers.len(), 22_023);
}

/// How the contracts look a number up, which `single_edition` does in the same way.
#[test]
fn a_number_is_looked_up_as_in_the_contracts() {
    const LOOKUP_TS: &str = include_str!(
        "../../../../../../../contracts/tcgplayer-market-observations/yugioh-single-editions.ts"
    );
    const LOOKUP: [&str; 10] = [
        r#"const byEdition = Object.entries(singleEditions.printedNumbers) as readonly ["#,
        r#"YugiohSingleEdition, Readonly<Record<string, string>>, ][]; export function"#,
        r#"yugiohSingleEdition(printedNumber: string): YugiohSingleEdition | null { let start ="#,
        r#"printedNumber.length; while (start > 0 && /[0-9]/.test(printedNumber[start - 1]!)) start"#,
        r#"-= 1; const prefix = printedNumber.slice(0, start); const digits ="#,
        r#"printedNumber.slice(start); if (!digits) return null; const found ="#,
        r#"byEdition.find( ([, prefixes]) => Object.hasOwn(prefixes, prefix) &&"#,
        r#"prefixes[prefix]!.split(",").some((range) => { const [from, to = from] ="#,
        r#"range.split("-") as [string, string?]; return digits.length === from.length && from"#,
        r#"<= digits && digits <= to; }), ); return found ? found[0] : null; }"#,
    ];
    let (_, code) = LOOKUP_TS.split_once("const byEdition").expect("a list");
    let (list, rest) = code.split_once("/**").expect("a comment");
    let (_, function) = rest.split_once("*/").expect("a function");
    let code = format!("const byEdition{list}{function}");
    let code = code.lines().filter(|line| !line.trim().starts_with("//"));
    let code: Vec<_> = code.flat_map(str::split_whitespace).collect();
    assert_eq!(code.join(" "), LOOKUP.join(" "));
}

#[test]
fn only_a_whole_printed_number_names_its_edition() {
    for (number, edition) in [
        ("MP18-EN131", Some("first-edition")),
        ("SDWA-EN041", Some("first-edition")),
        ("DB2-EN227", Some("unlimited")),
        ("MRD-EN041", Some("unlimited")),
        ("CRMS-EN023", None),
        ("SRL-100", None),
        ("MRD-041", None),
        ("MP18-EN999", None),
        ("MP18-EN1", None),
        ("MP18-EN0131", None),
        ("mp18-en131", None),
        (" MP18-EN131", None),
        ("MP18-EN131 ", None),
        ("MP18-EN", None),
        ("131", None),
        ("", None),
    ] {
        assert_eq!(single_edition(number), edition, "{number}");
    }
}

#[test]
fn a_card_printed_in_one_edition_settles_its_printing() {
    let schema = || schema(&[condition()]);
    let print = |number: Option<&str>| Target {
        number: number.map(str::to_owned),
        blueprint: Some(YUGIOH_CARD.into()),
        ..target(schema())
    };
    let of = |target: &Target, printing: &str, listing: Option<&str>| {
        let language = if target.language == "ja" {
            "Japanese"
        } else {
            "English"
        };
        let facts = facts("Near Mint", printing, language);
        short(resolve(
            &facts,
            Some(target),
            &[],
            &Form::default(),
            listing,
        ))
    };
    let product = "cat_eevee::dim_condition:opt_near-mint";
    for (number, printing) in [
        ("MP18-EN131", "1st Edition"),
        ("MP18-EN131", "First Edition"),
        ("SDWA-EN041", "1st Edition"),
        ("DB2-EN227", "Unlimited"),
        ("MRD-EN041", "Unlimited"),
    ] {
        let item = print(Some(number));
        assert_eq!(of(&item, printing, Some(number)), product, "{number}");
    }
    let asks = |item: &Target, printing: &str, listing: Option<&str>| {
        let asked = format!("choose-printing {PRINTING_CONFIRMATION} printing:");
        let told = of(item, printing, listing);
        assert!(told.starts_with(&asked), "{item:?} {listing:?}: {told}");
    };
    // Nor does the card settle it once its seller has another printing of it.
    let other = Target {
        holds_other_printing: true,
        ..print(Some("MP18-EN131"))
    };
    asks(&other, "1st Edition", Some("MP18-EN131"));
    // Another edition than its only one.
    for (number, printing) in [
        ("MP18-EN131", "Unlimited"),
        ("MP18-EN132", "Unlimited"),
        ("DB2-EN227", "1st Edition"),
        ("MP18-EN131", "Normal"),
    ] {
        asks(&print(Some(number)), printing, Some(number));
    }
    // Printed in both, or not on the list.
    for number in [
        "CRMS-EN023",
        "MRD-041",
        "GFTP-EN001",
        "SRL-100",
        "MP18-EN999",
    ] {
        for printing in ["1st Edition", "Unlimited"] {
            asks(&print(Some(number)), printing, Some(number));
        }
    }
    // The listing's number is not the card's own.
    asks(&print(None), "1st Edition", Some("MP18-EN131"));
    asks(&print(Some("MRD-EN041")), "Unlimited", Some("MRD-041"));
    asks(&print(Some("MRD-EN041")), "Unlimited", None);
    // Another game's card, one of no known kind, and another language's.
    for (blueprint, language) in [
        (Some("bpr_seed_pokemon_card_single"), "en"),
        (None, "en"),
        (Some(YUGIOH_CARD), "ja"),
    ] {
        let item = Target {
            blueprint: blueprint.map(str::to_owned),
            language: language.into(),
            ..print(Some("MP18-EN133"))
        };
        asks(&item, "1st Edition", Some("MP18-EN133"));
    }
    // What the seller confirmed of another edition stays.
    let confirmed = [Choice {
        dimension: PRINTING_CONFIRMATION.into(),
        option: "printing:unlimited".into(),
    }];
    let told = resolve(
        &facts("Near Mint", "Unlimited", "English"),
        Some(&print(Some("MP18-EN131"))),
        &confirmed,
        &Form::default(),
        Some("MP18-EN131"),
    );
    assert_eq!(short(told), product);
}

#[test]
fn a_card_that_settles_its_printing_has_no_product_ready_before_its_form_is_known() {
    let item = Target {
        number: Some("MP18-EN131".into()),
        blueprint: Some(YUGIOH_CARD.into()),
        ..target(card(&["raw", "graded"]))
    };
    let of = |item: &Target, form: &Form| {
        let facts = facts("NM", "1st Edition", "English");
        short(resolve(&facts, Some(item), &[], form, Some("MP18-EN131")))
    };
    assert_eq!(
        of(&item, &Form::default()),
        "confirm-raw-listings dim_form opt_raw,opt_graded"
    );
    let product = "cat_eevee::dim_form:opt_raw|dim_condition:opt_near-mint|dim_grade:-";
    assert_eq!(of(&item, &raw("all-raw")), product);
    // One whose variant proves it keeps its Product ready.
    let proven = Target {
        variant: Some("1st Edition".into()),
        number: None,
        ..item
    };
    assert_eq!(
        of(&proven, &Form::default()),
        format!("confirm-raw-listings dim_form opt_raw,opt_graded or {product}")
    );
}

#[test]
fn a_match_says_whether_the_card_alone_settled_its_printing() {
    let print = |variant: Option<&str>| Target {
        variant: variant.map(str::to_owned),
        number: Some("MP18-EN131".into()),
        blueprint: Some(YUGIOH_CARD.into()),
        ..target(card(&["raw", "graded"]))
    };
    let first = facts("NM", "1st Edition", "English");
    let listing = Some("MP18-EN131");
    let settled = |item: &Target| match resolve(&first, Some(item), &[], &raw("all-raw"), listing) {
        Resolution::Matched {
            settled_by_card, ..
        } => Some(settled_by_card),
        _ => None,
    };
    assert_eq!(settled(&print(None)), Some(true));
    assert_eq!(settled(&print(Some("1st Edition"))), Some(false));
    let other = |variant| Target {
        holds_other_printing: true,
        ..print(variant)
    };
    assert_eq!(settled(&other(None)), None);
    assert_eq!(settled(&other(Some("1st Edition"))), Some(false));
    // No listing is settled so that is not taken for one before its card is read.
    for (number, printing, may) in [
        (listing, "1st Edition", true),
        (listing, "First Edition", true),
        (listing, "Unlimited", false),
        (Some("CRMS-EN023"), "1st Edition", false),
        (None, "1st Edition", false),
    ] {
        assert_eq!(
            names_only_edition(number, printing),
            may,
            "{number:?} {printing}"
        );
    }
}

#[test]
fn an_edition_is_one_printing_under_all_its_names() {
    for (one, other, is_same) in [
        ("1st Edition", "First Edition", true),
        ("1st", "1st edition", true),
        ("Unlimited", "Unlimited Edition", true),
        ("Limited", "Limited Edition", true),
        ("1st Edition", "Unlimited", false),
        ("Limited", "Unlimited", false),
        ("1st Edition", "1st Edition Holofoil", false),
        ("Cold Foil", "cold-foil", true),
        ("Cold Foil", "Foil", false),
        // Names of one printing in another game are compared as they are written.
        ("Holofoil", "Holo", false),
    ] {
        assert_eq!(is_same_printing(one, other), is_same, "{one} {other}");
        assert_eq!(is_same_printing(other, one), is_same, "{other} {one}");
    }
}

#[test]
fn a_printing_means_its_edition_under_the_games_own_names_alone() {
    let card = Printed {
        blueprint: Some(YUGIOH_CARD),
        language: "en",
        number: Some("MP18-EN131"),
    };
    for (printing, proves) in [
        ("1st Edition", true),
        ("first edition", true),
        ("1st", true),
        ("1st Edition Holofoil", false),
        ("Unlimited", false),
        ("Limited", false),
        ("Normal", false),
    ] {
        assert_eq!(
            proves_only_edition(card, Some("MP18-EN131"), printing),
            proves,
            "{printing}"
        );
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::{links::*, postgres::*};

    const RUNTIME_TS: &str = include_str!("../../runtime.ts");
    const STORE_TS: &str = include_str!("../../../read-model/store.ts");
    const JOBS_TS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");

    /// Text without its line breaks and indentation.
    fn flat(text: &str) -> String {
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    #[test]
    fn it_takes_the_incumbent_batch_lease_and_name() {
        let schedule = &ChannelSkuRematch::SCHEDULE;
        assert!(schedule.valid());
        assert!(JOBS_TS.contains(&format!("workflowName: \"{}\",", schedule.name)));
        assert!(RUNTIME_TS.contains(&format!("const REMATCH_BATCH = {BATCH};")));
        assert!(RUNTIME_TS.contains("const REMATCH_LEASE_SECONDS = 600;"));
        assert!(CLAIM.contains("interval '600 seconds'"));
        assert!(schedule.pass_timeout > MATCHING);
    }

    #[test]
    fn its_statements_choose_the_incumbents_rows() {
        let store = flat(STORE_TS);
        for (native, incumbent) in [
            (
                CLAIM,
                "SET attempts = link.attempts + 1, claim_generation = link.claim_generation + 1, candidate_product_id = NULL, next_attempt_at = ",
            ),
            (
                CLAIM,
                "WHERE state = 'matching' AND facts IS NOT NULL AND NOT ignored AND next_attempt_at <= ",
            ),
            (
                CLAIM,
                "WHERE link.account_id = due.account_id AND link.provider_key = due.provider_key AND link.sku_id = due.sku_id",
            ),
            (FORGET, "SET facts = NULL, attempts = 0, next_attempt_at = "),
            (
                FORGET,
                "WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3 AND state = 'matching' AND claim_generation = $4",
            ),
            (
                STATE_FORM,
                "ON CONFLICT (account_id, provider_key) DO NOTHING",
            ),
            (
                GRADED,
                "AND graded_item.graded_card IS NOT NULL AND graded_item.total_quantity > 0)",
            ),
            (
                WRITE,
                "WHERE account_id = $1 AND provider_key = 'tcgplayer' AND sku_id = $2 AND revision = $3",
            ),
        ] {
            assert!(flat(native).contains(incumbent), "native: {incumbent}");
            assert!(store.contains(incumbent), "incumbent: {incumbent}");
        }
        // What another printing of the card is asked with, and the lock it is asked under.
        let (_, settled) = store
            .split_once("const settledPrintingSql = (link: string, selection: string, dimension: string) => `")
            .expect("a rule");
        let (settled, _) = settled.split_once("`;").expect("its end");
        let settled = settled
            .replace("${link}", "link")
            .replace("${selection}::jsonb", "$4::text::jsonb")
            .replace("${dimension}", "$5");
        let (_, placed) = store
            .split_once(
                "const placed = await db.query<{ printing: string | null; confirmed: boolean }>( `",
            )
            .expect("a statement");
        let (placed, _) = placed.split_once("`,").expect("its end");
        assert_eq!(placed.replace("${confirmed}", &settled), flat(PLACED));
        assert!(store.contains("const confirmed = settledPrintingSql(\"link\", \"$4\", \"$5\");"));
        assert!(store.contains(&format!("db.query(\"{LOCK}\", [")));
        let lock = printing_lock(
            "${input.accountId}",
            "${input.catalogEvidence.catalogItemId}",
        );
        assert!(store.contains(&format!("`{lock}`,")));
        // The rules this job folds into one locked transaction.
        let runtime = flat(RUNTIME_TS);
        for rule in [
            "if (facts && facts.skuId === row.skuId) { await resolveAndWrite(row, facts, { claimGeneration: row.claimGeneration }); }",
            "if (item?.status === \"active\") return shared;",
            "const catalogItemId = exact?.catalog_item_id ?? product?.catalog_item_id;",
            "exactSelection: exact ? exact.selected_options : null,",
            "row.listing.number || null,",
            "const settled = resolution.kind === \"matched\" && resolution.printingSettledByCard;",
            "let sellerSelection = \"sellerSelection\" in fence ? fence.sellerSelection : row.sellerSelection;",
            "const confirmed = sellerSelection.some( (entry) => entry.dimensionId === channelSkuPrintingConfirmationDimensionId, );",
            "const printingConfirmation = answered ?? (settled || confirmed ? { printing: facts.printing, alone: false } : undefined);",
            "if (written === \"another-printing\" && !answered) { holdsOtherPrinting = true; sellerSelection = sellerSelection.filter( (entry) => entry.dimensionId !== channelSkuPrintingConfirmationDimensionId, ); continue; }",
            "return { state: \"excluded\", facts, reason: resolution.reason, catalogItemId: targetItemId };",
        ] {
            assert!(runtime.contains(rule), "{rule}");
        }
        for rule in [
            "if (!sameAssertion(current, input.assertionRevision)) return \"assertion-changed\";",
            "WHERE catalog_item_id = $1 FOR SHARE",
            "seller_selection = COALESCE($11::jsonb, seller_selection),",
            "if (confirmation && write.state !== \"excluded\") {",
        ] {
            assert!(store.contains(rule), "{rule}");
        }
    }
}

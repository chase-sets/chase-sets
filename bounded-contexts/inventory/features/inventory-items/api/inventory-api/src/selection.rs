//! What a Catalog Item's product schema says of the options chosen for it, beside
//! `contracts/product-selection`: `versioning.ts` and `graded-selection.ts` of this feature.

use chase_sets_product_selection::{
    Chosen, Part, allowed, applies, clauses, entry, label, list, ordered, part, said,
};
pub use chase_sets_product_selection::{Misshapen, Product, Read, is_truthy, product};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

/// `readStoredSelectedOptions`: those that are written as they should be, with nothing else they hold.
pub fn stored(options: Part<'_>) -> Vec<Value> {
    let options = options.and_then(Value::as_array).into_iter().flatten();
    let known = options.filter_map(|option| {
        let ids = ["dimensionId", "optionId"].map(|name| option.get(name));
        let is_read = ids.iter().all(|id| id.is_some_and(Value::is_string));
        is_read.then(|| entry(ids[0], ids[1]))
    });
    known.collect()
}

/// `summarizeSelectedOptions`: the chosen options in words, or the empty text.
pub fn summary(schema: Option<&Value>, selection: &[Value]) -> Read<String> {
    if !is_truthy(schema) || selection.is_empty() {
        return Ok(String::new());
    }
    let chosen = Chosen::of(selection)?;
    let mut words = Vec::new();
    for dimension in ordered(schema)? {
        let option = chosen.get(part(Some(dimension), "dimensionId")?);
        if !is_truthy(option) {
            continue;
        }
        for candidate in allowed(dimension)? {
            if part(Some(candidate), "optionId")? == option {
                let name = part(Some(dimension), "dimensionName")?;
                words.push(format!("{}: {}", said(name), said(label(candidate)?)));
                break;
            }
        }
    }
    Ok(words.join(" | "))
}

/// `inventoryGradedSelections`: the options that make a product a graded one.
pub fn graded(schema: Option<&Value>) -> Read<Vec<Value>> {
    let dimensions = match schema {
        None | Some(Value::Null) => None,
        schema => part(schema, "dimensions")?.filter(|dimensions| !dimensions.is_null()),
    };
    let Some(dimensions) = dimensions else {
        return Ok(Vec::new());
    };
    let mut found = Vec::new();
    for dimension in list(Some(dimensions))? {
        if part(Some(dimension), "dimensionName")? != Some(&Value::from("Form")) {
            continue;
        }
        for option in allowed(dimension)? {
            if label(option)? == Some(&Value::from("Graded")) {
                let dimension = part(Some(dimension), "dimensionId")?;
                found.push(entry(dimension, part(Some(option), "optionId")?));
            }
        }
    }
    Ok(found)
}

/// `gradeIsNotOffered`: whether the options name a card's graded form, and a grading company and a
/// grade that it leaves out, or that do not go together.
pub fn leaves_out_grade(schema: Option<&Value>, options: &[Value]) -> Read<bool> {
    let chosen = Chosen::of(options)?;
    let is_graded = graded(schema)?
        .iter()
        .any(|form| chosen.get(form.get("dimensionId")) == form.get("optionId"));
    if !is_graded {
        return Ok(false);
    }
    let dimensions = list(part(schema, "dimensions")?)?;
    let mut is_left_out = false;
    for name in ["Grading Company", "Grade"] {
        let mut asked = None;
        for dimension in dimensions {
            let option = chosen.get(part(Some(dimension), "dimensionId")?);
            let is_named = part(Some(dimension), "dimensionName")? == Some(&Value::from(name));
            if is_named && is_truthy(option) {
                asked = Some((dimension, option));
                break;
            }
        }
        let Some((dimension, option)) = asked else {
            return Ok(false);
        };
        let mut is_offered = false;
        for candidate in allowed(dimension)? {
            is_offered |=
                applies(candidate, &chosen)? && part(Some(candidate), "optionId")? == option;
        }
        is_left_out |= !is_offered;
    }
    Ok(is_left_out)
}

/// `InventoryGradedClassification`
#[derive(Debug, PartialEq)]
pub enum Kind {
    Raw,
    /// Whose grade it is, where the selection says so.
    Graded {
        company: Option<String>,
        grade: Option<String>,
    },
    /// Its words say that it is graded, and no option does.
    Unsupported,
}

/// `classifyInventoryGradedSelection`
pub fn kind(schema: Option<&Value>, selection: &[Value]) -> Read<Kind> {
    if !is_truthy(schema) || selection.is_empty() {
        return Ok(Kind::Raw);
    }
    let chosen = Chosen::of(selection)?;
    let mut active = Vec::new();
    for dimension in list(part(schema, "dimensions")?)? {
        if applies(dimension, &chosen)? {
            active.push(dimension);
        }
    }
    let named = |name: &str| -> Read<Option<String>> {
        for dimension in &active {
            if part(Some(dimension), "dimensionName")? != Some(&Value::from(name)) {
                continue;
            }
            let option = chosen.get(part(Some(dimension), "dimensionId")?);
            for candidate in allowed(dimension)? {
                if part(Some(candidate), "optionId")? == option {
                    let label = label(candidate)?.and_then(Value::as_str);
                    let label = js::trim(label.ok_or(Misshapen)?);
                    return Ok((!label.is_empty()).then(|| label.to_owned()));
                }
            }
        }
        Ok(None)
    };
    for pair in graded(schema)? {
        let id = pair.get("dimensionId");
        let mut is_active = false;
        for dimension in &active {
            is_active |= part(Some(dimension), "dimensionId")? == id;
        }
        if is_active && chosen.get(id) == pair.get("optionId") {
            return Ok(Kind::Graded {
                company: named("Grading Company")?,
                grade: named("Grade")?,
            });
        }
    }
    Ok(if summary(schema, selection)?.contains("Form: Graded") {
        Kind::Unsupported
    } else {
        Kind::Raw
    })
}

/// One company and grade that a graded card can have, and the product it then is.
#[derive(Debug)]
pub struct Slab {
    /// The ids of both options.
    pub company_option: Value,
    pub grade_option: Value,
    pub company: String,
    pub grade: String,
    pub product: Product,
}

/// `slabChoices`: every company and grade that makes a product of the same card, with its other options as they are.
pub fn slabs(card: &str, schema: Option<&Value>, selection: &[Value]) -> Read<Vec<Slab>> {
    if !is_truthy(schema) {
        return Ok(Vec::new());
    }
    let dimensions = list(part(schema, "dimensions")?)?;
    let named = |name: &str| -> Read<Vec<&Value>> {
        let mut named = Vec::new();
        for dimension in dimensions {
            if part(Some(dimension), "dimensionName")? == Some(&Value::from(name)) {
                named.push(dimension);
            }
        }
        Ok(named)
    };
    let (companies, grades) = (named("Grading Company")?, named("Grade")?);
    let replaced: Vec<_> = companies.iter().chain(&grades).collect();
    let is_kept = |chosen: &&Value| {
        let id = chosen.get("dimensionId");
        !replaced
            .iter()
            .any(|dimension| dimension.get("dimensionId") == id)
    };
    let kept: Vec<_> = selection.iter().filter(is_kept).cloned().collect();
    let mut found = Vec::new();
    for (company_option, with_company) in chosen_of(&companies, &kept)? {
        for (grade_option, options) in chosen_of(&grades, &with_company)? {
            let chosen = Chosen::of(&options)?;
            // An option of the card that does not go with this company is left out.
            let mut fitting = Vec::new();
            for dimension in dimensions {
                let id = part(Some(dimension), "dimensionId")?;
                let option = chosen.get(id);
                if is_truthy(option) && applies(dimension, &chosen)? {
                    fitting.push(entry(id, option));
                }
            }
            let Ok(product) = product(card, schema, &fitting)? else {
                continue;
            };
            if let Kind::Graded {
                company: Some(company),
                grade: Some(grade),
            } = kind(schema, &product.selection)?
            {
                found.push(Slab {
                    company_option: company_option.clone(),
                    grade_option,
                    company,
                    grade,
                    product,
                });
            }
        }
    }
    Ok(found)
}

/// Each option these dimensions offer beside what is chosen, and what is chosen with it.
fn chosen_of(dimensions: &[&Value], options: &[Value]) -> Read<Vec<(Value, Vec<Value>)>> {
    let chosen = Chosen::of(options)?;
    let mut found = Vec::new();
    for dimension in dimensions {
        if !applies(dimension, &chosen)? {
            continue;
        }
        for option in allowed(dimension)? {
            if applies(option, &chosen)? {
                let id = part(Some(option), "optionId")?;
                let mut with = options.to_vec();
                with.push(entry(part(Some(dimension), "dimensionId")?, id));
                found.push((id.cloned().unwrap_or_default(), with));
            }
        }
    }
    Ok(found)
}

/// One way to count a card in: the options it takes, and the one the seller chooses, where there is
/// a choice.
#[derive(Clone, Debug, PartialEq)]
pub struct Way {
    pub code: Value,
    pub label: Value,
    pub selection: Vec<Value>,
}

/// `stockIntakeSelections`: every ungraded way, where choosing one option is enough.
pub fn ways(schema: Option<&Value>) -> Read<Vec<Way>> {
    let only = |selection| Way {
        code: Value::Null,
        label: Value::Null,
        selection,
    };
    if !is_truthy(schema) || list(part(schema, "dimensions")?)?.is_empty() {
        return Ok(vec![only(Vec::new())]);
    }
    let walk = Walk {
        graded: graded(schema)?,
        dimensions: ordered(schema)?,
    };
    Ok(walk.from(0, &[], None)?.unwrap_or_default())
}

struct Walk<'a> {
    graded: Vec<Value>,
    dimensions: Vec<&'a Value>,
}

impl<'a> Walk<'a> {
    /// None as soon as one choice is not enough.
    fn from(&self, at: usize, chosen: &[Value], varied: Part<'a>) -> Read<Option<Vec<Way>>> {
        let selected = Chosen::of(chosen)?;
        let Some(dimension) = self.dimensions.get(at).copied() else {
            let mut selection = Vec::new();
            for dimension in &self.dimensions {
                let id = part(Some(dimension), "dimensionId")?;
                if let Some(option) = selected.get(id) {
                    selection.push(entry(id, Some(option)));
                }
            }
            let code = match varied {
                Some(option) => part(Some(option), "code")?.cloned(),
                None => None,
            };
            let label = match varied {
                Some(option) => label(option)?.cloned(),
                None => None,
            };
            return Ok(Some(vec![Way {
                code: code.unwrap_or_default(),
                label: label.unwrap_or_default(),
                selection,
            }]));
        };
        if !applies(dimension, &selected)? {
            return self.from(at + 1, chosen, varied);
        }
        // An option that waits for a later choice cannot be told to apply or not to.
        for option in allowed(dimension)? {
            for clause in clauses(option)? {
                let awaited = part(Some(clause), "dimensionId")?;
                for later in &self.dimensions[at + 1..] {
                    if part(Some(later), "dimensionId")? == awaited {
                        return Ok(None);
                    }
                }
            }
        }
        let id = part(Some(dimension), "dimensionId")?;
        let mut options = Vec::new();
        for option in allowed(dimension)? {
            let chosen = entry(id, part(Some(option), "optionId")?);
            if applies(option, &selected)? && !self.graded.contains(&chosen) {
                options.push((option, chosen));
            }
        }
        let is_open = options.len() > 1;
        let is_required = is_truthy(part(Some(dimension), "required")?);
        if options.is_empty() || !is_required || (is_open && varied.is_some()) {
            return Ok(None);
        }
        let mut found = Vec::new();
        for (option, entry) in options {
            let mut chosen = chosen.to_vec();
            chosen.push(entry);
            let varied = if is_open { Some(option) } else { varied };
            let Some(rest) = self.from(at + 1, &chosen, varied)? else {
                return Ok(None);
            };
            found.extend(rest);
        }
        Ok(Some(found))
    }
}

/// A choice still open on a card: the dimension's name, trimmed, and those of its options that are
/// `left` and have a label. None where that is not something to ask.
pub fn question(
    schema: Option<&Value>,
    dimension: &str,
    left: &[Value],
) -> Read<Option<Map<String, Value>>> {
    let Some(schema) = schema.filter(|schema| schema.is_object() || schema.is_array()) else {
        return Ok(None);
    };
    for candidate in list(part(Some(schema), "dimensions")?)? {
        let id = part(Some(candidate), "dimensionId")?;
        if id.and_then(Value::as_str) != Some(dimension) {
            continue;
        }
        let mut options = Vec::new();
        for option in allowed(candidate)? {
            let id = part(Some(option), "optionId")?;
            let label = part(Some(option), "label")?.and_then(Value::as_str);
            let label = label.map_or("", js::trim);
            if let Some(id) = id.filter(|id| left.contains(id) && !label.is_empty()) {
                options.push(serde_json::json!({ "optionId": id, "label": label }));
            }
        }
        let name = part(Some(candidate), "dimensionName")?.and_then(Value::as_str);
        let name = js::trim(name.ok_or(Misshapen)?);
        if name.is_empty() || options.is_empty() {
            return Ok(None);
        }
        let mut asked = Map::new();
        asked.insert("kind".into(), "choose-option".into());
        asked.insert("dimensionId".into(), dimension.into());
        asked.insert("dimensionName".into(), name.into());
        asked.insert("options".into(), options.into());
        return Ok(Some(asked));
    }
    Ok(None)
}

/// The label of a dimension's option as a question shows it, or none where Catalog has no such option
/// any more.
pub fn labels(schema: Option<&Value>, dimension: &Value, option: &Value) -> Read<Vec<Value>> {
    let Some(schema) = schema.filter(|schema| !schema.is_null()) else {
        return Ok(Vec::new());
    };
    let mut labels = Vec::new();
    for candidate in list(part(Some(schema), "dimensions")?)? {
        if part(Some(candidate), "dimensionId")? != Some(dimension) {
            continue;
        }
        for one in allowed(candidate)? {
            let label = part(Some(one), "label")?.and_then(Value::as_str);
            let label = label.map_or("", js::trim);
            if part(Some(one), "optionId")? == Some(option) && !label.is_empty() {
                labels.push(label.into());
            }
        }
        break;
    }
    Ok(labels)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    /// A card that is raw in one of two conditions, or graded.
    pub fn card() -> Value {
        json!({
            "canonicalDimensionOrder": [{ "dimensionId": "form" }, { "dimensionId": "condition" }, { "dimensionId": "gone" }, { "dimensionId": "grade" }],
            "dimensions": [
                { "dimensionId": "condition", "dimensionName": "Condition", "required": true,
                    "appliesWhen": [{ "dimensionId": "form", "optionIds": ["raw"] }],
                    "allowedOptions": [{ "optionId": "nm", "code": "NM", "label": "Near Mint" }, { "optionId": "lp", "code": "LP", "label": "" }] },
                { "dimensionId": "form", "dimensionName": "Form", "required": true, "appliesWhen": [],
                    "allowedOptions": [{ "optionId": "raw", "code": "RAW", "label": "Raw" }, { "optionId": "slab", "label": "Graded" }] },
                { "dimensionId": "grade", "dimensionName": "Grade", "required": true,
                    "appliesWhen": [{ "dimensionId": "form", "optionIds": ["slab"] }],
                    "allowedOptions": [{ "optionId": "ten", "label": "10" }] },
            ],
        })
    }

    fn chosen(pairs: &[(&str, &str)]) -> Vec<Value> {
        let entry = |(dimension, option): &(&str, &str)| json!({ "dimensionId": dimension, "optionId": option });
        pairs.iter().map(entry).collect()
    }

    #[test]
    fn the_chosen_options_are_said_in_the_schema_s_order() {
        let card = card();
        let said = |pairs: &[(&str, &str)]| summary(Some(&card), &chosen(pairs)).unwrap();
        assert_eq!(
            said(&[("condition", "nm"), ("form", "raw")]),
            "Form: Raw | Condition: Near Mint"
        );
        // An option without a label is said by its code. One the schema does not have is not said.
        assert_eq!(said(&[("condition", "lp"), ("form", "x")]), "Condition: LP");
        assert_eq!(said(&[("other", "nm")]), "");
        assert_eq!(said(&[]), "");
        assert_eq!(summary(None, &chosen(&[("form", "raw")])), Ok("".into()));
        assert_eq!(summary(Some(&json!({})), &[]), Ok("".into()));
        for broken in [
            json!({}),
            json!([]),
            json!({ "canonicalDimensionOrder": [null], "dimensions": [{}] }),
            json!({ "canonicalDimensionOrder": [{ "dimensionId": "form" }] }),
        ] {
            let told = summary(Some(&broken), &chosen(&[("form", "raw")]));
            assert_eq!(told, Err(Misshapen), "{broken}");
        }
    }

    #[test]
    fn only_a_well_written_option_is_read() {
        let options = json!([
            { "optionId": "raw", "more": 1, "dimensionId": "form" },
            null, "x", [], ["form", "raw"], {}, { "dimensionId": "form" },
            { "dimensionId": 1, "optionId": "raw" }, { "dimensionId": "form", "optionId": null },
            { "dimensionId": "", "optionId": "" },
        ]);
        let read = Value::from(stored(Some(&options))).to_string();
        let right = r#"[{"dimensionId":"form","optionId":"raw"},{"dimensionId":"","optionId":""}]"#;
        assert_eq!(read, right);
        for none in [None, Some(&json!({ "form": "raw" })), Some(&Value::Null)] {
            assert!(stored(none).is_empty());
        }
    }

    #[test]
    fn graded_is_an_exact_name_and_an_exact_label() {
        let card = card();
        let slab = chosen(&[("form", "slab")]);
        assert_eq!(graded(Some(&card)), Ok(slab));
        assert_eq!(graded(None), Ok(vec![]));
        assert_eq!(graded(Some(&json!({ "dimensions": null }))), Ok(vec![]));
        assert_eq!(graded(Some(&json!({ "dimensions": 1 }))), Err(Misshapen));
        let near = json!({ "dimensions": [{ "dimensionId": "f", "dimensionName": "form", "allowedOptions": [{ "optionId": "g", "label": "Graded" }] }] });
        assert_eq!(graded(Some(&near)), Ok(vec![]));
    }

    #[test]
    fn a_grade_is_left_out_where_a_graded_card_does_not_offer_it() {
        let mut slab = card();
        let when = |company: &str| json!([{ "dimensionId": "company", "optionIds": [company] }]);
        let grades = json!([{ "optionId": "ten", "label": "10" }, { "optionId": "pristine", "label": "10P", "appliesWhen": when("cgc") }]);
        slab["dimensions"][2]["allowedOptions"] = grades;
        slab["dimensions"].as_array_mut().unwrap().push(json!({
            "dimensionId": "company", "dimensionName": "Grading Company", "required": true,
            "allowedOptions": [{ "optionId": "psa", "label": "PSA" }, { "optionId": "cgc", "label": "CGC" }],
        }));
        let of = |schema: &Value, form: &str, company: &str, grade: &str| {
            let pairs = [("form", form), ("company", company), ("grade", grade)];
            leaves_out_grade(Some(schema), &chosen(&pairs)).unwrap()
        };
        for (company, grade, is_left_out) in [
            ("psa", "ten", false),
            ("cgc", "pristine", false),
            ("psa", "eleven", true),
            ("rcg", "ten", true),
            ("rcg", "eleven", true),
            // Only another company awards it.
            ("psa", "pristine", true),
            // Nothing was chosen of one of them.
            ("", "eleven", false),
            ("psa", "", false),
        ] {
            assert_eq!(
                of(&slab, "slab", company, grade),
                is_left_out,
                "{company} {grade}"
            );
        }
        assert!(!of(&slab, "raw", "psa", "eleven"));
        let some = chosen(&[("form", "slab"), ("grade", "eleven")]);
        assert_eq!(leaves_out_grade(Some(&slab), &some), Ok(false));
        // A card that is never graded, or that does not name the company, and one without a schema.
        let mut never = slab.clone();
        never["dimensions"][1]["allowedOptions"][1]["label"] = "Slab".into();
        assert!(!of(&never, "slab", "psa", "eleven"));
        assert!(!of(&card(), "slab", "rcg", "eleven"));
        assert_eq!(leaves_out_grade(None, &some), Ok(false));
    }

    #[test]
    fn a_slab_can_be_every_company_and_grade_that_is_offered_together() {
        let when = |dimension: &str, option: &str| json!([{ "dimensionId": dimension, "optionIds": [option] }]);
        let mut slab = card();
        slab["canonicalDimensionOrder"] = json!([
            { "dimensionId": "form" }, { "dimensionId": "condition" }, { "dimensionId": "company" }, { "dimensionId": "grade" },
            { "dimensionId": "label" },
        ]);
        let dimensions = slab["dimensions"].as_array_mut().unwrap();
        dimensions[2]["allowedOptions"] = json!([
            { "optionId": "ten", "label": "10" }, { "optionId": "pristine", "label": "10P", "appliesWhen": when("company", "cgc") },
        ]);
        dimensions.push(json!({
            "dimensionId": "company", "dimensionName": "Grading Company", "required": true,
            "appliesWhen": when("form", "slab"),
            "allowedOptions": [{ "optionId": "psa", "label": "PSA" }, { "optionId": "cgc", "label": "CGC" }],
        }));
        dimensions.push(json!({
            "dimensionId": "label", "dimensionName": "Label", "required": false, "appliesWhen": when("company", "cgc"),
            "allowedOptions": [{ "optionId": "gold", "label": "Gold" }],
        }));
        let of = |schema: Option<&Value>, chosen: &[Value]| {
            let found = slabs("cat_1", schema, chosen).unwrap();
            let told = found.into_iter().map(|slab| {
                let ids = [&slab.company_option, &slab.grade_option].map(|id| id.as_str().unwrap());
                let selection = slab.product.selection.iter();
                let options = selection.map(|entry| entry["optionId"].as_str().unwrap());
                let options = options.collect::<Vec<_>>().join(" ");
                format!(
                    "{} {}: {} {}: {options}",
                    ids[0], ids[1], slab.company, slab.grade
                )
            });
            told.collect::<Vec<_>>()
        };
        let is = chosen(&[
            ("form", "slab"),
            ("company", "cgc"),
            ("grade", "ten"),
            ("label", "gold"),
        ]);
        // What does not go with a company is left out, and the order is that of the schema.
        let all = [
            "psa ten: PSA 10: slab psa ten",
            "cgc ten: CGC 10: slab cgc ten gold",
            "cgc pristine: CGC 10P: slab cgc pristine gold",
        ];
        assert_eq!(of(Some(&slab), &is), all);
        // An option nobody offers does not keep the card from being the others.
        let odd = chosen(&[("form", "slab"), ("company", "gone"), ("grade", "gone")]);
        let bare = all.map(|one| one.trim_end_matches(" gold"));
        assert_eq!(of(Some(&slab), &odd), bare);
        for none in [chosen(&[("form", "raw"), ("condition", "nm")]), vec![]] {
            assert!(of(Some(&slab), &none).is_empty());
        }
        // No dimension of it is a company.
        assert!(of(Some(&card()), &is).is_empty());
        assert!(of(None, &is).is_empty());
        assert!(matches!(
            slabs("cat_1", Some(&json!({})), &is),
            Err(Misshapen)
        ));
    }

    #[test]
    fn a_selection_is_graded_by_the_option_it_names() {
        let mut slab = card();
        slab["dimensions"][2]["dimensionName"] = " Grade".into();
        let company = json!({ "dimensionId": "company", "dimensionName": "Grading Company", "required": false,
            "allowedOptions": [{ "optionId": "psa", "label": " PSA " }, { "optionId": "none", "label": " " }] });
        slab["dimensions"].as_array_mut().unwrap().push(company);
        let graded = |company: Option<&str>, grade: Option<&str>| Kind::Graded {
            company: company.map(str::to_owned),
            grade: grade.map(str::to_owned),
        };
        let kind_of = |schema: &Value, pairs| kind(Some(schema), &chosen(pairs));
        let ten = [("form", "slab"), ("grade", "ten"), ("company", "psa")];
        // The dimension's name is exact.
        assert_eq!(kind_of(&slab, &ten), Ok(graded(Some("PSA"), None)));
        slab["dimensions"][2]["dimensionName"] = "Grade".into();
        assert_eq!(kind_of(&slab, &ten), Ok(graded(Some("PSA"), Some("10"))));
        let none = [("form", "slab"), ("grade", "nine"), ("company", "none")];
        assert_eq!(kind_of(&slab, &none), Ok(graded(None, None)));
        assert_eq!(kind_of(&slab, &[("form", "raw")]), Ok(Kind::Raw));
        assert_eq!(kind_of(&slab, &[]), Ok(Kind::Raw));
        assert_eq!(kind(None, &chosen(&ten)), Ok(Kind::Raw));
        // Words that say so are not an option that does.
        slab["dimensions"][1]["allowedOptions"][1]["label"] = "Graded card".into();
        assert_eq!(kind_of(&slab, &ten), Ok(Kind::Unsupported));
        assert_eq!(kind_of(&json!({}), &ten), Err(Misshapen));
    }

    #[test]
    fn a_card_is_counted_in_by_the_one_choice_it_leaves() {
        let mut card = card();
        let told: Vec<_> = ways(Some(&card))
            .unwrap()
            .into_iter()
            .map(|way| (way.code, way.label, way.selection))
            .collect();
        assert_eq!(
            told,
            [
                (
                    json!("NM"),
                    json!("Near Mint"),
                    chosen(&[("form", "raw"), ("condition", "nm")])
                ),
                (
                    json!("LP"),
                    json!("LP"),
                    chosen(&[("form", "raw"), ("condition", "lp")])
                ),
            ]
        );
        // An option is left out where the others do not let it be chosen. One that waits for a later
        // choice leaves nothing to ask.
        let mut some = card.clone();
        let when = |dimension: &str, option: &str| json!([{ "dimensionId": dimension, "optionIds": [option] }]);
        some["dimensions"][0]["allowedOptions"][0]["appliesWhen"] = when("form", "slab");
        let left = ways(Some(&some)).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].code, Value::Null);
        assert_eq!(
            left[0].selection,
            chosen(&[("form", "raw"), ("condition", "lp")])
        );
        some["dimensions"][1]["allowedOptions"][1]["appliesWhen"] = when("grade", "ten");
        assert_eq!(ways(Some(&some)), Ok(vec![]));
        some["dimensions"][1]["allowedOptions"][1]["appliesWhen"] = json!([null]);
        assert_eq!(ways(Some(&some)), Err(Misshapen));
        // An optional choice is not guessed.
        card["dimensions"][0]["required"] = json!(false);
        assert_eq!(ways(Some(&card)), Ok(vec![]));
        let plain = Way {
            code: Value::Null,
            label: Value::Null,
            selection: vec![],
        };
        assert_eq!(ways(None), Ok(vec![plain.clone()]));
        assert_eq!(ways(Some(&json!({ "dimensions": [] }))), Ok(vec![plain]));
        assert_eq!(ways(Some(&json!({}))), Err(Misshapen));
    }

    #[test]
    fn an_open_question_offers_only_what_is_left_and_has_a_label() {
        let card = card();
        let left = [json!("lp"), json!("nm")];
        let asked = question(Some(&card), "condition", &left).unwrap().unwrap();
        assert_eq!(
            Value::Object(asked).to_string(),
            r#"{"kind":"choose-option","dimensionId":"condition","dimensionName":"Condition","options":[{"optionId":"nm","label":"Near Mint"}]}"#
        );
        assert_eq!(question(Some(&card), "condition", &left[..1]), Ok(None));
        assert_eq!(question(Some(&card), "other", &left), Ok(None));
        assert_eq!(question(None, "condition", &left), Ok(None));
    }
}

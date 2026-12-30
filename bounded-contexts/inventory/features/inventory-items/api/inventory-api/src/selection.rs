//! What a Catalog Item's product schema says of the options chosen for it:
//! `contracts/product-selection`, and `versioning.ts` and `graded-selection.ts` of this feature.
//!
//! A stored schema is read as it lies, part by part, because the TypeScript only fails on the parts
//! a question touches.

use chase_sets_api_mounts::coerce;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::collections::HashMap;

/// A stored value has not the shape a question needs, where the TypeScript throws a `TypeError`.
#[derive(Debug, Eq, PartialEq)]
pub struct Misshapen;

type Read<T> = Result<T, Misshapen>;
/// A value, or `undefined`.
type Part<'a> = Option<&'a Value>;

fn part<'a>(of: Part<'a>, name: &str) -> Read<Part<'a>> {
    match of {
        None | Some(Value::Null) => Err(Misshapen),
        Some(value) => Ok(value.get(name)),
    }
}

fn list(of: Part<'_>) -> Read<&[Value]> {
    of.and_then(Value::as_array)
        .map(Vec::as_slice)
        .ok_or(Misshapen)
}

pub fn is_truthy(value: Part<'_>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(_) => true,
    }
}

/// A value in a template literal, or as the name of a property.
fn said(value: Part<'_>) -> String {
    value.map_or_else(
        || "undefined".to_owned(),
        |value| coerce::string(value).unwrap_or_default(),
    )
}

/// The option chosen for each dimension.
struct Chosen<'a>(HashMap<String, Part<'a>>);

impl<'a> Chosen<'a> {
    fn of(entries: &'a [Value]) -> Read<Self> {
        let entries = entries.iter().map(|entry| {
            let dimension = part(Some(entry), "dimensionId")?;
            Ok((said(dimension), part(Some(entry), "optionId")?))
        });
        entries.collect::<Read<_>>().map(Self)
    }

    fn get(&self, dimension: Part<'_>) -> Part<'a> {
        self.0.get(&said(dimension)).copied().flatten()
    }
}

/// `getOrderedProductSelectionDimensions`
fn ordered<'a>(schema: Part<'a>) -> Read<Vec<&'a Value>> {
    let mut found = Vec::new();
    for entry in list(part(schema, "canonicalDimensionOrder")?)? {
        for dimension in list(part(schema, "dimensions")?)? {
            let id = part(Some(dimension), "dimensionId")?;
            if id == part(Some(entry), "dimensionId")? {
                found.push(dimension);
                break;
            }
        }
    }
    Ok(found)
}

/// When a dimension or an option applies: `appliesWhen`, which most of them do not have.
fn clauses(guarded: &Value) -> Read<&[Value]> {
    match part(Some(guarded), "appliesWhen")? {
        None | Some(Value::Null) => Ok(&[]),
        clauses => list(clauses),
    }
}

/// `applies`: whether the options chosen let a dimension be asked for, or an option be chosen.
fn applies(guarded: &Value, chosen: &Chosen<'_>) -> Read<bool> {
    for clause in clauses(guarded)? {
        let Some(option) = chosen.get(part(Some(clause), "dimensionId")?) else {
            return Ok(false);
        };
        if !list(part(Some(clause), "optionIds")?)?.contains(option) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn allowed(dimension: &Value) -> Read<&[Value]> {
    list(part(Some(dimension), "allowedOptions")?)
}

/// `getProductSelectionOptionLabel`
fn label(option: &Value) -> Read<Part<'_>> {
    for name in ["label", "code"] {
        let value = part(Some(option), name)?;
        if is_truthy(value) {
            return Ok(value);
        }
    }
    part(Some(option), "optionId")
}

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

fn entry(dimension: Part<'_>, option: Part<'_>) -> Value {
    let parts = [("dimensionId", dimension), ("optionId", option)];
    let known = parts.into_iter().filter_map(|(name, value)| {
        let value = value?.clone();
        Some((name.to_owned(), value))
    });
    Value::Object(known.collect())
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

/// A product, as its id and the options that identify it.
#[derive(Debug, PartialEq)]
pub struct Product {
    pub id: String,
    pub selection: Vec<Value>,
}

/// `resolveProductSelection`: the product a selection names, or what is wrong with it.
pub fn product(
    item: &str,
    schema: Option<&Value>,
    selection: &[Value],
) -> Read<Result<Product, String>> {
    if !is_truthy(schema) || list(part(schema, "dimensions")?)?.is_empty() {
        return Ok(if selection.is_empty() {
            let id = format!("{item}::");
            Ok(Product {
                id,
                selection: Vec::new(),
            })
        } else {
            Err("Selected options are not allowed for this catalog item.".into())
        });
    }
    let chosen = Chosen::of(selection)?;
    if let Some(problem) = problem(schema, selection, &chosen)? {
        return Ok(Err(problem));
    }
    let mut parts = Vec::new();
    for entry in list(part(schema, "canonicalDimensionOrder")?)? {
        let id = part(Some(entry), "dimensionId")?;
        let option = chosen.get(id).filter(|option| !option.is_null());
        let option = option.map_or_else(|| "-".to_owned(), |option| said(Some(option)));
        parts.push(format!("{}:{option}", said(id)));
    }
    let mut kept = Vec::new();
    for dimension in ordered(schema)? {
        let id = part(Some(dimension), "dimensionId")?;
        let option = chosen.get(id);
        if is_truthy(option) {
            kept.push(entry(id, option));
        }
    }
    Ok(Ok(Product {
        id: format!("{item}::{}", parts.join("|")),
        selection: kept,
    }))
}

/// `findProductSelectionProblem`
fn problem(schema: Part<'_>, selection: &[Value], chosen: &Chosen<'_>) -> Read<Option<String>> {
    if chosen.0.len() != selection.len() {
        let problem = "Selected options may include each dimension at most once.";
        return Ok(Some(problem.into()));
    }
    for dimension in ordered(schema)? {
        let option = chosen.get(part(Some(dimension), "dimensionId")?);
        if !applies(dimension, chosen)? {
            if option.is_some() {
                let problem = "Selected options cannot include inactive dimensions.";
                return Ok(Some(problem.into()));
            }
            continue;
        }
        let name = || -> Read<String> { Ok(said(part(Some(dimension), "dimensionName")?)) };
        if option.is_none() {
            if is_truthy(part(Some(dimension), "required")?) {
                let problem = format!("Selected options must include {}.", name()?);
                return Ok(Some(problem));
            }
            continue;
        }
        let mut found = None;
        for candidate in allowed(dimension)? {
            if part(Some(candidate), "optionId")? == option {
                found = Some(candidate);
                break;
            }
        }
        let problem = match found {
            None => format!(
                "Selected options must use an allowed option for {}.",
                name()?
            ),
            Some(option) if !applies(option, chosen)? => format!(
                "Selected options must use an option for {} that applies to the other options.",
                name()?
            ),
            Some(_) => continue,
        };
        return Ok(Some(problem));
    }
    for chosen in selection {
        let id = part(Some(chosen), "dimensionId")?;
        let mut is_known = false;
        for dimension in list(part(schema, "dimensions")?)? {
            is_known |= part(Some(dimension), "dimensionId")? == id;
        }
        if !is_known {
            let problem = "Selected options cannot include unknown dimensions.";
            return Ok(Some(problem.into()));
        }
    }
    Ok(None)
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
    fn a_selection_names_a_product_or_says_what_is_wrong() {
        let card = card();
        let told = |pairs: &[(&str, &str)]| product("cat_1", Some(&card), &chosen(pairs)).unwrap();
        let raw = told(&[("condition", "nm"), ("form", "raw")]).unwrap();
        assert_eq!(raw.id, "cat_1::form:raw|condition:nm|gone:-|grade:-");
        assert_eq!(
            raw.selection,
            chosen(&[("form", "raw"), ("condition", "nm")])
        );
        for (pairs, problem) in [
            (
                &[("form", "raw"), ("form", "raw")][..],
                "Selected options may include each dimension at most once.",
            ),
            (
                &[("form", "raw"), ("condition", "nm"), ("grade", "ten")],
                "Selected options cannot include inactive dimensions.",
            ),
            (
                &[("form", "raw")],
                "Selected options must include Condition.",
            ),
            (
                &[("form", "wet")],
                "Selected options must use an allowed option for Form.",
            ),
            (
                &[("form", "slab"), ("grade", "ten"), ("ink", "x")],
                "Selected options cannot include unknown dimensions.",
            ),
        ] {
            assert_eq!(told(pairs), Err(problem.to_owned()));
        }
        let mut some = card.clone();
        some["dimensions"][0]["allowedOptions"][0]["appliesWhen"] =
            json!([{ "dimensionId": "form", "optionIds": ["slab"] }]);
        let near_mint = chosen(&[("form", "raw"), ("condition", "nm")]);
        let problem =
            "Selected options must use an option for Condition that applies to the other options.";
        assert_eq!(
            product("cat_1", Some(&some), &near_mint).unwrap(),
            Err(problem.to_owned())
        );
        assert_eq!(product("cat_1", None, &[]).unwrap().unwrap().id, "cat_1::");
        assert!(
            product("cat_1", None, &chosen(&[("form", "raw")]))
                .unwrap()
                .is_err()
        );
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

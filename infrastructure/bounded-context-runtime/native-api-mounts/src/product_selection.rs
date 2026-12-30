//! The product a choice of options names, by the schema of its Catalog Item:
//! `resolveProductSelection` of `contracts/product-selection`.
//!
//! A stored schema is read as it lies, part by part, because the TypeScript only fails on the parts
//! a question touches.

use crate::coerce;
use chase_sets_projection_runner::js;
use serde_json::Value;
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

fn is_truthy(value: Part<'_>) -> bool {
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

fn entry(dimension: Part<'_>, option: Part<'_>) -> Value {
    let parts = [("dimensionId", dimension), ("optionId", option)];
    let known = parts.into_iter().filter_map(|(name, value)| {
        let value = value?.clone();
        Some((name.to_owned(), value))
    });
    Value::Object(known.collect())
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
    let item = js::trim(item);
    if item.is_empty() {
        return Ok(Err("Catalog item id is required.".into()));
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A card that is raw in one of two conditions, or graded.
    fn card() -> Value {
        json!({
            "canonicalDimensionOrder": [{ "dimensionId": "form" }, { "dimensionId": "condition" }, { "dimensionId": "gone" }, { "dimensionId": "grade" }],
            "dimensions": [
                { "dimensionId": "condition", "dimensionName": "Condition", "required": true,
                    "appliesWhen": [{ "dimensionId": "form", "optionIds": ["raw"] }],
                    "allowedOptions": [{ "optionId": "nm" }, { "optionId": "lp" }] },
                { "dimensionId": "form", "dimensionName": "Form", "required": true, "appliesWhen": [],
                    "allowedOptions": [{ "optionId": "raw" }, { "optionId": "slab" }] },
                { "dimensionId": "grade", "dimensionName": "Grade", "required": true,
                    "appliesWhen": [{ "dimensionId": "form", "optionIds": ["slab"] }],
                    "allowedOptions": [{ "optionId": "ten" }] },
            ],
        })
    }

    fn chosen(pairs: &[(&str, &str)]) -> Vec<Value> {
        let entry = |(dimension, option): &(&str, &str)| json!({ "dimensionId": dimension, "optionId": option });
        pairs.iter().map(entry).collect()
    }

    #[test]
    fn a_selection_names_a_product_or_says_what_is_wrong() {
        let mut card = card();
        let told = |card: &Value, pairs: &[(&str, &str)]| {
            product(" cat_1 ", Some(card), &chosen(pairs)).unwrap()
        };
        let raw = told(&card, &[("condition", "nm"), ("form", "raw")]).unwrap();
        assert_eq!(raw.id, "cat_1::form:raw|condition:nm|gone:-|grade:-");
        let in_order = chosen(&[("form", "raw"), ("condition", "nm")]);
        assert_eq!(raw.selection, in_order);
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
            assert_eq!(told(&card, pairs), Err(problem.to_owned()));
        }
        card["dimensions"][0]["allowedOptions"][0]["appliesWhen"] =
            json!([{ "dimensionId": "form", "optionIds": ["slab"] }]);
        let problem =
            "Selected options must use an option for Condition that applies to the other options.";
        assert_eq!(
            told(&card, &[("form", "raw"), ("condition", "nm")]),
            Err(problem.to_owned())
        );
    }

    #[test]
    fn an_item_without_dimensions_is_one_product() {
        for schema in [None, Some(json!(null)), Some(json!({ "dimensions": [] }))] {
            let told = |pairs| product("cat_1", schema.as_ref(), &chosen(pairs)).unwrap();
            assert_eq!(told(&[]).unwrap().id, "cat_1::");
            let problem = "Selected options are not allowed for this catalog item.";
            assert_eq!(told(&[("form", "raw")]), Err(problem.to_owned()));
        }
        let problem = "Catalog item id is required.";
        assert_eq!(product(" ", None, &[]).unwrap(), Err(problem.to_owned()));
        assert_eq!(product("cat_1", Some(&json!({})), &[]), Err(Misshapen));
    }
}

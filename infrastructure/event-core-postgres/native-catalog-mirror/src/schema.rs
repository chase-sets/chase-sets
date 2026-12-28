//! `buildVersionSchema`: a blueprint's product schema from its stored rules,
//! dimension names and option details.
use crate::{Refusal, text};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// A blueprint's stored rules in the shapes this port rebuilds a schema from.
#[derive(Debug, Clone, PartialEq)]
pub struct Rules {
    pub rules: Vec<Rule>,
    /// `asStringArray(canonical_dimension_order)`.
    pub canonical: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Rule {
    pub dimension_id: String,
    /// `rule.required` as stored; None when absent, which `JSON.stringify`
    /// leaves out.
    pub required: Option<Value>,
    pub applies_when: Vec<Clause>,
    pub allowed: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Clause {
    pub dimension_id: String,
    pub option_ids: Vec<String>,
}

/// One option row: `code`, `label_i18n` and `label` as node-postgres reads
/// them.
#[derive(Debug, Clone, PartialEq)]
pub struct Choice {
    pub code: Option<String>,
    pub label_i18n: Value,
    pub label: Option<String>,
    /// `applies_when`: the other dimensions' options this one depends on.
    pub applies_when: Vec<Clause>,
}

fn dimension_id(object: &Map<String, Value>) -> Result<String, Refusal> {
    object
        .get("dimensionId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or(Refusal::Schema)
}

fn strings(value: Option<&Value>) -> Result<Vec<String>, Refusal> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|v| v.as_str().map(str::to_owned).ok_or(Refusal::Schema))
            .collect(),
        Some(_) => Err(Refusal::Schema),
    }
}

/// A stored rule's or option's clauses: nullish, or an array of objects with a
/// string `dimensionId` and nullish or string-array `optionIds`.
pub fn clauses(value: Option<&Value>) -> Result<Vec<Clause>, Refusal> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .iter()
            .map(|clause| match clause {
                Value::Object(clause) => Ok(Clause {
                    dimension_id: dimension_id(clause)?,
                    option_ids: strings(clause.get("optionIds"))?,
                }),
                _ => Err(Refusal::Schema),
            })
            .collect(),
        Some(_) => Err(Refusal::Schema),
    }
}

/// `toApplicability`.
fn applicability(clauses: &[Clause]) -> Value {
    clauses
        .iter()
        .map(|c| json!({ "dimensionId": c.dimension_id, "optionIds": c.option_ids }))
        .collect()
}

/// The stored rules. `asArray` reads anything but an array as no rules, and
/// `asStringArray` keeps only the order's strings. Each rule must be an
/// object with a string `dimensionId`, an `appliesWhen` that is nullish or an
/// array of objects with a string `dimensionId` and nullish or string-array
/// `optionIds`, and a nullish or string-array `allowedOptionIds`. The
/// incumbent throws on some other shapes and builds odd schemas from the
/// rest; this port refuses them all (`Refusal::Schema`), which stalls.
pub fn rules(dimension_rules: &Value, canonical_order: &Value) -> Result<Rules, Refusal> {
    let mut parsed = Vec::new();
    for rule in dimension_rules
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
    {
        let Value::Object(rule) = rule else {
            return Err(Refusal::Schema);
        };
        parsed.push(Rule {
            dimension_id: dimension_id(rule)?,
            required: rule.get("required").cloned(),
            applies_when: clauses(rule.get("appliesWhen"))?,
            allowed: strings(rule.get("allowedOptionIds"))?,
        });
    }
    let canonical = canonical_order
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    Ok(Rules {
        rules: parsed,
        canonical,
    })
}

impl Rules {
    /// The dimension ids whose names are read: each rule's, then each
    /// clause's, then the order's, first occurrence kept.
    pub fn dimension_ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = Vec::new();
        let all = self
            .rules
            .iter()
            .map(|r| &r.dimension_id)
            .chain(
                self.rules
                    .iter()
                    .flat_map(|r| r.applies_when.iter().map(|c| &c.dimension_id)),
            )
            .chain(self.canonical.iter());
        for id in all {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        ids
    }

    /// The option ids whose details are read: per rule, its allowed options
    /// then its clauses' options, repeats kept.
    pub fn option_ids(&self) -> Vec<String> {
        self.rules
            .iter()
            .flat_map(|r| {
                r.allowed
                    .iter()
                    .chain(r.applies_when.iter().flat_map(|c| c.option_ids.iter()))
                    .cloned()
            })
            .collect()
    }
}

/// The schema `buildVersionSchema` returns, up to member order.
pub fn build(
    rules: &Rules,
    names: &HashMap<String, String>,
    choices: &HashMap<String, Choice>,
) -> Value {
    let name = |id: &String| names.get(id).unwrap_or(id).clone();
    let canonical: Vec<Value> = rules
        .canonical
        .iter()
        .map(|id| json!({ "dimensionId": id, "dimensionName": name(id) }))
        .collect();
    let dimensions: Vec<Value> = rules
        .rules
        .iter()
        .map(|rule| {
            let mut dimension = Map::new();
            dimension.insert("dimensionId".into(), json!(rule.dimension_id));
            dimension.insert("dimensionName".into(), json!(name(&rule.dimension_id)));
            if let Some(required) = &rule.required {
                dimension.insert("required".into(), required.clone());
            }
            dimension.insert("appliesWhen".into(), applicability(&rule.applies_when));
            dimension.insert(
                "allowedOptions".into(),
                rule.allowed
                    .iter()
                    .map(|id| option(id, choices.get(id)))
                    .collect(),
            );
            Value::Object(dimension)
        })
        .collect();
    json!({ "canonicalDimensionOrder": canonical, "dimensions": dimensions })
}

/// One allowed option: its row's details, each falling back as the
/// incumbent's `??` chain does, and its clauses when it has any.
fn option(id: &str, detail: Option<&Choice>) -> Value {
    let code = detail.and_then(|d| d.code.clone());
    let label = detail.and_then(|d| d.label.clone());
    // `detail?.label_i18n ?? coerceLocalizedTextMap(detail?.label ?? optionId)`
    let label_i18n = match detail.map(|d| &d.label_i18n) {
        Some(value) if !value.is_null() => value.clone(),
        _ => text::to_json(&text::from_string(label.as_deref().unwrap_or(id))),
    };
    let mut option = json!({
        "optionId": id,
        "code": code.clone().unwrap_or_else(|| id.to_owned()),
        "label_i18n": label_i18n,
        "label": label.or(code).unwrap_or_else(|| id.to_owned()),
    });
    if let Some(detail) = detail.filter(|d| !d.applies_when.is_empty()) {
        option["appliesWhen"] = applicability(&detail.applies_when);
    }
    option
}

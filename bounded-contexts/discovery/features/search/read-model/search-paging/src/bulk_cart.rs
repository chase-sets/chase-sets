//! The read-only bulk cart preview. The caller supplies the visible lexical
//! rows and the product-schema rows from the fixed, bound lookup below.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    Binding, DimensionFilter, js_whitespace,
    lexical::{
        LexicalPlan, LexicalRankTransport, LexicalRequest, PlanError, SearchTerms, Statement,
    },
};

const PREVIEW_LIMIT: usize = 250;

/// The preview ignores client paging, asks for a total, and still passes through
/// the incumbent lexical planner's 200-row clamp. It does not load facets.
pub fn plan_search(
    request: &mut LexicalRequest,
    terms: Option<&SearchTerms>,
    rank_transport: LexicalRankTransport,
) -> Result<LexicalPlan, PlanError> {
    request.paging.limit = Some((PREVIEW_LIMIT + 1) as f64);
    request.paging.offset = Some(0.0);
    request.paging.cursor = None;
    request.paging.include_total = true;
    LexicalPlan::compile_for_rank_transport(request, terms, None, false, rank_transport)
}

#[derive(Debug, Deserialize, Serialize)]
struct Identity {
    catalog_item_id: String,
    slug: String,
    title: String,
    card_variant: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ItemRow {
    #[serde(flatten)]
    identity: Identity,
    subtitle: Option<String>,
    blueprint_id: Option<String>,
    image_urls: Value,
    product_asset_sets: Value,
}

#[derive(Debug, Deserialize)]
pub struct SchemaRow {
    blueprint_id: String,
    dimension_id: String,
    dimension_name: String,
    required: bool,
    applies_when: Vec<Clause>,
    option_id: Option<String>,
    option_label: Option<String>,
    option_applies_when: Option<Vec<Clause>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Clause {
    dimension_id: String,
    option_ids: Vec<String>,
}

/// Every clause's dimension has one of the clause's options chosen.
fn applies<'a>(clauses: &[Clause], choice: impl Fn(&str) -> Option<&'a str>) -> bool {
    clauses.iter().all(|clause| {
        choice(&clause.dimension_id)
            .is_some_and(|id| clause.option_ids.iter().any(|allowed| allowed == id))
    })
}

#[derive(Serialize)]
struct Line {
    #[serde(flatten)]
    identity: Identity,
    subtitle: Option<String>,
    image_url: Option<String>,
    image_srcset: Option<String>,
    image_loading_url: Option<String>,
    image_loading_alt: Option<String>,
    image_loading_srcset: Option<String>,
    product_id: String,
    selected_options: Vec<SelectedOption>,
    product_summary: Option<String>,
    quantity: u8,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SelectedOption {
    dimension_id: String,
    option_id: String,
}

#[derive(Serialize)]
enum SkipReason {
    #[serde(rename = "product-options-required")]
    Required,
    #[serde(rename = "invalid-product-selection")]
    Invalid,
}

#[derive(Serialize)]
struct SkippedItem {
    #[serde(flatten)]
    identity: Identity,
    reason: SkipReason,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    total_matches: Option<f64>,
    eligible_count: usize,
    skipped_count: usize,
    over_limit: bool,
    limit: usize,
    lines: Vec<Line>,
    skipped_items: Vec<SkippedItem>,
}

pub struct PreviewPage {
    items: Vec<ItemRow>,
    total: Option<f64>,
    over_limit: bool,
}

impl PreviewPage {
    pub fn new(mut items: Vec<ItemRow>, total: Option<f64>) -> Self {
        let over_limit = total.unwrap_or(items.len() as f64) > PREVIEW_LIMIT as f64;
        items.truncate(PREVIEW_LIMIT);
        Self {
            items,
            total,
            over_limit,
        }
    }

    pub fn schema_statement(&self) -> Option<Statement> {
        let mut seen = HashSet::new();
        let ids = self
            .items
            .iter()
            .filter_map(|item| item.blueprint_id.as_ref())
            .filter(|id| !id.is_empty() && seen.insert(*id))
            .cloned()
            .collect::<Vec<_>>();
        (!ids.is_empty()).then(|| Statement {
            kind: None,
            sql: SCHEMA_SQL.into(),
            bindings: vec![Binding::TextArray(ids)],
        })
    }

    pub fn assemble(self, schema_rows: Vec<SchemaRow>, filters: &[DimensionFilter]) -> Preview {
        let schemas = schemas(&schema_rows);
        let mut choices: HashMap<&str, Option<&str>> = HashMap::new();
        for filter in filters {
            let dimension = filter.dimension_id.trim_matches(js_whitespace);
            let option = filter.option_id.trim_matches(js_whitespace);
            if dimension.is_empty() || option.is_empty() {
                continue;
            }
            choices
                .entry(dimension)
                .and_modify(|selection| {
                    if *selection != Some(option) {
                        *selection = None;
                    }
                })
                .or_insert(Some(option));
        }
        let mut lines = Vec::new();
        let mut skipped_items = Vec::new();
        for item in self.items {
            let dimensions = item
                .blueprint_id
                .as_deref()
                .and_then(|id| schemas.get(id))
                .map(Vec::as_slice)
                .unwrap_or_default();
            match resolve_line(item, dimensions, &choices) {
                Ok(line) => lines.push(line),
                Err(skipped) => skipped_items.push(*skipped),
            }
        }
        Preview {
            total_matches: self.total,
            eligible_count: lines.len(),
            skipped_count: skipped_items.len(),
            over_limit: self.over_limit,
            limit: PREVIEW_LIMIT,
            lines,
            skipped_items,
        }
    }
}

const SCHEMA_SQL: &str = "SELECT
       rule.blueprint_id,
       rule.dimension_id,
       dimension.name AS dimension_name,
       dimension.value_kind,
       rule.required,
       rule.allowed_option_ids,
       rule.applies_when,
       rule.display_order AS dimension_display_order,
       option.option_id,
       option.code AS option_code,
       option.label AS option_label,
       option.display_order AS option_display_order,
       option.numeric_value,
       option.applies_when AS option_applies_when
     FROM discovery_search_catalog_blueprint_dimensions AS rule
     INNER JOIN discovery_search_catalog_dimensions AS dimension
       ON dimension.dimension_id = rule.dimension_id
     LEFT JOIN LATERAL jsonb_array_elements_text(rule.allowed_option_ids) WITH ORDINALITY AS allowed(option_id, allowed_order)
       ON true
     LEFT JOIN discovery_search_catalog_dimension_options AS option
       ON option.option_id = allowed.option_id
      AND option.dimension_id = rule.dimension_id
      AND option.status = 'active'
     WHERE rule.blueprint_id = ANY($1::text[])
     ORDER BY rule.blueprint_id ASC, rule.display_order ASC, allowed.allowed_order ASC, option.display_order ASC, option.label ASC";

struct Dimension<'a> {
    rule: &'a SchemaRow,
    options: Vec<&'a SchemaRow>,
}

fn schemas(rows: &[SchemaRow]) -> HashMap<&str, Vec<Dimension<'_>>> {
    let mut by_blueprint: HashMap<&str, Vec<Dimension<'_>>> = HashMap::new();
    for row in rows {
        let dimensions = by_blueprint.entry(&row.blueprint_id).or_default();
        let dimension = match dimensions
            .iter()
            .position(|entry| entry.rule.dimension_id == row.dimension_id)
        {
            Some(index) => {
                dimensions[index].rule = row;
                &mut dimensions[index]
            }
            None => {
                dimensions.push(Dimension {
                    rule: row,
                    options: Vec::new(),
                });
                dimensions.last_mut().expect("just appended dimension")
            }
        };
        if row.option_id.as_ref().is_some_and(|id| !id.is_empty())
            && row
                .option_label
                .as_ref()
                .is_some_and(|label| !label.is_empty())
        {
            dimension.options.push(row);
        }
    }
    by_blueprint
}

fn resolve_line(
    item: ItemRow,
    dimensions: &[Dimension<'_>],
    choices: &HashMap<&str, Option<&str>>,
) -> Result<Line, Box<SkippedItem>> {
    let mut keys = Vec::new();
    let mut selected_options: Vec<SelectedOption> = Vec::new();
    let mut guards = Vec::new();
    let mut descriptions = Vec::new();
    let choice = |id: &str| choices.get(id).copied().flatten();
    let does_not_match = |identity, rule: &SchemaRow| {
        Box::new(SkippedItem {
            identity,
            reason: SkipReason::Invalid,
            message: format!("{} does not match this item.", rule.dimension_name),
        })
    };
    for dimension in dimensions {
        let rule = dimension.rule;
        let active = applies(&rule.applies_when, choice);
        let selected = if active {
            choice(&rule.dimension_id)
        } else {
            None
        };
        let id = match selected {
            Some(id) => {
                let Some(option) = dimension
                    .options
                    .iter()
                    .find(|row| row.option_id.as_deref() == Some(id))
                else {
                    return Err(does_not_match(item.identity, rule));
                };
                let label = option
                    .option_label
                    .as_deref()
                    .expect("accepted options have a label");
                descriptions.push(format!("{}: {label}", rule.dimension_name));
                guards.push((
                    rule,
                    option.option_applies_when.as_deref().unwrap_or_default(),
                ));
                selected_options.push(SelectedOption {
                    dimension_id: rule.dimension_id.clone(),
                    option_id: id.to_owned(),
                });
                id
            }
            None if active && rule.required => {
                return Err(Box::new(SkippedItem {
                    identity: item.identity,
                    reason: SkipReason::Required,
                    message: format!(
                        "{} is required before this item can be added.",
                        rule.dimension_name
                    ),
                }));
            }
            None => "-",
        };
        keys.push(format!("{}:{id}", rule.dimension_id));
    }
    let selected = |id: &str| {
        let chosen = selected_options
            .iter()
            .find(|entry| entry.dimension_id == id);
        chosen.map(|entry| entry.option_id.as_str())
    };
    if let Some((rule, _)) = guards
        .iter()
        .find(|(_, clauses)| !applies(clauses, selected))
    {
        return Err(does_not_match(item.identity, rule));
    }
    let (image_url, image_srcset) = thumbnail(&item);
    Ok(Line {
        product_id: format!("{}::{}", item.identity.catalog_item_id, keys.join("|")),
        identity: item.identity,
        subtitle: item.subtitle,
        image_url,
        image_srcset,
        image_loading_url: None,
        image_loading_alt: None,
        image_loading_srcset: None,
        selected_options,
        product_summary: (!descriptions.is_empty()).then(|| descriptions.join(", ")),
        quantity: 1,
    })
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn text(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|value| !value.trim_matches(js_whitespace).is_empty())
}

fn positive_number(value: &Value) -> Option<f64> {
    let number = match value {
        Value::Number(number) => number.as_f64()?,
        Value::Bool(true) => 1.0,
        Value::String(value) => {
            let value = value.trim_matches(js_whitespace);
            let radix = match value.get(..2) {
                Some("0x" | "0X") => Some(16),
                Some("0o" | "0O") => Some(8),
                Some("0b" | "0B") => Some(2),
                _ => None,
            };
            match radix {
                Some(radix) => value[2..].chars().try_fold(0.0, |number, digit| {
                    digit
                        .to_digit(radix)
                        .map(|digit| number * f64::from(radix) + f64::from(digit))
                })?,
                None => value.parse().ok()?,
            }
        }
        Value::Array(items) if items.len() == 1 && !items[0].is_boolean() => {
            positive_number(&items[0])?
        }
        _ => return None,
    };
    (number.is_finite() && number > 0.0).then_some(number)
}

fn thumbnail(item: &ItemRow) -> (Option<String>, Option<String>) {
    for set in array(&item.product_asset_sets) {
        let mut variants = array(&set["variants"])
            .iter()
            .filter(|variant| text(&variant["role"]) == Some("thumbnail"))
            .collect::<Vec<_>>();
        variants.sort_by(|left, right| {
            let width = |variant: &Value| positive_number(&variant["width"]).unwrap_or(0.0);
            width(left).total_cmp(&width(right))
        });
        let preferred = variants
            .iter()
            .find(|variant| positive_number(&variant["density"]) == Some(1.0))
            .or_else(|| variants.first());
        if let Some(source) = preferred.and_then(|variant| text(&variant["publicUrl"])) {
            let srcset = variants
                .iter()
                .filter_map(|variant| {
                    let url = text(&variant["publicUrl"])?;
                    let width = positive_number(&variant["width"])?;
                    Some(format!(
                        "{url} {}w",
                        ryu_js::Buffer::new().format_finite(width)
                    ))
                })
                .collect::<Vec<_>>()
                .join(", ");
            return (
                Some(source.to_owned()),
                (!srcset.is_empty()).then_some(srcset),
            );
        }
    }
    (
        array(&item.image_urls)
            .iter()
            .find_map(Value::as_str)
            .map(str::to_owned),
        None,
    )
}

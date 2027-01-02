//! Decodes one stored Catalog fact into the incumbent handler's writes, in
//! order, and the page refresh that follows them. Pure: the caller runs them.
use crate::sql;
use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use chase_sets_discovery_search_projection::Text;
use chase_sets_projection_runner::{Fact, js};
use indexmap::IndexMap;
use serde_json::{Map, Value, json};

/// A placeholder value as node-postgres sends it: SQL NULL for null and
/// undefined, otherwise text that PostgreSQL parses for the placeholder's type
/// exactly as it parses the incumbent's bind.
#[derive(Debug, Clone, PartialEq)]
pub enum Bind {
    Null,
    Text(String),
}

#[derive(Debug, PartialEq)]
pub enum Refusal {
    /// The incumbent throws a plain error, which quarantines the stream.
    WrongStream,
    /// A shape this port does not reproduce. The group stalls until an
    /// operator hands it back: the incumbent then applies the fact (a numeric
    /// bind) or throws and quarantines its stream (a non-string `subtitle`, a
    /// non-array `lines` or `optionIds`).
    Payload(&'static str),
}

#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub binds: Vec<Bind>,
}

/// `rememberSlugRedirect`: the slug read before the writes, compared after.
#[derive(Debug, PartialEq)]
pub struct Redirect {
    pub entity_kind: &'static str,
    pub entity_id: String,
    pub current: &'static str,
    pub next_slug: String,
}

/// The incumbent's refresh after the writes. `Item` refreshes one page
/// outside any cascade; the others fan out through one bounded cascade site.
#[derive(Debug, PartialEq)]
pub enum Refresh {
    None,
    Item(String),
    Blueprint(String),
    Category(String),
    Field(String),
    Reference(String),
    Dimension(String),
    /// One option of a Dimension, which only items of a Blueprint that allows it show.
    Option(String),
}

#[derive(Debug, PartialEq)]
pub struct Plan {
    pub redirect: Option<Redirect>,
    pub statements: Vec<Statement>,
    pub refresh: Refresh,
    pub recorded_at: String,
}

/// node-postgres's `prepareValue` for a value read from the payload. An array
/// would become a PostgreSQL array literal, which this port does not build.
pub(crate) fn node(value: Option<&Value>) -> Result<Bind, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => Bind::Null,
        Some(Value::String(s)) => Bind::Text(s.clone()),
        Some(Value::Bool(b)) => Bind::Text(b.to_string()),
        Some(v @ (Value::Number(_) | Value::Object(_))) => Bind::Text(js::stringify(v)),
        Some(Value::Array(_)) => return Err(Refusal::Payload("array bind")),
    })
}

/// `JSON.stringify(value)` bound as text: undefined binds SQL NULL.
pub(crate) fn json(value: Option<&Value>) -> Bind {
    value.map_or(Bind::Null, |v| Bind::Text(js::stringify(v)))
}

pub(crate) fn text(value: &str) -> Bind {
    Bind::Text(value.to_owned())
}

/// JavaScript's `<` on strings: UTF-16 code units, so a supplementary
/// character sorts before U+E000 to U+FFFF.
pub fn js_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// JavaScript truthiness of a payload member; undefined is falsy.
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| !v.is_null())
}

fn string<'a>(data: &'a Value, key: &'static str) -> Result<&'a str, Refusal> {
    data.get(key)
        .and_then(Value::as_str)
        .ok_or(Refusal::Payload(key))
}

fn stream<'a>(fact: &'a Fact, prefix: &str) -> Result<&'a str, Refusal> {
    fact.stream.strip_prefix(prefix).ok_or(Refusal::WrongStream)
}

/// `coerceLocalizedTextMap` then `resolveLocalizedText`.
fn localized(value: Option<&Value>) -> Result<Text, Refusal> {
    Text::decode(value.unwrap_or(&Value::Null)).map_err(|_| Refusal::Payload("localized text"))
}

/// `localizedTextMap(value)`: `{ defaultLocale: "en", values: value ? { en: value } : {} }`.
pub(crate) fn localized_map(value: Option<&Value>) -> Value {
    let values = match value {
        Some(v) if truthy(Some(v)) => json!({ "en": v }),
        _ => json!({}),
    };
    json!({ "defaultLocale": "en", "values": values })
}

/// `coerceDimensionOptionLabel(label ?? labels)`.
fn option_label(data: &Value) -> Result<Text, Refusal> {
    let value = present(data.get("label")).or(data.get("labels"));
    let Some(Value::Array(entries)) = value else {
        return localized(value);
    };
    // Object.fromEntries: a repeated locale keeps its first position.
    let mut values = Map::new();
    for entry in entries {
        if let (Some(Value::String(locale)), Some(Value::String(label))) =
            (entry.get("locale"), entry.get("value"))
        {
            values.insert(locale.clone(), Value::String(label.clone()));
        }
    }
    localized(Some(&json!({ "defaultLocale": "en", "values": values })))
}

/// `value ?? fallback` as node-postgres binds it.
fn or_text(value: Option<&Value>, fallback: &str) -> Result<Bind, Refusal> {
    match present(value) {
        None => Ok(text(fallback)),
        some => node(some),
    }
}

fn array_or_empty(value: Option<&Value>) -> Bind {
    match value {
        Some(v @ Value::Array(_)) => json(Some(v)),
        _ => text("[]"),
    }
}

/// `JSON.stringify(value ?? {})`.
fn object_or_empty(value: Option<&Value>) -> Bind {
    json(Some(present(value).unwrap_or(&json!({}))))
}

/// `jsonOrNull(value)`.
fn json_or_null(value: Option<&Value>) -> Bind {
    json(present(value))
}

fn are_texts(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|all| all.iter().all(Value::is_string))
}

/// What an `appliesWhen` holds.
fn are_clauses(value: &Value) -> bool {
    let is_clause = |clause: &Value| {
        clause.get("dimensionId").is_some_and(Value::is_string)
            && present(clause.get("optionIds")).is_none_or(are_texts)
    };
    value
        .as_array()
        .is_some_and(|all| all.iter().all(is_clause))
}

fn are_rules(value: &Value) -> bool {
    let is_rule = |rule: &Value| {
        rule.get("dimensionId").is_some_and(Value::is_string)
            && present(rule.get("allowedOptionIds")).is_none_or(are_texts)
            && present(rule.get("appliesWhen")).is_none_or(are_clauses)
    };
    value.as_array().is_some_and(|all| all.iter().all(is_rule))
}

/// The option an event stores, if nothing in the event can keep it from being applied.
pub fn stored_option(fact: &Fact) -> Option<&str> {
    let plan = plan(fact).ok()?;
    let Refresh::Option(id) = &plan.refresh else {
        return None;
    };
    let whole = |v: &Value| v.as_i64().is_some_and(|n| i32::try_from(n).is_ok());
    let data = &fact.payload;
    let is_sound = data.get("code").is_some_and(Value::is_string)
        && present(data.get("displayOrder")).is_none_or(whole)
        && present(data.get("numericValue")).is_none_or(Value::is_number)
        && present(data.get("appliesWhen")).is_none_or(are_clauses)
        && !js::stringify(data).contains("\\u0000");
    data.get("optionId")?
        .as_str()
        .filter(|option| is_sound && *option == id.as_str())
}

/// Whether the event refreshes all items of its Blueprint, and nothing in it can keep it
/// from being applied.
pub fn refreshes_blueprint(fact: &Fact) -> bool {
    let data = &fact.payload;
    let is_sound = match fact.kind.as_str() {
        "catalog.blueprint.dimensions-set" => are_rules(&data["dimensionRules"]),
        "catalog.blueprint.product-resolution-rules-set" => {
            data["canonicalDimensionOrder"].is_array()
        }
        _ => true,
    };
    is_sound
        && plan(fact).is_ok_and(|plan| matches!(plan.refresh, Refresh::Blueprint(_)))
        && !js::stringify(data).contains("\\u0000")
}

pub fn plan(fact: &Fact) -> Result<Plan, Refusal> {
    let data = &fact.payload;
    let get = |key: &str| data.get(key);
    let at = || text(&fact.recorded_at);
    let mut statements = Vec::new();
    let mut add = |sql: &'static str, binds: Vec<Bind>| statements.push(Statement { sql, binds });
    let mut redirect = None;
    let item = || stream(fact, "catalog.item-");
    let refresh = match fact.kind.as_str() {
        "catalog.catalog-item.created" => {
            let id = string(data, "itemId")?;
            let title = localized(get("title"))?;
            let subtitle = truthy(get("subtitle"))
                .then(|| localized(get("subtitle")))
                .transpose()?;
            let description = localized(get("description"))?;
            let slug = create_marketplace_slug(
                &[
                    Some(&title.resolved),
                    subtitle.as_ref().map(|s| s.resolved.as_str()),
                ],
                id,
            );
            add(
                sql::CREATE_ITEM,
                vec![
                    text(id),
                    Bind::Text(slug),
                    or_text(get("languageCode"), "en")?,
                    json(Some(&title.map)),
                    Bind::Text(title.resolved),
                    subtitle.as_ref().map_or(Bind::Null, |s| json(Some(&s.map))),
                    subtitle.map_or(Bind::Null, |s| Bind::Text(s.resolved)),
                    json(Some(&description.map)),
                    Bind::Text(description.resolved),
                    text("draft"),
                    at(),
                ],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.blueprint-assigned" => {
            let id = item()?;
            add(
                sql::ASSIGN_BLUEPRINT,
                vec![node(get("blueprintId"))?, at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.field-value-set" => {
            let id = item()?;
            // `{ fieldId, value }`: JSON.stringify omits an undefined member.
            let mut element = Map::new();
            for key in ["fieldId", "value"] {
                if let Some(v) = get(key) {
                    element.insert(key.into(), v.clone());
                }
            }
            add(
                sql::SET_FIELD,
                vec![
                    node(get("fieldId"))?,
                    json(Some(&Value::Object(element))),
                    at(),
                    text(id),
                ],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.field-value-cleared" => {
            let id = item()?;
            add(
                sql::CLEAR_FIELD,
                vec![node(get("fieldId"))?, at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.category-assigned" => {
            let id = item()?;
            add(
                sql::ASSIGN_CATEGORY,
                vec![json(get("categoryId")), at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.category-removed" => {
            let id = item()?;
            add(
                sql::REMOVE_CATEGORY,
                vec![json(get("categoryId")), at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        kind @ ("catalog.catalog-item.published"
        | "catalog.catalog-item.retired"
        | "catalog.catalog-item.archived") => {
            let id = item()?;
            let status = if kind == "catalog.catalog-item.published" {
                "active"
            } else {
                "archived"
            };
            add(sql::ITEM_STATUS, vec![text(status), at(), text(id)]);
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.display-identity-resolved" => {
            let id = string(data, "catalogItemId")?;
            let title = string(data, "title")?;
            // `input.subtitle?.trim() || null`
            let subtitle = match present(get("subtitle")) {
                None => None,
                Some(Value::String(s)) => Some(js::trim(s)).filter(|s| !s.is_empty()),
                Some(_) => return Err(Refusal::Payload("subtitle")),
            };
            let slug = create_marketplace_slug(&[Some(title), subtitle], id);
            let badges = match get("badges") {
                Some(v @ Value::Array(_)) => json(Some(v)),
                _ => text("[]"),
            };
            add(
                sql::DISPLAY,
                vec![
                    text(id),
                    Bind::Text(slug.clone()),
                    or_text(get("languageCode"), "en")?,
                    json(Some(&Text::plain(title.into()).map)),
                    text(title),
                    subtitle.map_or(Bind::Null, |s| json(Some(&Text::plain(s.into()).map))),
                    subtitle.map_or(Bind::Null, text),
                    badges,
                    at(),
                ],
            );
            redirect = Some(Redirect {
                entity_kind: "item",
                entity_id: id.into(),
                current: sql::ITEM_SLUG,
                next_slug: slug,
            });
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.metadata-revised" => {
            let id = item()?;
            let description = localized(get("description"))?;
            add(
                sql::DESCRIPTION,
                vec![
                    json(Some(&description.map)),
                    Bind::Text(description.resolved),
                    at(),
                    text(id),
                ],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.tags-set" => {
            let id = item()?;
            add(sql::TAGS, vec![json(get("tags")), at(), text(id)]);
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.image-urls-set" => {
            let id = item()?;
            add(
                sql::IMAGE_URLS,
                vec![json(get("imageUrls")), at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.product-asset-sets-set" => {
            let id = item()?;
            add(
                sql::PRODUCT_ASSET_SETS,
                vec![array_or_empty(get("productAssetSets")), at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.image-fallback-set" => {
            let id = item()?;
            add(
                sql::IMAGE_FALLBACK,
                vec![node(get("imageFallback"))?, at(), text(id)],
            );
            Refresh::Item(id.into())
        }
        "catalog.catalog-item.image-fallback-cleared" => {
            let id = item()?;
            add(sql::IMAGE_FALLBACK, vec![Bind::Null, at(), text(id)]);
            Refresh::Item(id.into())
        }
        "catalog.product-contents.resolved" => {
            let Some(Value::Array(lines)) = get("lines") else {
                return Err(Refusal::Payload("lines"));
            };
            add(
                sql::DELETE_CONTENTS,
                vec![
                    node(get("containerCatalogItemId"))?,
                    node(get("containerProductId"))?,
                ],
            );
            for line in lines {
                if !line.is_object() {
                    return Err(Refusal::Payload("line"));
                }
                let field = |key: &str| line.get(key);
                let display = match present(field("contentTypeDisplayName")) {
                    Some(v) => json(Some(v)),
                    None => json(Some(&localized_map(field("contentTypeId")))),
                };
                let policy = if truthy(field("inclusionPolicyDisplayName")) {
                    json(field("inclusionPolicyDisplayName"))
                } else {
                    Bind::Null
                };
                add(
                    sql::CONTENT_LINE,
                    vec![
                        node(field("lineId"))?,
                        node(field("containerCatalogItemId"))?,
                        json_or_null(field("containerSelectedOptions")),
                        node(field("containerProductId"))?,
                        node(field("containedCatalogItemId"))?,
                        json_or_null(field("containedSelectedOptions")),
                        node(field("containedProductId"))?,
                        node(field("quantity"))?,
                        node(field("contentTypeId"))?,
                        display,
                        node(field("inclusionPolicyId"))?,
                        policy,
                        object_or_empty(field("provenance")),
                        node(field("resolutionStatus"))?,
                        node(field("targetLifecycleStatus"))?,
                        node(get("resolvedFactHash"))?,
                        node(get("resolverVersion"))?,
                        node(get("resolvedAt"))?,
                        at(),
                    ],
                );
            }
            Refresh::None
        }
        "catalog.blueprint.created" => {
            let name = localized(get("name"))?.resolved;
            add(
                sql::BLUEPRINT,
                vec![node(get("blueprintId"))?, Bind::Text(name), at()],
            );
            Refresh::None
        }
        kind @ ("catalog.blueprint.revised"
        | "catalog.blueprint.dimensions-set"
        | "catalog.blueprint.product-resolution-rules-set"
        | "catalog.blueprint.published") => {
            let id = stream(fact, "catalog.blueprint-")?;
            match kind {
                "catalog.blueprint.revised" => {
                    let name = localized(get("name"))?.resolved;
                    add(sql::BLUEPRINT, vec![text(id), Bind::Text(name), at()]);
                }
                "catalog.blueprint.dimensions-set" => add(
                    sql::DIMENSION_RULES,
                    vec![text(id), json(get("dimensionRules")), at()],
                ),
                "catalog.blueprint.product-resolution-rules-set" => add(
                    sql::DIMENSION_ORDER,
                    vec![text(id), json(get("canonicalDimensionOrder")), at()],
                ),
                _ => {}
            }
            Refresh::Blueprint(id.into())
        }
        kind @ ("catalog.category.created" | "catalog.category.revised") => {
            let revision = kind == "catalog.category.revised";
            let id = if revision {
                stream(fact, "catalog.category-")?
            } else {
                string(data, "categoryId")?
            };
            let name = localized(get("name"))?.resolved;
            let slug = create_marketplace_slug(&[Some(&name)], id);
            add(
                sql::CATEGORY,
                vec![text(id), Bind::Text(slug.clone()), Bind::Text(name), at()],
            );
            if !revision {
                Refresh::None
            } else {
                redirect = Some(Redirect {
                    entity_kind: "category",
                    entity_id: id.into(),
                    current: sql::CATEGORY_SLUG,
                    next_slug: slug,
                });
                Refresh::Category(id.into())
            }
        }
        // Subscribed, with no incumbent handler: the runner never claims them.
        "catalog.category.published"
        | "catalog.category.deprecated"
        | "catalog.category.archived" => Refresh::None,
        kind @ ("catalog.field.created" | "catalog.field.configured") => {
            let id = if kind == "catalog.field.created" {
                string(data, "fieldId")?
            } else {
                stream(fact, "catalog.field-")?
            };
            let name = localized(get("name"))?.resolved;
            add(sql::FIELD, vec![text(id), Bind::Text(name), at()]);
            Refresh::Field(id.into())
        }
        kind @ ("catalog.reference-record.created" | "catalog.reference-record.revised") => {
            let created = kind == "catalog.reference-record.created";
            let id = if created {
                string(data, "referenceRecordId")?
            } else {
                stream(fact, "catalog.reference-record-")?
            };
            let mut binds = vec![
                text(id),
                node(get("typeKey"))?,
                node(get("key"))?,
                Bind::Text(localized(get("name"))?.resolved),
                object_or_empty(get("attributes")),
                array_or_empty(get("relationships")),
            ];
            if created {
                binds.push(text("draft"));
            }
            binds.push(at());
            add(
                if created {
                    sql::CREATE_REFERENCE
                } else {
                    sql::REVISE_REFERENCE
                },
                binds,
            );
            Refresh::Reference(id.into())
        }
        kind @ ("catalog.reference-record.published"
        | "catalog.reference-record.deprecated"
        | "catalog.reference-record.archived") => {
            let id = stream(fact, "catalog.reference-record-")?;
            let status = match kind {
                "catalog.reference-record.published" => "active",
                "catalog.reference-record.deprecated" => "deprecated",
                _ => "archived",
            };
            add(sql::REFERENCE_STATUS, vec![text(status), at(), text(id)]);
            Refresh::Reference(id.into())
        }
        "catalog.dimension.created" => {
            let id = string(data, "dimensionId")?;
            add(
                sql::CREATE_DIMENSION,
                vec![
                    text(id),
                    Bind::Text(localized(get("name"))?.resolved),
                    or_text(get("valueKind"), "unordered")?,
                    at(),
                ],
            );
            Refresh::Dimension(id.into())
        }
        "catalog.dimension.revised" => {
            let id = stream(fact, "catalog.dimension-")?;
            add(
                sql::REVISE_DIMENSION,
                vec![
                    text(id),
                    Bind::Text(localized(get("name"))?.resolved),
                    node(get("valueKind"))?,
                    at(),
                ],
            );
            Refresh::Dimension(id.into())
        }
        "catalog.dimension.option-added" | "catalog.dimension.option-revised" => {
            let id = stream(fact, "catalog.dimension-")?;
            let label = option_label(data)?;
            let mut binds = vec![
                node(get("optionId"))?,
                text(id),
                node(get("code"))?,
                json(Some(&label.map)),
                Bind::Text(label.resolved),
                or_text(get("displayOrder"), "0")?,
                node(get("numericValue"))?,
                at(),
            ];
            // An event without applicability keeps what is stored.
            let sql = match present(get("appliesWhen")) {
                None => sql::OPTION,
                clauses => {
                    binds.push(json(clauses));
                    sql::OPTION_WITH_APPLICABILITY
                }
            };
            add(sql, binds);
            match get("optionId") {
                Some(Value::String(option)) => Refresh::Option(option.clone()),
                _ => Refresh::Dimension(id.into()),
            }
        }
        "catalog.dimension.options-reordered" => {
            let id = stream(fact, "catalog.dimension-")?;
            let Some(Value::Array(options)) = get("optionIds") else {
                return Err(Refusal::Payload("optionIds"));
            };
            // new Map(ids.map((id, index) => [id, index])): first position, last index.
            let mut order = IndexMap::new();
            for (index, option) in options.iter().enumerate() {
                let option = option.as_str().ok_or(Refusal::Payload("optionIds"))?;
                order.insert(option, index);
            }
            for (option, index) in order {
                add(
                    sql::OPTION_ORDER,
                    vec![Bind::Text(index.to_string()), at(), text(id), text(option)],
                );
            }
            Refresh::Dimension(id.into())
        }
        _ => return Err(Refusal::Payload("event type")),
    };
    Ok(Plan {
        redirect,
        statements,
        refresh,
        recorded_at: fact.recorded_at.clone(),
    })
}

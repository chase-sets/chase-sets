use chase_sets_discovery_projection_slugs::{create_marketplace_slug, create_slug_base};
use indexmap::IndexMap;
use serde_json::{Value, json};

use crate::{
    CatalogTransportEvent,
    DecodeError::{InvalidPayload, UnknownEvent},
    Status, Text, Write,
    envelope::{Decoded, array, defaulted, text, truthy},
};

#[derive(Debug, PartialEq)]
pub struct DimensionRule {
    pub dimension_id: String,
    pub required: bool,
    pub allowed_option_ids: Vec<String>,
    pub applies_when: Vec<Value>,
    pub display_order: i32,
}

#[derive(Debug, PartialEq)]
pub struct OptionOrder {
    pub option_id: String,
    pub display_order: i32,
}

#[derive(Debug, PartialEq)]
pub struct Reference {
    pub type_key: String,
    pub key: String,
    pub slug: String,
    pub name: String,
    pub attributes: Value,
    pub relationships: Vec<Value>,
}

// Like new Map(array.map(...)): replace in first insertion order, but
// derive both value and display order from the last occurrence.
fn latest<'a>(
    data: &'a Value,
    field: &'static str,
    id_field: Option<&'static str>,
) -> Decoded<IndexMap<&'a str, (i32, &'a Value)>> {
    let mut rows = IndexMap::new();
    for (index, row) in data[field]
        .as_array()
        .ok_or(InvalidPayload(field))?
        .iter()
        .enumerate()
    {
        let id = match id_field {
            Some(key) => text(row, key)?,
            None => row.as_str().ok_or(InvalidPayload(field))?,
        };
        rows.insert(
            id,
            (
                i32::try_from(index).map_err(|_| InvalidPayload(field))?,
                row,
            ),
        );
    }
    Ok(rows)
}

fn rules(data: &Value) -> Decoded<Write> {
    Ok(Write::ReplaceDimensions(
        latest(data, "dimensionRules", Some("dimensionId"))?
            .into_iter()
            .map(|(id, (display_order, rule))| DimensionRule {
                dimension_id: id.into(),
                required: truthy(&rule["required"]),
                allowed_option_ids: array(&rule["allowedOptionIds"])
                    .iter()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect(),
                applies_when: array(&rule["appliesWhen"]).to_vec(),
                display_order,
            })
            .collect(),
    ))
}

fn reference(data: &Value) -> Decoded<Reference> {
    let type_key = text(data, "typeKey")?;
    let key = text(data, "key")?;
    let attributes = &data["attributes"];
    Ok(Reference {
        type_key: type_key.into(),
        key: key.into(),
        slug: if matches!(type_key, "set" | "expansion") {
            create_slug_base(key)
        } else {
            String::new()
        },
        name: Text::decode(&data["name"])?.resolved,
        attributes: if attributes.is_null() {
            json!({})
        } else {
            attributes.clone()
        },
        relationships: array(&data["relationships"]).to_vec(),
    })
}

fn option(data: &Value) -> Decoded<Write> {
    let display_order = match &data["displayOrder"] {
        Value::Null => 0,
        value => value
            .as_f64()
            .filter(|n| n.fract() == 0.0 && *n >= f64::from(i32::MIN) && *n <= f64::from(i32::MAX))
            .ok_or(InvalidPayload("displayOrder"))? as i32,
    };
    let numeric_value = match &data["numericValue"] {
        Value::Null => None,
        value => Some(value.as_f64().ok_or(InvalidPayload("numericValue"))?),
    };
    Ok(Write::UpsertOption {
        option_id: text(data, "optionId")?.into(),
        code: defaulted(data, "code", "")?,
        label: Text::decode(&data["label"])?.resolved,
        display_order,
        numeric_value,
        status: defaulted(data, "status", "active")?,
        applies_when: Some(&data["appliesWhen"]).filter(|v| !v.is_null()).cloned(),
    })
}

pub(crate) fn plan(event: &CatalogTransportEvent) -> Decoded<(&str, Write)> {
    let data = &event.data;
    let name = || Text::decode(&data["name"]).map(|t| t.resolved);
    let kind = event.event_type.as_str();
    Ok(match kind {
        "catalog.blueprint.created" => {
            (text(data, "blueprintId")?, Write::CreateBlueprint(name()?))
        }
        "catalog.blueprint.revised" => (
            event.stream_id("catalog.blueprint-")?,
            Write::ReviseBlueprint(name()?),
        ),
        "catalog.blueprint.dimensions-set" => {
            (event.stream_id("catalog.blueprint-")?, rules(data)?)
        }
        "catalog.field.created" | "catalog.field.configured" => {
            let id = if kind == "catalog.field.created" {
                text(data, "fieldId")?
            } else {
                event.stream_id("catalog.field-")?
            };
            let behavior = &data["behavior"];
            (
                id,
                Write::UpsertField {
                    key: defaulted(data, "key", "")?,
                    name: name()?,
                    value_type: defaulted(data, "valueType", "string")?,
                    filterable: truthy(&behavior["filterable"]),
                    searchable: truthy(&behavior["searchable"]),
                    sortable: truthy(&behavior["sortable"]),
                },
            )
        }
        "catalog.reference-record.created" => (
            text(data, "referenceRecordId")?,
            Write::CreateReference(reference(data)?),
        ),
        "catalog.reference-record.revised" => (
            event.stream_id("catalog.reference-record-")?,
            Write::ReviseReference(reference(data)?),
        ),
        "catalog.reference-record.published" => (
            event.stream_id("catalog.reference-record-")?,
            Write::ReferenceStatus(Status::Active),
        ),
        "catalog.reference-record.deprecated" => (
            event.stream_id("catalog.reference-record-")?,
            Write::ReferenceStatus(Status::Deprecated),
        ),
        "catalog.reference-record.archived" => (
            event.stream_id("catalog.reference-record-")?,
            Write::ReferenceStatus(Status::Archived),
        ),
        "catalog.dimension.created" | "catalog.dimension.revised" => {
            let id = if kind == "catalog.dimension.created" {
                text(data, "dimensionId")?
            } else {
                event.stream_id("catalog.dimension-")?
            };
            (
                id,
                Write::UpsertDimension {
                    name: name()?,
                    value_kind: defaulted(data, "valueKind", "unordered")?,
                },
            )
        }
        "catalog.dimension.option-added" | "catalog.dimension.option-revised" => {
            (event.stream_id("catalog.dimension-")?, option(data)?)
        }
        "catalog.dimension.options-reordered" => (
            event.stream_id("catalog.dimension-")?,
            Write::ReorderOptions(
                latest(data, "optionIds", None)?
                    .into_iter()
                    .map(|(id, (display_order, _))| OptionOrder {
                        option_id: id.into(),
                        display_order,
                    })
                    .collect(),
            ),
        ),
        "catalog.category.created" | "catalog.category.revised" => {
            let revision = kind == "catalog.category.revised";
            let id = if revision {
                event.stream_id("catalog.category-")?
            } else {
                text(data, "categoryId")?
            };
            let name = name()?;
            (
                id,
                Write::UpsertCategory {
                    slug: create_marketplace_slug(&[Some(&name)], id),
                    name,
                    revision,
                    position: event.position()?,
                },
            )
        }
        "catalog.category.published"
        | "catalog.category.deprecated"
        | "catalog.category.archived" => {
            let status = match kind {
                "catalog.category.published" => Status::Active,
                "catalog.category.deprecated" => Status::Deprecated,
                _ => Status::Archived,
            };
            (
                event.stream_id("catalog.category-")?,
                Write::CategoryStatus {
                    status,
                    position: event.position()?,
                },
            )
        }
        _ => return Err(UnknownEvent),
    })
}

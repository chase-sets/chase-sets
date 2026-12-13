//! Public contents and included-in rows. Labels use the incumbent's default English.

use std::fmt;

use serde::{
    Deserialize, Deserializer,
    de::{MapAccess, Visitor},
};
use serde_json::{Map, Value, json};

use crate::wire::{array, js_trim, string_array};

#[derive(Debug, PartialEq, Eq)]
pub enum InvalidContentsRow {
    NotAnObject,
    MissingField(&'static str),
    NullSelectedOption,
    LabelJson,
    LabelLocale,
}

fn project_options(value: Value) -> Result<Value, InvalidContentsRow> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    array(value)
        .into_iter()
        .map(|entry| {
            let mut option = Map::new();
            match entry {
                Value::Null => return Err(InvalidContentsRow::NullSelectedOption),
                Value::Object(mut row) => {
                    for field in ["dimensionId", "optionId"] {
                        if let Some(value) = row.remove(field) {
                            option.insert(field.into(), value);
                        }
                    }
                }
                _ => {} // JS property reads on non-null primitives omit both fields.
            }
            Ok(Value::Object(option))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Value::Array)
}

fn item_ref(row: &mut Map<String, Value>, prefix: &str) -> Value {
    let mut take = |field| {
        row.remove(&format!("{prefix}_{field}"))
            .unwrap_or(Value::Null)
    };
    let id = take("catalog_item_id");
    let slug = take("slug");
    let title = take("title");
    let status = take("status");
    if [&id, &slug, &title, &status]
        .iter()
        .any(|value| value.as_str().is_none_or(str::is_empty))
    {
        return Value::Null;
    }
    let fallback = take("image_fallback");
    json!({
        "catalog_item_id": id,
        "slug": slug,
        "title": title,
        "subtitle": take("subtitle"),
        "status": status,
        "image_urls": string_array(take("image_urls")),
        "product_asset_sets": array(take("product_asset_sets")),
        "image_fallback": if fallback.is_object() || fallback.is_array() { fallback } else { Value::Null },
    })
}

/// Keep the database JSON key order, even when differently cased keys normalize
/// to the same tag. Deserializing through a sorted JSON map would change the winner.
struct OrderedValues(Vec<(String, Value)>);

impl<'de> Deserialize<'de> for OrderedValues {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        struct Entries;
        impl<'de> Visitor<'de> for Entries {
            type Value = OrderedValues;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("localized label entries")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<OrderedValues, A::Error> {
                let mut entries = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    entries.push(entry);
                }
                Ok(OrderedValues(entries))
            }
        }
        input.deserialize_map(Entries)
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum LabelValues {
    Entries(OrderedValues),
    Other(Value),
}

#[derive(Deserialize)]
struct LabelObject {
    values: Option<LabelValues>,
}

fn english_locale(code: &str) -> Result<bool, InvalidContentsRow> {
    let mut parts = js_trim(code).split('-');
    let language = parts.next().unwrap_or_default().to_lowercase();
    if !(2..=3).contains(&language.len())
        || language == "jp"
        || !language.bytes().all(|c| c.is_ascii_lowercase())
    {
        return Err(InvalidContentsRow::LabelLocale);
    }
    let mut base_only = true;
    for (index, part) in parts.enumerate() {
        base_only = false;
        let units = part.encode_utf16().count();
        let normalized = if index == 0 && units == 4 {
            let mut chars = part.chars();
            let first = chars.next().expect("four UTF-16 units");
            format!("{}{}", first.to_uppercase(), chars.as_str().to_lowercase())
        } else if units == 2 {
            part.to_uppercase()
        } else {
            part.to_lowercase()
        };
        if !(2..=8).contains(&normalized.len())
            || !normalized.bytes().all(|c| c.is_ascii_alphanumeric())
        {
            return Err(InvalidContentsRow::LabelLocale);
        }
    }
    Ok(base_only && language == "en")
}

fn localized_label(field: Value) -> Result<Option<String>, InvalidContentsRow> {
    // The SELECT carries JSONB text to preserve object order through the row transport.
    let Value::String(raw) = field else {
        return if field.is_null() {
            Ok(None)
        } else {
            Err(InvalidContentsRow::LabelJson)
        };
    };
    if raw.trim_start().starts_with('{') {
        let object: LabelObject =
            serde_json::from_str(&raw).map_err(|_| InvalidContentsRow::LabelJson)?;
        let mut english = String::new();
        match object.values {
            Some(LabelValues::Entries(OrderedValues(values))) => {
                for (key, value) in values {
                    let Some(text) = value.as_str().map(js_trim).filter(|text| !text.is_empty())
                    else {
                        continue;
                    };
                    if english_locale(&key)? {
                        english = text.to_owned();
                    }
                }
            }
            Some(LabelValues::Other(Value::Array(values))) => {
                // Object.entries sees numeric keys on arrays; any usable string
                // therefore hits locale validation rather than becoming a label.
                if values
                    .iter()
                    .any(|entry| entry.as_str().is_some_and(|text| !js_trim(text).is_empty()))
                {
                    return Err(InvalidContentsRow::LabelLocale);
                }
            }
            _ => {}
        }
        return Ok(Some(english));
    }
    let other: Value = serde_json::from_str(&raw).map_err(|_| InvalidContentsRow::LabelJson)?;
    Ok(match other {
        Value::Null | Value::Bool(false) => None,
        Value::Number(number) if number.as_f64() == Some(0.0) => None,
        Value::String(text) if text.is_empty() => None,
        Value::String(text) => Some(js_trim(&text).to_owned()),
        _ => Some(String::new()),
    })
}

fn content_line(row: Value) -> Result<Value, InvalidContentsRow> {
    let Value::Object(mut row) = row else {
        return Err(InvalidContentsRow::NotAnObject);
    };
    let mut public = Map::new();
    for key in [
        "line_id",
        "container_catalog_item_id",
        "container_product_id",
        "contained_catalog_item_id",
        "contained_product_id",
        "quantity",
        "content_type_id",
        "inclusion_policy_id",
        "resolution_status",
        "target_lifecycle_status",
        "updated_at",
    ] {
        // Keep the ids in the source until the joined item refs have been shaped.
        let field = row
            .get(key)
            .ok_or(InvalidContentsRow::MissingField(key))?
            .clone();
        public.insert(key.into(), field);
    }
    for field in ["container_selected_options", "contained_selected_options"] {
        public.insert(
            field.into(),
            project_options(row.remove(field).unwrap_or(Value::Null))?,
        );
    }
    public.insert("container_item".into(), item_ref(&mut row, "container"));
    public.insert("contained_item".into(), item_ref(&mut row, "contained"));
    let content_label = localized_label(
        row.remove("content_type_display_name")
            .unwrap_or(Value::Null),
    )?;
    let inclusion_label = localized_label(
        row.remove("inclusion_policy_display_name")
            .unwrap_or(Value::Null),
    )?;
    public.insert(
        "content_type_label".into(),
        content_label.unwrap_or_default().into(),
    );
    public.insert(
        "inclusion_policy_label".into(),
        inclusion_label.map_or(Value::Null, Value::String),
    );
    Ok(Value::Object(public))
}

pub fn shape_contents(rows: Vec<Value>) -> Result<Vec<Value>, InvalidContentsRow> {
    rows.into_iter().map(content_line).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shapes_joined_references_without_leaking_private_inputs_or_inventing_a_missing_item() {
        let row = json!({
            "line_id": "line_one",
            "container_catalog_item_id": "cat_container",
            "container_product_id": "product_container",
            "container_selected_options": [{"dimensionId":"finish","optionId":"foil","private":true}],
            "container_slug": "box",
            "container_title": "Box",
            "container_subtitle": null,
            "container_status": "published",
            "container_image_urls": ["first", 20, "first", "", "second"],
            "container_product_asset_sets": {"not": "an array"},
            "container_image_fallback": {"shape": "box"},
            "contained_catalog_item_id": "cat_unresolved",
            "contained_product_id": null,
            "contained_selected_options": null,
            "contained_slug": "",
            "contained_title": "Unresolved",
            "contained_status": "published",
            "quantity": 2,
            "content_type_id": "component",
            "content_type_display_name": r#"{"values":{"en":" Component ","ja":"other"}}"#,
            "inclusion_policy_id": null,
            "inclusion_policy_display_name": null,
            "resolution_status": "unresolved",
            "target_lifecycle_status": null,
            "updated_at": "2026-03-01 12:00:00.123456+00",
            "account_id": "private",
        });
        let public = content_line(row).unwrap();
        assert_eq!(public["content_type_label"], "Component");
        assert_eq!(
            public["container_item"],
            json!({
                "catalog_item_id": "cat_container", "slug": "box", "title": "Box", "subtitle": null,
                "status": "published", "image_urls": ["first", "", "second"], "product_asset_sets": [],
                "image_fallback": {"shape":"box"}
            })
        );
        assert_eq!(
            public["container_selected_options"],
            json!([{"dimensionId":"finish","optionId":"foil"}])
        );
        assert!(public["contained_item"].is_null());
        assert!(public["contained_selected_options"].is_null());
        assert!(public["inclusion_policy_label"].is_null());
        assert!(public.get("content_type_display_name").is_none());
        assert!(public.get("account_id").is_none());
    }

    #[test]
    fn label_fallback_preserves_key_order_and_truthiness() {
        for (value, expected) in [
            (r#"{"values":{"en":"first","EN":"last"}}"#, Some("last")),
            (r#"{"values":{"EN":"first","en":"last"}}"#, Some("last")),
            (
                r#"{"defaultLocale":"ja","values":{"ja":"only Japanese"}}"#,
                Some(""),
            ),
            (r#"{"values":{"jp":false,"zz-bad-a":" "}}"#, Some("")),
            (r#"" legacy label ""#, Some("legacy label")),
            (r#"" ""#, Some("")),
            (r#""""#, None),
            ("null", None),
            ("false", None),
            ("0", None),
            ("[]", Some("")),
        ] {
            let actual = localized_label(json!(value)).unwrap();
            assert_eq!(actual.as_deref(), expected, "{value}");
        }
        for value in [
            r#"{"values":{"jp":"not a valid tag"}}"#,
            r#"{"values":["wrong"]}"#,
        ] {
            assert_eq!(
                localized_label(json!(value)),
                Err(InvalidContentsRow::LabelLocale)
            );
        }
    }

    #[test]
    fn selected_options_distinguish_null_and_malformed_arrays() {
        assert_eq!(project_options(Value::Null), Ok(Value::Null));
        assert_eq!(
            project_options(json!({"dimensionId":"ignored"})),
            Ok(json!([]))
        );
        assert_eq!(project_options(json!([3])), Ok(json!([{}])));
        assert_eq!(
            project_options(json!([null])),
            Err(InvalidContentsRow::NullSelectedOption)
        );
    }
}

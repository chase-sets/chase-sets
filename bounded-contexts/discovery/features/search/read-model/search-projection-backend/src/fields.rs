use std::collections::HashMap;

use indexmap::IndexMap;
use serde_json::{Value, json};

use crate::{
    DecodeError::InvalidPayload,
    envelope::{Decoded, truthy},
    localized::{js_string, translations, trim_subtitle as trim},
    references::{Expansion, ReferenceRow, reference_id},
};

named_row! {
    pub struct FieldRow {
        pub field_id: String,
        pub key: String,
        pub name: String,
        pub value_type: String,
        pub filterable: bool,
    }
}

named_row! {
    pub struct FieldValue {
        #[serde(rename = "fieldId")]
        pub field_id: String,
        #[serde(default)]
        pub value: Value,
    }
}

named_row! {
    pub struct DimensionOption {
        pub dimension_id: String,
        pub dimension_name: String,
        pub value_kind: String,
        pub option_id: String,
        pub option_label: String,
        pub blueprint_display_order: i32,
        pub option_display_order: i32,
        pub numeric_value: Value,
    }
}

impl DimensionOption {
    pub(crate) fn filter(&self) -> Decoded<Value> {
        let numeric = match &self.numeric_value {
            Value::Null => None,
            Value::Number(n) => Some(n.as_f64().ok_or(InvalidPayload("numeric_value"))?),
            Value::String(s) => Some(
                trim(s)
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite())
                    .ok_or(InvalidPayload("numeric_value"))?,
            ),
            _ => return Err(InvalidPayload("numeric_value")),
        };
        Ok(json!({
            "dimensionId":self.dimension_id,"label":self.dimension_name,"optionId":self.option_id,
            "optionLabel":self.option_label,"valueKind":self.value_kind,
            "displayOrder": i64::from(self.blueprint_display_order)*10_000 + i64::from(self.option_display_order),
            "numericValue": numeric
        }))
    }
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn card_number(value: &Value) -> Decoded<Option<String>> {
    let raw = js_string(value)?;
    let s = trim(&raw);
    Ok(if s.is_empty() {
        None
    } else if digits(s) {
        let tail = s.trim_start_matches('0');
        Some(if tail.is_empty() { "0" } else { tail }.into())
    } else {
        Some(s.to_lowercase())
    })
}

fn number(value: &Value) -> Option<f64> {
    if let Some(n) = value.as_f64() {
        return Some(n);
    }
    let s = trim(value.as_str()?);
    let unsigned = s.strip_prefix('-').unwrap_or(s);
    let valid = match unsigned.split_once('.') {
        Some((a, b)) => digits(a) && digits(b),
        None => digits(unsigned),
    };
    if !valid {
        return None;
    }
    s.parse::<f64>().ok().filter(|n| n.is_finite())
}

fn year(s: &str) -> bool {
    s.split(|c: char| !c.is_ascii_alphanumeric())
        .any(|w| w.eq_ignore_ascii_case("year"))
}

fn sort(
    id: &str,
    label: &str,
    kind: &str,
    value: &Value,
    record: Option<&ReferenceRow>,
) -> (Option<&'static str>, Option<String>) {
    if let Some(date) = record.and_then(|r| r.attributes["release-date"].as_str()) {
        let mut parts = date.split('-');
        if [4, 2, 2]
            .into_iter()
            .all(|len| parts.next().is_some_and(|s| s.len() == len && digits(s)))
            && parts.next().is_none()
        {
            return (Some("date-desc"), Some(date.into()));
        }
    }
    if (kind == "number" || year(id) || year(label))
        && let Some(n) = number(value)
    {
        return (
            Some("number-desc"),
            Some(ryu_js::Buffer::new().format(n).into()),
        );
    }
    (None, None)
}

fn title(key: &str, reference_type: bool) -> String {
    key.split(|c: char| {
        matches!(c, '-' | '_') || (!reference_type && trim(&c.to_string()).is_empty())
    })
    .filter_map(|part| {
        let mut chars = part.chars();
        let first = chars.next()?;
        Some(if reference_type && part == "tcg" {
            "TCG".into()
        }
        // charAt(0) only uppercases a single UTF-16 unit.
        else if first.len_utf16() == 2 {
            part.into()
        } else {
            format!("{}{}", first.to_uppercase(), chars.as_str())
        })
    })
    .collect::<Vec<_>>()
    .join(" ")
}

fn searchable(value: &Value, definition: Option<&FieldRow>) -> Decoded<Vec<String>> {
    // An array inherits Array.prototype.values: Object.values(function) is empty.
    if value.is_null() || value.is_array() {
        return Ok(vec![]);
    }
    if let Some(map) = value.get("values") {
        let entries = translations(value)?;
        let localized = definition.is_some_and(|d| d.value_type == "localized_text");
        if map.is_null() || (localized && !map.is_array() && !map.is_object()) {
            return Err(InvalidPayload("field.values"));
        }
        // Object.values on a string yields individual UTF-16 units.
        if let Some(s) = map.as_str() {
            return s
                .encode_utf16()
                .map(|unit| {
                    char::from_u32(unit.into())
                        .map(|c| c.to_string())
                        .ok_or(InvalidPayload("field.values"))
                })
                .collect();
        }
        // The facet calls .trim() only until the first nonblank label.
        // The document's join coerces every truthy entry, including later numbers.
        let mut seeking_label =
            definition.is_some_and(|d| d.filterable && d.value_type != "reference");
        let mut text = Vec::new();
        for entry in entries.into_iter().filter(|v| truthy(v)) {
            if localized && !entry.is_string() {
                return Err(InvalidPayload("field.translation"));
            }
            if seeking_label {
                let label = entry.as_str().ok_or(InvalidPayload("field.label"))?;
                seeking_label = trim(label).is_empty();
            }
            text.push(js_string(entry)?);
        }
        return Ok(text);
    }
    Ok(vec![js_string(value)?])
}

#[derive(Default)]
pub struct Fields {
    pub text: String,
    pub filters: Vec<Value>,
    pub references: Vec<Value>,
    pub card_number: Option<String>,
    pub set_code: Option<String>,
}

pub fn build(
    fields: &[FieldValue],
    definitions: &[FieldRow],
    references: &[ReferenceRow],
) -> Decoded<Fields> {
    let defs: HashMap<_, _> = definitions
        .iter()
        .map(|d| (d.field_id.as_str(), d))
        .collect();
    let rows: HashMap<_, _> = references
        .iter()
        .map(|r| (r.reference_record_id.as_str(), r))
        .collect();
    let mut out = Fields::default();
    let mut text = Vec::new();
    let mut unique = IndexMap::new();
    for field in fields {
        let value = &field.value;
        let id = &field.field_id;
        let definition = defs.get(id.as_str()).copied();
        let def = definition.filter(|d| d.filterable);
        let root = reference_id(value).and_then(|key| rows.get(key).copied());
        let expansion = if let Some(root) = root {
            out.set_code = out.set_code.or_else(|| root.set_code());
            let expansion = Expansion::new(root, &rows)?;
            text.extend(expansion.text);
            expansion.records
        } else {
            text.extend(searchable(value, definition)?);
            vec![]
        };
        for (index, r) in expansion.iter().enumerate() {
            let key = &r.type_key;
            let rid = &r.reference_record_id;
            let normalized = rid.to_lowercase();
            let label = title(key, true);
            let (kind, order) = sort(
                &format!("reference:{key}"),
                &label,
                "reference",
                &json!(rid),
                Some(r),
            );
            unique.insert(
                format!("{key}:{normalized}"),
                json!({
                    "typeKey":key,"label":label,"referenceId":normalized,"referenceLabel":r.name,
                    "sortKind":kind,"sortValue":order
                }),
            );
            if let Some(d) = def.filter(|d| d.value_type == "reference") {
                let (fid, label) = if index == 0 {
                    (id.clone(), d.name.clone())
                } else {
                    (
                        format!("{id}:{key}"),
                        format!("{} {}", d.name, title(key, false)),
                    )
                };
                let (kind, order) = sort(&fid, &label, &d.value_type, &json!(rid), Some(r));
                out.filters.push(
                    json!({"fieldId":fid,"label":label,"value":normalized,"valueLabel":r.name,
                    "valueType":d.value_type,"sortKind":kind,"sortValue":order}),
                );
            }
        }
        let Some(d) = def else { continue };
        if d.key == "card-number" && out.card_number.is_none() {
            out.card_number = card_number(value)?;
        }
        if d.value_type == "reference" {
            continue;
        }
        let label = match searchable(value, definition)?
            .into_iter()
            .find(|s| !trim(s).is_empty())
        {
            Some(s) => s,
            None => js_string(value)?,
        };
        let normalized = trim(&label).to_lowercase();
        if normalized.is_empty() {
            continue;
        }
        let (kind, order) = sort(id, &d.name, &d.value_type, value, None);
        out.filters.push(
            json!({"fieldId":id,"label":d.name,"value":normalized,"valueLabel":label,
            "valueType":d.value_type,"sortKind":kind,"sortValue":order}),
        );
    }
    out.text = text.join(" ");
    out.references = unique.into_values().collect();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_enumeration_distinguishes_facet_selection_from_localized_text() {
        let mut def = FieldRow {
            field_id: "f".into(),
            key: "finish".into(),
            name: "Finish".into(),
            value_type: "json".into(),
            filterable: true,
        };
        let value = json!({"values":{"10":2,"2":"Foil","a":false,"b":true,"c":[1,null],"d":{}}});
        assert_eq!(
            searchable(&value, Some(&def)).unwrap(),
            ["Foil", "2", "true", "1,", "[object Object]"]
        );
        let before_label = json!({"values":[" ",2,"Foil"]});
        assert_eq!(
            searchable(&before_label, Some(&def)),
            Err(InvalidPayload("field.label"))
        );
        assert_eq!(searchable(&before_label, None).unwrap(), [" ", "2", "Foil"]);
        def.value_type = "localized_text".into();
        assert_eq!(
            searchable(&value, Some(&def)),
            Err(InvalidPayload("field.translation"))
        );
        assert_eq!(
            searchable(&json!({"values":"AB"}), Some(&def)),
            Err(InvalidPayload("field.values"))
        );
    }

    #[test]
    fn numeric_facets_and_natural_keys_have_different_grammars() {
        assert_eq!(card_number(&json!("000")).unwrap().as_deref(), Some("0"));
        assert_eq!(
            card_number(&json!(" 00É ")).unwrap().as_deref(),
            Some("00é")
        );
        assert_eq!(number(&json!("1e1")), None);
        assert_eq!(number(&json!("-01.20")), Some(-1.2));
        assert_eq!(
            sort("release_year", "", "text", &json!("0024"), None)
                .1
                .as_deref(),
            Some("24")
        );
        assert_eq!(title("tcg-édition", true), "TCG Édition");
        assert_eq!(title("tcg-édition", false), "Tcg Édition");
    }
}

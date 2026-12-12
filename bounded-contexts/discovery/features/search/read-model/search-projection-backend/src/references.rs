use std::collections::{HashMap, HashSet};

use serde::Deserialize;
use serde_json::Value;

use crate::{
    envelope::{Decoded, array, text},
    localized::{entries, js_string, trim_subtitle as trim},
};

named_rows!(ReferenceRow);

#[derive(Debug, Deserialize)]
#[serde(remote = "Self")]
pub struct ReferenceRow {
    pub reference_record_id: String,
    pub type_key: String,
    pub key: String,
    pub name: String,
    pub attributes: Value,
    pub relationships: Value,
}

impl ReferenceRow {
    pub(crate) fn set_code(&self) -> Option<String> {
        if !matches!(self.type_key.as_str(), "set" | "expansion") {
            return None;
        }
        entries(&self.attributes)
            .into_iter()
            .filter(|(k, _)| {
                matches!(k.as_str(), "abbreviation" | "code") || k.ends_with("-set-code")
            })
            .filter_map(|(_, v)| v.as_str().map(trim))
            .find(|s| !s.is_empty())
            .map(str::to_lowercase)
    }
}

pub fn reference_id(value: &Value) -> Option<&str> {
    ["referenceId", "reference_record_id"]
        .into_iter()
        .filter_map(|key| value[key].as_str())
        .find(|s| !s.is_empty())
}

fn attribute_text(value: &Value, out: &mut Vec<String>) -> Decoded<()> {
    match value {
        Value::Null => (),
        Value::Array(a) => {
            for v in a {
                attribute_text(v, out)?;
            }
        }
        Value::Object(_) => {
            for (k, v) in entries(value) {
                out.push(k.clone());
                attribute_text(v, out)?;
            }
        }
        _ => out.push(js_string(value)?),
    }
    Ok(())
}

#[derive(Default)]
pub struct Expansion<'a> {
    pub records: Vec<&'a ReferenceRow>,
    pub text: Vec<String>,
}

impl<'a> Expansion<'a> {
    pub fn new(root: &'a ReferenceRow, rows: &HashMap<&str, &'a ReferenceRow>) -> Decoded<Self> {
        let mut result = Self::default();
        result.visit(root, rows, &mut Vec::new(), Some(&mut HashSet::new()))?;
        result.text.retain(|s| !trim(s).is_empty());
        Ok(result)
    }

    // Text repeats shared descendants via different paths; filters stop an
    // entire branch on the second visit, even if it had less depth left first.
    fn visit(
        &mut self,
        row: &'a ReferenceRow,
        rows: &HashMap<&str, &'a ReferenceRow>,
        path: &mut Vec<&'a str>,
        mut filters: Option<&mut HashSet<&'a str>>,
    ) -> Decoded<()> {
        let id = row.reference_record_id.as_str();
        path.push(id);
        if let Some(visited) = &mut filters {
            if visited.insert(id) {
                self.records.push(row);
            } else {
                filters = None;
            }
        }
        self.text
            .extend([row.name.clone(), row.key.clone(), row.type_key.clone()]);
        attribute_text(&row.attributes, &mut self.text)?;
        for edge in array(&row.relationships) {
            self.text.push(text(edge, "relationshipType")?.into());
            let target = text(edge, "referenceId")?;
            if path.len() <= 4
                && !path.contains(&target)
                && let Some(next) = rows.get(target)
            {
                self.visit(next, rows, path, filters.as_deref_mut())?;
            }
        }
        path.pop();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cycles_keep_edge_text_but_not_repeated_nodes_on_a_path() {
        let root = ReferenceRow {
            reference_record_id: "S".into(),
            type_key: "set".into(),
            key: "k".into(),
            name: "N".into(),
            attributes: json!({"code":" ","x-set-code":" ÉX "}),
            relationships: json!([{"relationshipType":"in","referenceId":"S"}]),
        };
        assert_eq!(root.set_code().as_deref(), Some("éx"));
        let expanded = Expansion::new(&root, &HashMap::from([("S", &root)])).unwrap();
        assert_eq!(
            expanded.text,
            ["N", "k", "set", "code", "x-set-code", " ÉX ", "in"]
        );
        assert_eq!(expanded.records.len(), 1);
        assert_eq!(
            reference_id(&json!({"referenceId":"","reference_record_id":"S"})),
            Some("S")
        );
    }
}

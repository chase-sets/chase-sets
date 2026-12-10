//! Catalog Product Contents evidence, not the promotion command.

use crate::{Select, query_text};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Default)]
pub struct Labels {
    pub content_types: BTreeMap<String, String>,
    pub inclusion_policies: BTreeMap<String, String>,
}

/// The two Catalog projection reads used by the evidence label dependency.
/// The observation must exist and be authorized before the host executes them.
pub fn label_reads() -> [Select<'static>; 2] {
    const COLUMNS: &str = r#"SELECT *, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at"#;
    [
        "catalog_product_content_types",
        "catalog_product_content_inclusion_policies",
    ]
    .map(|table| Select {
        sql: format!("{COLUMNS}\n     FROM {table}\n     ORDER BY sort_order ASC, key ASC"),
        parameters: vec![],
    })
}

impl Labels {
    pub fn from_projection_rows(
        types: &[Value],
        policies: &[Value],
    ) -> Result<Self, InvalidContents> {
        Ok(Self {
            content_types: evidence_labels(types, "content_type_id")?,
            inclusion_policies: evidence_labels(policies, "inclusion_policy_id")?,
        })
    }
}

fn evidence_labels(
    rows: &[Value],
    id_key: &str,
) -> Result<BTreeMap<String, String>, InvalidContents> {
    rows.iter()
        .map(|row| {
            let id = row[id_key].as_str().ok_or(InvalidContents)?;
            let key = row["key"].as_str().ok_or(InvalidContents)?;
            let display = &row["display_name"];
            // Product Contents coerces legacy scalar JSON to an empty map.
            // Valid stored maps prefer English, then the stored default locale.
            let name = match display {
                Value::Object(_) => {
                    let values = display["values"].as_object().ok_or(InvalidContents)?;
                    let value = values
                        .get("en")
                        .filter(|value| !value.is_null())
                        .or_else(|| {
                            let locale = display["defaultLocale"].as_str()?;
                            values.get(locale).filter(|value| !value.is_null())
                        });
                    match value {
                        Some(value) => value.as_str().ok_or(InvalidContents)?,
                        None => "",
                    }
                }
                Value::Array(_) => return Err(InvalidContents),
                _ => "",
            };
            let label = if name.is_empty() { key } else { name };
            Ok((id.to_owned(), label.to_owned()))
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidContents;

fn optional_array(value: &Value) -> Result<&[Value], InvalidContents> {
    match value {
        Value::Null => Ok(&[]),
        Value::Array(items) => Ok(items),
        _ => Err(InvalidContents),
    }
}

fn resolve<'a>(
    direct: &'a Value,
    candidates: &'a Value,
) -> Result<(Option<&'a str>, usize), InvalidContents> {
    if let Some(id) = query_text(direct.as_str()) {
        return Ok((Some(id), 0));
    }
    let mut unique = HashSet::new();
    for candidate in optional_array(candidates)? {
        if let Some(id) = query_text(Some(candidate.as_str().ok_or(InvalidContents)?)) {
            unique.insert(id);
        }
    }
    let id = unique.iter().copied().next().filter(|_| unique.len() == 1);
    Ok((id, unique.len()))
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}

fn label<'a>(labels: &'a BTreeMap<String, String>, id: &'a str) -> &'a str {
    labels.get(id).map_or(id, String::as_str)
}

fn provenance_keys(value: &Value) -> Vec<&str> {
    const EXCLUDED: &[&str] = &[
        "secret",
        "token",
        "credential",
        "password",
        "private",
        "url",
        "payload",
        "raw",
    ];
    let Some(entries) = value.as_object() else {
        return vec![];
    };
    let mut keys: Vec<_> = entries
        .keys()
        .filter(|key| query_text(Some(key)).is_some())
        .filter(|key| {
            let insensitive = key.to_ascii_lowercase();
            !EXCLUDED
                .iter()
                .any(|pattern| insensitive.contains(*pattern))
        })
        .collect();
    // JavaScript sorts string keys by UTF-16 code unit, not Unicode scalar.
    keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    keys.into_iter().map(String::as_str).collect()
}

/// Compose a workbench Product Contents block from the stored normalized
/// observation and already resolved label indexes owned by Catalog.
/// This does not admit a user, resolve an identity, or execute a promotion.
pub(crate) fn compose(
    observation: &Value,
    labels: &Labels,
    text: impl Fn(&str, Value) -> String,
) -> Result<Value, InvalidContents> {
    let status = observation["status"].as_str().ok_or(InvalidContents)?;
    let normalized = observation["normalized"]
        .as_object()
        .ok_or(InvalidContents)?;
    let lines = match normalized.get("productContentsPromotion") {
        Some(value) if truthy(value) => {
            value["lines"].as_array().ok_or(InvalidContents)?.as_slice()
        }
        _ => &[],
    };
    if lines.is_empty() {
        let state = if normalized
            .get("productContentsEvidence")
            .is_some_and(truthy)
        {
            "unresolved"
        } else {
            "none"
        };
        return Ok(
            json!({ "state": state, "summary": text(state, json!({})), "lineCount": 0, "rows": [] }),
        );
    }

    let terminal = match status {
        "promoted" => Some("promoted"),
        "rejected" => Some("rejected"),
        _ => None,
    };
    let mut rows = Vec::with_capacity(lines.len());
    let mut unresolved = 0;
    for (i, line) in lines.iter().enumerate() {
        if !line.is_object() {
            return Err(InvalidContents);
        }
        let (content_type, _) = resolve(&line["contentTypeId"], &line["candidateContentTypeIds"])?;
        let (target, target_count) = resolve(
            &line["containedCatalogItemId"],
            &line["candidateCatalogItemIds"],
        )?;
        let policy = match &line["inclusionPolicyId"] {
            Value::Null => None,
            value => Some(value.as_str().ok_or(InvalidContents)?),
        };
        let line_state = terminal.unwrap_or(if content_type.is_some() && target.is_some() {
            "reviewable"
        } else {
            "unresolved"
        });
        unresolved += usize::from(line_state == "unresolved");
        let options = optional_array(&line["containedSelectedOptions"])?
            .iter()
            .map(|option| {
                let dimension = option["dimensionId"].as_str().ok_or(InvalidContents)?;
                let id = option["optionId"].as_str().ok_or(InvalidContents)?;
                Ok(text(
                    "selectedOption",
                    json!({ "dimensionId": dimension, "optionId": id }),
                ))
            })
            .collect::<Result<Vec<_>, _>>()?;
        let target_summary = match target {
            Some(id) => text("target.resolved", json!({ "catalogItemId": id })),
            None if target_count > 1 => text("target.ambiguous", json!({ "count": target_count })),
            None => text("target.unresolved", json!({})),
        };
        rows.push(json!({
            "lineNumber": i + 1,
            "state": line_state,
            "contentTypeId": content_type,
            "contentTypeLabel": content_type
                .map(|id| label(&labels.content_types, id).to_owned())
                .unwrap_or_else(|| text("unresolvedContentType", json!({}))),
            "inclusionPolicyId": policy,
            "inclusionPolicyLabel": policy.filter(|id| !id.is_empty()).map(|id| label(&labels.inclusion_policies, id)),
            "quantity": if line["quantity"].is_number() { &line["quantity"] } else { &Value::Null },
            "containedCatalogItemId": target,
            "containedSelectedOptionLabels": options,
            "targetSummary": target_summary,
            "provenanceSummary": provenance_keys(&line["provenance"])
                .into_iter()
                .map(|key| text("provenance.key", json!({ "key": key })))
                .collect::<Vec<_>>(),
        }));
    }
    let state = terminal.unwrap_or(if unresolved > 0 {
        "unresolved"
    } else {
        "reviewable"
    });
    let count = rows.len();
    let summary = if state == "unresolved" {
        text(
            "lines.unresolved",
            json!({ "count": count, "unresolved": unresolved }),
        )
    } else {
        text(state, json!({ "count": count }))
    };
    Ok(json!({ "state": state, "summary": summary, "lineCount": count, "rows": rows }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evidence_labels_preserve_preferred_name_and_legacy_fallbacks() {
        let types = [
            json!({"content_type_id":"pct", "key":"key", "display_name":{"defaultLocale":"ja","values":{"en":" Title ","ja":"Other"}}}),
            json!({"content_type_id":"pct_legacy", "key":"legacy-key", "display_name":"old scalar"}),
        ];
        let policies = [
            json!({"inclusion_policy_id":"pip", "key":"fallback", "display_name":{"defaultLocale":"ja","values":{"en":"","ja":"Not selected"}}}),
            json!({"inclusion_policy_id":"pip_other", "key":"key", "display_name":{"defaultLocale":"ja","values":{"ja":"Stored default"}}}),
        ];
        let labels = Labels::from_projection_rows(&types, &policies).unwrap();
        assert_eq!(labels.content_types["pct"], " Title ");
        assert_eq!(labels.content_types["pct_legacy"], "legacy-key");
        assert_eq!(labels.inclusion_policies["pip"], "fallback");
        assert_eq!(labels.inclusion_policies["pip_other"], "Stored default");
        assert!(
            Labels::from_projection_rows(
                &[json!({"content_type_id":"bad", "key":"key", "display_name":{}})],
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn an_invalid_line_container_does_not_become_an_empty_review() {
        let observation = json!({
            "status": "changed",
            "normalized": { "productContentsPromotion": { "lines": {} } }
        });
        assert_eq!(
            compose(&observation, &Labels::default(), |_, _| String::new()),
            Err(InvalidContents)
        );
    }

    #[test]
    fn evidence_uses_utf16_key_order_and_never_emits_values() {
        let evidence = json!({
            "\u{e000}": "not output",
            "\u{10000}": "not output",
            "ProviderRAWKey": "not output",
            " \u{feff}": "not output"
        });
        assert_eq!(provenance_keys(&evidence), ["\u{10000}", "\u{e000}"]);
    }
}

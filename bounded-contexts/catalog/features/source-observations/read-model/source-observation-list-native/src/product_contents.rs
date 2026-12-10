//! Catalog Product Contents evidence, not the promotion command. Copy is
//! represented by owner message keys and parameters until the host localizes it.

use crate::query_text;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};

#[derive(Default)]
pub struct Labels {
    pub content_types: BTreeMap<String, String>,
    pub inclusion_policies: BTreeMap<String, String>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct InvalidContents;

fn text(key: &str, params: Value) -> Value {
    json!({
        "key": format!("catalog.features.sourceObservations.ui.primaryWorkbench.review.productContents.{key}"),
        "params": params,
    })
}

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

fn provenance_keys(value: &Value) -> Vec<Value> {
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
    keys.into_iter()
        .map(|key| text("provenance.key", json!({ "key": key })))
        .collect()
}

/// Compose a workbench Product Contents block from the stored normalized
/// observation and already resolved label indexes owned by Catalog.
/// This does not admit a user, resolve an identity, or execute a promotion.
pub fn compose(observation: &Value, labels: &Labels) -> Result<Value, InvalidContents> {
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
                .map(|id| json!(label(&labels.content_types, id)))
                .unwrap_or_else(|| text("unresolvedContentType", json!({}))),
            "inclusionPolicyId": policy,
            "inclusionPolicyLabel": policy.filter(|id| !id.is_empty()).map(|id| label(&labels.inclusion_policies, id)),
            "quantity": if line["quantity"].is_number() { &line["quantity"] } else { &Value::Null },
            "containedCatalogItemId": target,
            "containedSelectedOptionLabels": options,
            "targetSummary": target_summary,
            "provenanceSummary": provenance_keys(&line["provenance"]),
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
    fn an_invalid_line_container_does_not_become_an_empty_review() {
        let observation = json!({
            "status": "changed",
            "normalized": { "productContentsPromotion": { "lines": {} } }
        });
        assert_eq!(
            compose(&observation, &Labels::default()),
            Err(InvalidContents)
        );
    }

    #[test]
    fn evidence_uses_utf16_key_order_and_never_emits_values() {
        let keys = provenance_keys(&json!({
            "\u{e000}": "not output",
            "\u{10000}": "not output",
            "ProviderRAWKey": "not output",
            " \u{feff}": "not output"
        }));
        assert_eq!(
            keys,
            [
                text("provenance.key", json!({ "key": "\u{10000}" })),
                text("provenance.key", json!({ "key": "\u{e000}" }))
            ]
        );
    }
}

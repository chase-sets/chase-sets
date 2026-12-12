//! Decode the Catalog profile roster used by count capture. The count baseline
//! still selects the unique eligible version; this read does not activate one.

use serde::Deserialize;
use serde_json::Value;

use crate::CaptureBaselineProfileRow;

pub const CAPTURE_BASELINE_PROFILES_SQL: &str =
    "SELECT provider_key, profile_key, profile_version, ingestion_unit_key,
  active, lifecycle, profile_json, executable_mapping_contract_json
FROM catalog_provider_integration_profile_versions
WHERE provider_key = $1
ORDER BY provider_key ASC, profile_version DESC";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StoredBaselineProfile {
    pub provider_key: String,
    pub profile_key: String,
    pub profile_version: String,
    pub ingestion_unit_key: Option<String>,
    pub active: bool,
    pub lifecycle: String,
    pub profile_json: Value,
    pub executable_mapping_contract_json: Option<Value>,
}

impl StoredBaselineProfile {
    pub fn into_scrydex_version(self) -> Option<CaptureBaselineProfileRow> {
        if self.provider_key != "scrydex" {
            return None;
        }
        let unit_key = if let Some(key) = self
            .ingestion_unit_key
            .as_ref()
            .filter(|key| !key.is_empty())
        {
            // store.rowToProfileVersion validates the stored key before the
            // registry can fall back. Preserve even a valid but unrelated key.
            let parts: Vec<_> = key.split(':').collect();
            if !(3..=4).contains(&parts.len())
                || !parts[..3].iter().all(|part| segment(part))
                || parts
                    .get(3)
                    .is_some_and(|part| !part.is_empty() && !segment(part))
            {
                return None;
            }
            key.clone()
        } else if let Some(key) = self
            .executable_mapping_contract_json
            .as_ref()
            .and_then(|mapping| mapping.pointer("/ingestionUnitIdentity/unitKey"))
            .filter(|key| !key.is_null())
        {
            // This identity is already carried by the serialized contract.
            key.as_str()?.to_owned()
        } else {
            self.inferred_unit()?
        };
        Some(CaptureBaselineProfileRow {
            profile_key: self.profile_key,
            profile_version: self.profile_version,
            active: self.active,
            lifecycle: self.lifecycle,
            unit_key: Some(unit_key),
        })
    }

    fn inferred_unit(&self) -> Option<String> {
        let profile = &self.profile_json;
        let fields = profile.get("catalogFieldMapping")?.as_object()?;
        let blueprint = optional_text(fields.get("blueprintKey"))?;
        let category = optional_text(fields.get("categoryKey"))?;
        let scopes = profile
            .get("supportedScopes")?
            .as_array()?
            .iter()
            .map(Value::as_str)
            .collect::<Option<Vec<_>>>()?
            .join(" ");
        let mapping = self.executable_mapping_contract_json.as_ref();
        let normalized = match mapping.filter(|value| !value.is_null()) {
            Some(mapping) => mapping
                .get("normalizedObservation")
                .filter(|value| value.is_object())?,
            None => &Value::Null,
        };
        let output_kind = optional_text(normalized.get("outputKind"))?;
        let display = optional_text(mapping.and_then(|value| value.get("displayName")))?;
        let constant = |name: &str| {
            let selector = &normalized["fields"][name]["selector"];
            if selector["kind"] != "constant" {
                String::new()
            } else {
                selector
                    .get("value")
                    .map_or_else(|| "undefined".to_owned(), js_text)
            }
        };
        let domain = [
            self.profile_key.as_str(),
            blueprint,
            category,
            output_kind,
            &constant("tcg"),
            &constant("productLineName"),
        ]
        .join(" ")
        .to_lowercase();
        let domain = if includes_any(
            &domain,
            &["yugioh", "yu-gi-oh", "yu gi oh", "ygoprodeck", "ygojson"],
        ) {
            "yugioh"
        } else if includes_any(&domain, &["one-piece", "one piece", "onepiece"]) {
            "one-piece"
        } else if domain.contains("lorcana") {
            "lorcana"
        } else if includes_any(&domain, &["magic", "scryfall", "mtg"]) {
            "mtg"
        } else {
            "pokemon"
        };
        let form = [
            self.profile_key.as_str(),
            blueprint,
            &scopes,
            display,
            output_kind,
        ]
        .join(" ")
        .to_lowercase();
        let form = if includes_any(&form, &["pack-reference", ":pack:"]) {
            "pack"
        } else if form.contains("sealed-product") {
            "sealed-product"
        } else if form.contains("set")
            && matches!(
                output_kind,
                "magic-set-reference"
                    | "yugioh-set-reference"
                    | "one-piece-set-reference"
                    | "lorcana-set-reference"
            )
        {
            "set"
        } else {
            "single-card"
        };
        Some(format!("scrydex:{domain}:{form}:source-observation-import"))
    }
}

fn includes_any(text: &str, signals: &[&str]) -> bool {
    signals.iter().any(|signal| text.contains(signal))
}

fn segment(part: &str) -> bool {
    part.split('-').all(|word| {
        !word.is_empty()
            && word
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

fn optional_text(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(value) if !value.is_null() => value.as_str(),
        _ => Some(""),
    }
}

fn js_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => items
            .iter()
            .map(|item| {
                if item.is_null() {
                    String::new()
                } else {
                    js_text(item)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        value => value.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn row() -> StoredBaselineProfile {
        StoredBaselineProfile {
            provider_key: "scrydex".into(),
            profile_key: "one-piece-cards".into(),
            profile_version: "version-1".into(),
            ingestion_unit_key: None,
            active: true,
            lifecycle: "active".into(),
            profile_json: json!({
                "catalogFieldMapping":{"blueprintKey":"lorcana","categoryKey":"card"},
                "supportedScopes":["expansion"]
            }),
            executable_mapping_contract_json: None,
        }
    }

    fn unit(row: StoredBaselineProfile) -> String {
        row.into_scrydex_version().unwrap().unit_key.unwrap()
    }

    #[test]
    fn keeps_stored_identity_ahead_of_contract_and_legacy_inference() {
        let mut current = row();
        current.ingestion_unit_key = Some("scrydex:one-piece:set:reference-data".into());
        let embedded = "scrydex:one-piece:sealed-product:source-observation-import";
        current.executable_mapping_contract_json =
            Some(json!({"ingestionUnitIdentity":{"unitKey":embedded}}));
        assert_eq!(unit(current), "scrydex:one-piece:set:reference-data");

        let mut legacy = row();
        legacy.ingestion_unit_key = Some(String::new());
        legacy.executable_mapping_contract_json =
            Some(json!({"ingestionUnitIdentity":{"unitKey":embedded}}));
        assert_eq!(unit(legacy), embedded);
        assert_eq!(
            unit(row()),
            "scrydex:one-piece:single-card:source-observation-import"
        );
    }

    #[test]
    fn retains_inference_priorities_for_older_untagged_contracts() {
        let mut r = row();
        r.executable_mapping_contract_json = Some(json!({
            "displayName":"pack-reference sealed-product",
            "normalizedObservation":{
                "outputKind":"one-piece-set-reference",
                "fields":{"tcg":{"selector":{"kind":"constant","value":["YGOPRODeck"]}}}
            }
        }));
        assert_eq!(unit(r), "scrydex:yugioh:pack:source-observation-import");

        let mut r = row();
        r.executable_mapping_contract_json = Some(json!({
            "normalizedObservation":{"outputKind":"one-piece-set-reference","fields":{}}
        }));
        assert_eq!(unit(r), "scrydex:one-piece:set:source-observation-import");
    }

    #[test]
    fn malformed_stored_identity_is_not_reinferred_and_foreign_provider_refuses() {
        let mut malformed = row();
        malformed.ingestion_unit_key = Some("scrydex:One-Piece:single-card".into());
        assert!(malformed.into_scrydex_version().is_none());
        let mut foreign = row();
        foreign.provider_key = "foreign".into();
        assert!(foreign.into_scrydex_version().is_none());
        let mut old = row();
        old.ingestion_unit_key = Some("scrydex:one-piece:single-card:".into());
        assert_eq!(unit(old), "scrydex:one-piece:single-card:");
    }
}

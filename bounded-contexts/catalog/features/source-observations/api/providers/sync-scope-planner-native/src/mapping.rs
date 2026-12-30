//! The accepted mappings that give a scope its coordinates at a provider.
use serde::Deserialize;

use crate::scope::trimmed;

/// Where a set is found by the operator's extension.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Coordinates {
    pub product_line_id: i64,
    pub set_name_id: i64,
    pub search_name: String,
}

/// An accepted mapping of a scope to a provider's own names.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Mapping {
    pub scope_record_id: String,
    pub provider_key: String,
    pub unit_key: String,
    pub product_line_id: Option<String>,
    pub series_id: Option<String>,
    pub set_id: Option<String>,
    pub set_name: Option<String>,
    pub language_code: Option<String>,
    pub mapping_id: String,
    pub mapping_version: String,
    pub disposition: Option<String>,
    pub disposition_reason: Option<String>,
    pub sealed_coordinates: Option<Coordinates>,
}

impl Mapping {
    /// Whether somebody decided that the provider has nothing for this scope.
    pub fn is_without_equivalent(&self) -> bool {
        self.disposition.as_deref() == Some("no-equivalent")
    }
}

/// The mapping for a unit: its own, else the one for the whole provider. One of another language
/// than the scope's gives no coordinates.
pub fn for_unit(
    mappings: &[&Mapping],
    provider: &str,
    unit: &str,
    language: Option<&str>,
) -> Option<Mapping> {
    let of_provider = || {
        let mappings = mappings.iter().copied();
        mappings.filter(|mapping| mapping.provider_key == provider)
    };
    let found = of_provider()
        .find(|mapping| mapping.unit_key == unit)
        .or_else(|| of_provider().find(|mapping| mapping.unit_key.is_empty()))?;
    let own = trimmed(found.language_code.as_deref());
    let mut found = found.clone();
    if let (Some(wanted), Some(own)) = (language, own)
        && wanted != own
    {
        found.product_line_id = None;
        found.series_id = None;
        found.set_id = None;
        found.set_name = None;
        found.sealed_coordinates = None;
    }
    Some(found)
}

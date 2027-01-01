//! The accepted mappings that give a scope its coordinates at a provider.
use chase_sets_projection_runner::js;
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

/// A set as the marketplace listed it last.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Listed {
    pub unit: String,
    /// The name without what the marketplace adds to it.
    pub clean: String,
    pub label: String,
    pub line: Option<String>,
    pub id: Option<String>,
}

impl Listed {
    /// Its number, if that and its name are what the extension may be asked with.
    fn asked_as(&self) -> Option<i64> {
        let id = self.id.as_deref()?;
        let is_id = !id.starts_with('0') && id.bytes().all(|byte| byte.is_ascii_digit());
        let is_name = js::length(&self.label) <= 256
            && !js::trim(&self.label).is_empty()
            && !self.label.contains("://")
            && !self.label.contains(|c: char| c.is_ascii_control());
        let id = id.parse::<i32>().ok().filter(|_| is_id && is_name);
        id.map(i64::from)
    }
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

    /// Whether it names a set of this line, so that its products can be asked for. One that an operator typed has the
    /// set alone, and its unit says which line that is of.
    pub fn names_a_set_of(&self, line: u32) -> bool {
        let own = self.product_line_id.as_deref();
        own.is_none_or(|own| own.is_empty() || own == line.to_string())
            && self.language_code.as_deref().is_none_or(|of| of == "en")
            && (self.set_name.is_some() || self.set_id.is_some())
    }

    /// The set it names, if the marketplace lists exactly one that fits: `sealedCoordinates`.
    pub fn found(&self, line: u32, sets: &[Listed]) -> Option<Coordinates> {
        let own = line.to_string();
        let is_it = |set: &&Listed| {
            let is_named = |name: &String| set.clean == *name || set.label == *name;
            set.unit == self.unit_key
                && set.line.as_deref() == Some(own.as_str())
                && self.set_name.as_ref().is_none_or(is_named)
                && (self.set_id.is_none() || set.id == self.set_id)
        };
        let mut found = sets.iter().filter(is_it);
        let (Some(set), None) = (found.next(), found.next()) else {
            return None;
        };
        Some(Coordinates {
            product_line_id: line.into(),
            set_name_id: set.asked_as()?,
            search_name: set.label.clone(),
        })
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

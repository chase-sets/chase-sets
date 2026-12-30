//! The sets of a language or a series, for an import that names none: `fetchTcgdexExpansionOptions`,
//! and the targets `resolveProviderAdapterImportTargets` makes of them.
use super::*;
use crate::{job::Scope, target::Target};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{list, profile::Version};

/// Where the sets are listed, and how the profile reads that list.
pub struct Sets<'a> {
    pub url: String,
    output: &'a Value,
    language: String,
    series: Option<String>,
}

impl<'a> Sets<'a> {
    /// The sets a scope means, by the query of its profile that lists them.
    pub fn read(scope: &Scope, version: &'a Version, query: &'a Value) -> Result<Self, String> {
        let (provider, profile) = (&version.provider, &version.profile);
        if version.unit != CARDS {
            let unit = &version.unit;
            return Err(format!(
                "TCGdex adapter does not support Catalog integration unit '{unit}'."
            ));
        }
        if !list(profile, "capabilities").contains(&"provider-option-query".into()) {
            return Err(format!(
                "Catalog integration provider '{provider}' does not support runtime option queries."
            ));
        }
        let operation = text(query, "operation").unwrap_or_default();
        if operation != "tcgdex-list-expansions" {
            return Err(format!(
                "Catalog integration option query operation '{operation}' is not available in this runtime."
            ));
        }
        let series = scope.of("seriesId").map(str::to_owned);
        let parent = &query["parentValue"];
        if series.is_none() && parent["required"] == true {
            return Err(text(parent, "diagnosticText").unwrap_or_default().into());
        }
        let connector = &profile["connector"];
        let small = |said: &str| encoded(&js::trim(said).to_lowercase());
        let language = scope.of("language").unwrap_or("en").to_owned();
        let of = match &series {
            Some(_) => "seriesDetail",
            None => "expansionList",
        };
        let place = text(&connector["endpoints"], of);
        let place = place.zip(text(connector, "baseUrl"));
        let place = place.filter(|_| connector["kind"] == "tcgdex-json");
        let (path, base) = place.ok_or_else(|| {
            format!("Catalog provider '{provider}' does not use the TCGdex JSON connector.")
        })?;
        let path = path.replacen("{language}", &small(&language), 1);
        let asked = series.as_deref().map(small).unwrap_or_default();
        Ok(Self {
            url: format!("{base}{}", path.replacen("{seriesId}", &asked, 1)),
            output: &query["output"],
            language,
            series,
        })
    }

    /// The sets of an answer in its order, but for those without an id or a name. None where it is
    /// no list as TCGdex writes one.
    pub fn targets(&self, sent: &str) -> Option<Vec<Target>> {
        let sent = crate::json::parse(sent)?;
        let (of, series) = match &self.series {
            Some(_) => (at(&sent, &["sets"])?, at(&sent, &["id"])),
            None => (&sent, None),
        };
        let series = series.filter(|id| id.as_str() != Some(""));
        let mut targets = Vec::new();
        for set in of.as_array()?.iter() {
            if set.is_null() {
                return None;
            }
            let id = set["id"].as_str();
            if id.is_none_or(|id| js::trim(id).is_empty()) {
                continue;
            }
            let record = json!({
                "expansionId": at(set, &["id"]),
                "name": at(set, &["name"]),
                "seriesId": series,
            });
            let said = |path: &str| self.said(&record, text(self.output, path)?);
            let Some((id, name)) = said("valuePath").zip(said("labelPath")) else {
                continue;
            };
            let series = said("parentValuePath").or_else(|| self.series.clone());
            let values = [
                ("languageCode", self.language.clone()),
                ("setId", id.clone()),
                ("expansionId", id.clone()),
                ("seriesId", series.unwrap_or_default()),
            ];
            targets.push(Target {
                id,
                name,
                language: self.language.clone(),
                values: values.into(),
            });
        }
        Some(targets)
    }

    /// `stringForMapping`
    fn said(&self, record: &Value, path: &str) -> Option<String> {
        let found = match path {
            "$languageCode" => js::trim(&self.language).to_lowercase(),
            "$parentValue" => self.series.clone()?,
            _ => {
                let path: Vec<&str> = path.split('.').filter(|part| !part.is_empty()).collect();
                js::trim(&plain(at(record, &path)?)?).to_owned()
            }
        };
        (!found.is_empty()).then_some(found)
    }
}

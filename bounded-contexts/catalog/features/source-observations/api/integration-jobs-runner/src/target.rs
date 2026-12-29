//! The sets a job asks for: `resolveProviderAdapterImportTargets`.
use crate::job::Scope;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{list, profile::Version};
use std::collections::BTreeMap;

/// A set or a card of an import.
#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    pub id: String,
    pub name: String,
    pub language: String,
    /// What its provider is asked with.
    pub values: BTreeMap<&'static str, String>,
}

pub fn targets(scope: &Scope, version: &Version) -> Result<Vec<Target>, String> {
    let language = scope.of("language").unwrap_or("en").to_owned();
    let one = |id: String, name: String, values: &[(&'static str, &str)]| {
        let mut said: BTreeMap<_, _> = values
            .iter()
            .map(|(member, value)| (*member, (*value).to_owned()))
            .collect();
        said.insert("languageCode", language.clone());
        vec![Target {
            id,
            name,
            language: language.clone(),
            values: said,
        }]
    };
    if let Some(product) = scope.of("productId") {
        let takes_products = list(&version.profile, "supportedScopes").contains(&"product".into());
        return Ok(if takes_products {
            let name = format!("Product {product}");
            let values = [("productId", product), ("productName", &name)];
            one(format!("product:{product}"), name.clone(), &values)
        } else if version.kind().ends_with("sealed-product") {
            let name = format!("Sealed product {product}");
            one(
                format!("sealed:{product}"),
                name,
                &[("sealedProductId", product)],
            )
        } else {
            let name = format!("Card {product}");
            one(format!("card:{product}"), name, &[("cardId", product)])
        });
    }
    let (set, name) = (scope.of("setId"), scope.of("setName"));
    let code = set.or(name).ok_or_else(|| {
        let (provider, unit) = (&version.provider, &version.unit);
        format!(
            "Provider '{provider}' integration unit '{unit}' import requires a set code or card id."
        )
    })?;
    let mut values = vec![("setCode", code), ("setId", code), ("expansionId", code)];
    values.extend(name.map(|name| ("setName", name)));
    Ok(one(
        format!("set:{code}"),
        name.unwrap_or(code).to_owned(),
        &values,
    ))
}

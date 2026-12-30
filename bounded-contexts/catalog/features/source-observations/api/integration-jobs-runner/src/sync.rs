//! What an import that ended says of the scope whose sync asked for it:
//! `recordCatalogScopeSyncStateForChildJob`.
use crate::job::Scope;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{list, text};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// A row of `catalog_scope_sync_state`, but for how the import ended.
#[derive(Debug, Clone, PartialEq)]
pub struct Unit {
    pub scope: String,
    pub provider: String,
    pub unit: String,
    pub domain: String,
    pub form: Option<String>,
    pub language: Option<String>,
    pub kind: String,
    pub record: String,
    pub name: String,
    pub role: String,
    pub requirement: String,
    /// The import's scope, with the content of the profile it was planned with.
    pub child: Value,
}

/// The unit of the sync run `of` that asked for an import of `scope`. None where it has none, or
/// does not say enough of it to be stored.
pub fn unit(of: &Value, scope: &Scope) -> Option<Unit> {
    let wanted = js::stringify(&scope.value());
    let is_it = |unit: &&Value| {
        let child = Scope::read(&unit["childExecutionScope"]);
        js::stringify(&child.value()) == wanted
    };
    let unit = list(of, "selectedUnits").iter().find(is_it)?;
    let asked = of.get("scope")?;
    let reference = asked.get("reference")?;
    let said = |of: &Value, member: &str| text(of, member).map(str::to_owned);
    let (domain, form) = (said(asked, "productDomain")?, said(asked, "productForm"));
    let language = said(asked, "languageCode");
    let (kind, record) = (said(reference, "kind")?, said(reference, "scopeRecordId")?);

    Some(Unit {
        scope: key(
            &domain,
            form.as_deref(),
            language.as_deref(),
            &kind,
            &record,
        ),
        provider: said(unit, "providerKey")?,
        unit: said(unit, "unitKey")?,
        name: said(unit, "displayName")?,
        role: said(unit, "role")?,
        requirement: said(unit, "requirement")?,
        domain,
        form,
        language,
        kind,
        record,
        child: child(unit).into(),
    })
}

/// What the state of a unit says of its import: `catalogScopeSyncStateChildScope`.
pub fn child(unit: &Value) -> Map<String, Value> {
    let mut child = Map::new();
    let members = unit["childExecutionScope"].as_object();
    for (member, value) in members.into_iter().flatten() {
        child.insert(member.clone(), value.clone());
    }
    let digest = unit.get("profileContentDigest").cloned();
    child.insert("profileContentDigest".into(), digest.unwrap_or_default());
    child.retain(|_, value| {
        value
            .as_str()
            .is_some_and(|text| !js::trim(text).is_empty())
    });
    child
}

/// `computeCatalogSyncScopeKey`
pub fn key(
    domain: &str,
    form: Option<&str>,
    language: Option<&str>,
    kind: &str,
    record: &str,
) -> String {
    let small = |key: &str| js::trim(key).to_lowercase();
    let said = |key: String| Some(key).filter(|key| !key.is_empty());
    let named = json!({
        "languageCode": language.map(small).and_then(said),
        "productDomain": said(small(domain)),
        "productForm": form.map(small).and_then(said),
        "reference": said(js::trim(record).to_owned()),
        "referenceKind": said(small(kind)),
    });
    let digest = Sha256::digest(js::stringify(&named));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

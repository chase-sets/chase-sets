//! Which version of a provider's profile an import goes by:
//! `governance/catalog-integration-control-plane-readiness.ts` and `providers/registry.ts`.
use crate::{job::Scope, json::ordered, normalize::Contract};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    list,
    profile::{Version, same, small},
    text,
};
use serde_json::Value;

/// A stored version and what it maps a provider's records with.
#[derive(Debug, Clone)]
pub struct Stored {
    pub version: Version,
    pub contract: Value,
    /// Its place among those of its provider, the last one activated first.
    pub place: i64,
}

impl Stored {
    fn imports(&self) -> bool {
        list(&self.version.profile, "capabilities").contains(&"source-observation-import".into())
    }

    /// `isActiveSourceObservationImportProfileVersion`
    fn imports_now(&self) -> bool {
        self.version.is_current() && self.version.profile["status"] == "active" && self.imports()
    }

    /// `requireSourceObservationMappingContract`
    pub fn contract(&self) -> Result<Contract, String> {
        let (provider, version) = (&self.version.provider, &self.version.version);
        let told = |lacks: &str| {
            format!("Catalog provider '{provider}' profile version '{version}' {lacks}")
        };
        if !self.contract["sourceObservation"].is_object() {
            return Err(told("does not have a Source Observation mapping contract."));
        }
        let read = Contract::read(&ordered(self.contract.clone()));
        read.ok_or_else(|| told("has a Source Observation mapping contract that cannot be read."))
    }

    fn name(&self) -> String {
        let of = &self.version;
        format!("{}/{}@{} ({})", of.provider, of.key, of.version, of.unit)
    }
}

/// The first version by which something is imported now:
/// `defaultSourceObservationImportProviderKey`.
pub fn importing(stored: &[Stored]) -> Option<&Stored> {
    stored.iter().find(|one| one.imports_now())
}

/// The version that a job was queued with, whatever is active now:
/// `findCatalogProfileVersionFromSnapshot`.
pub fn snapshotted<'a>(stored: &'a [Stored], snapshot: &Value) -> Result<&'a Stored, String> {
    let said = |member: &str| text(snapshot, member).unwrap_or_default();
    let (provider, version, unit) = (
        said("providerKey"),
        said("profileVersion"),
        said("ingestionUnitKey"),
    );
    let is_it = |one: &&Stored| {
        let of = &one.version;
        (of.provider.as_str(), of.key.as_str(), of.version.as_str())
            == (provider, said("profileKey"), version)
            && (unit.is_empty() || of.unit == unit)
    };
    stored.iter().find(is_it).ok_or_else(|| {
        format!("Catalog provider profile version {provider}@{version} from the integration job snapshot was not found.")
    })
}

/// The version that a job was queued with, or that is active now for a job without one:
/// `requireCatalogImportProfileVersionForJob`. `stored` is in the order of the profile store.
pub fn chosen<'a>(
    stored: &'a [Stored],
    scope: &Scope,
    snapshot: Option<&Value>,
) -> Result<&'a Stored, String> {
    let unsupported =
        |provider: &str| format!("Provider '{provider}' does not support background import.");
    if let Some(snapshot) = snapshot {
        let found = snapshotted(stored, snapshot)?;
        return match found.imports() {
            true => Ok(found),
            false => Err(unsupported(&found.version.provider)),
        };
    }
    let (provider, active) = active(stored, scope)?;
    let active = active.filter(|one| one.imports_now());
    active.ok_or_else(|| unsupported(&provider))
}

/// The version that is active now and promotes items, for whoever has them promoted once more:
/// `requireCatalogReapplyActiveProfileVersion`. `stored` is in the order of the profile store.
pub fn reapplying<'a>(stored: &'a [Stored], scope: &Scope) -> Result<&'a Stored, String> {
    let (provider, active) = active(stored, scope)?;
    let active = active.filter(|one| one.version.promotes_now());
    active.ok_or_else(|| format!("Provider '{provider}' does not support Catalog Item promotion."))
}

/// `getActiveProfileVersion` of the provider that a scope names, or of the one that imports are from
/// where it names none.
pub fn active<'a>(
    stored: &'a [Stored],
    scope: &Scope,
) -> Result<(String, Option<&'a Stored>), String> {
    let provider = match scope.of("provider") {
        Some(provider) => small(provider),
        None => {
            let told = "No active Catalog source observation import provider is configured.";
            importing(stored).ok_or(told)?.version.provider.clone()
        }
    };
    let is_said = |member: &str, key: &str| scope.of(member).is_none_or(|said| same(said, key));
    let is_active = |one: &&Stored| {
        let of = &one.version;
        of.provider == provider
            && of.is_current()
            && is_said("profileKey", &of.key)
            && is_said("ingestionUnitKey", &of.unit)
    };
    let mut active: Vec<&Stored> = stored.iter().filter(is_active).collect();
    active.sort_by_key(|one| one.place);
    match active.as_slice() {
        [] => Ok((provider, None)),
        [only] => {
            let only = *only;
            Ok((provider, Some(only)))
        }
        several => {
            let says = |member| scope.of(member).map_or("*".to_owned(), small);
            let (profile, unit) = (says("profileKey"), says("ingestionUnitKey"));
            let by = match (profile.as_str(), unit.as_str()) {
                ("*", "*") => "no profileKey or ingestionUnitKey".to_owned(),
                _ => format!("profileKey='{profile}' ingestionUnitKey='{unit}'"),
            };
            let several: Vec<_> = several.iter().map(|one| one.name()).collect();
            let several = several.join(", ");
            Err(format!(
                "Catalog provider '{provider}' has multiple active profile units for {by}. Select a profileKey or ingestionUnitKey. Active versions: {several}."
            ))
        }
    }
}

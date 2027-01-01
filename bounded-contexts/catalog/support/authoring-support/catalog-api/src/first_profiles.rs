//! How this release reads each provider: `seedCatalogProviderIntegrationProfileVersions` of
//! `providers/provider-integration-profile-store.ts`. Each bootstrap stores the versions that are in the code over
//! what an earlier release stored, which is how a changed one reaches an environment. What an operator wrote stays,
//! and what an operator activated stays active. No route leads here.

use crate::{
    Stop,
    keys::Open,
    profile::{COLUMNS, Selector, Version, lowered},
    profiles::{held, read, save, show},
};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::postgres::row::node_row;
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeSet, HashSet},
    sync::LazyLock,
};

/// `catalogProviderIntegrationProfileVersions`, as the rows they are stored in.
static IN_CODE: LazyLock<Vec<Map<String, Value>>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("first-profiles.json")).expect("the versions are JSON")
});

/// The others of a provider that are active. The event of how one is read says nothing of this end.
const ACTIVE: &str =
    "WHERE provider_key = $1 AND profile_version <> $2 AND active = true AND lifecycle = 'active'";
const END: &str = "UPDATE catalog_provider_integration_profile_versions SET active = false, lifecycle = 'deprecated', deprecated_at = COALESCE(deprecated_at, now()), updated_at = now() WHERE provider_key = $1 AND profile_key = $2 AND profile_version = $3 AND active = true AND lifecycle = 'active' RETURNING";

/// What a run has done.
#[derive(Debug, Default)]
pub struct Loaded {
    /// The versions that are as the code has them.
    pub stored: usize,
    /// For each that an operator's active one keeps from being active, what an operator looks for in the log.
    pub not_active: Vec<Value>,
}

/// Stores them all, or none.
pub async fn make_sure(db: &Pool) -> Result<Loaded, Failed> {
    let in_code = read(IN_CODE.iter())?;
    load(db, &in_code).await.map_err(|stop| match stop {
        Stop::Failed(failed) => failed,
        Stop::Told(_) => Failed("a version is stored twice".into()),
    })
}

/// `seedProfileVersionsInTransaction`
async fn load(db: &Pool, in_code: &[Version]) -> Result<Loaded, Stop> {
    let Open(mut db) = Open::begin(db).await?;
    let providers: BTreeSet<String> = in_code.iter().map(|one| lowered(&one.provider)).collect();
    let mut before = Vec::new();
    for provider in &providers {
        before.extend(read(&held(&mut db, provider).await?)?);
    }
    let mut loaded = Loaded::default();
    for version in in_code {
        let same: Vec<Version> = before
            .iter()
            .filter(|one| one.provider == lowered(&version.provider))
            .cloned()
            .collect();
        let selector = Selector::named(Some(&version.profile_key), Some(&version.unit.key));
        let existing = selector.select(&same, &version.provider, &version.version)?;
        if existing.as_ref().is_some_and(is_of_an_operator) {
            continue;
        }
        let in_place = in_place_of(&before, version).filter(|_| is_active(version));
        if let Some(active) = in_place {
            loaded.not_active.push(json!({
                "event": "catalog-provider-profile-built-in-not-activated",
                "providerKey": version.provider,
                "ingestionUnitKey": version.unit.key,
                "builtInProfileKey": version.profile_key,
                "builtInProfileVersion": version.version,
                "firstLoad": existing.is_none(),
                "activeProfileKey": active.profile_key,
                "activeProfileVersion": active.version,
            }));
            save(&mut db, &version.clone().at("deprecated")).await?;
        } else {
            if is_active(version) {
                end_others(&mut db, version).await?;
            }
            save(&mut db, version).await?;
        }
        loaded.stored += 1;
    }
    check(&mut db, &before, in_code).await?;
    db.commit().await?;
    Ok(loaded)
}

/// `isAdminAuthoredProfileVersion`
fn is_of_an_operator(version: &Version) -> bool {
    !version.audit.is_null() || !version.migration.is_null()
}

fn is_active(version: &Version) -> bool {
    version.active && version.lifecycle == "active"
}

/// The version an operator activated that only an operator takes out of force.
fn in_place_of<'a>(before: &'a [Version], version: &Version) -> Option<&'a Version> {
    let mut all = before.iter();
    all.find(|one| is_active(one) && is_of_an_operator(one) && one.competes_with(version))
}

/// `deactivateOtherActiveProfileVersions`. How the version reads a payload goes on saying that it is active.
async fn end_others(db: &mut Session, version: &Version) -> Result<(), Stop> {
    let sql =
        format!("SELECT {COLUMNS} FROM catalog_provider_integration_profile_versions {ACTIVE}");
    let binds: [Param<'_>; 2] = [
        (&version.provider, Type::TEXT),
        (&version.version, Type::TEXT),
    ];
    let others = db.query(&sql, &binds).await?;
    let others = others.iter().map(node_row).collect::<Result<Vec<_>, _>>();
    let others = read(&others.map_err(|_| unread())?)?;
    for other in others.iter().filter(|one| one.competes_with(version)) {
        let binds: [Param<'_>; 3] = [
            (&other.provider, Type::TEXT),
            (&other.profile_key, Type::TEXT),
            (&other.version, Type::TEXT),
        ];
        for row in &db.query(&format!("{END} {COLUMNS}"), &binds).await? {
            show(db, &Version::read(&node_row(row).map_err(|_| unread())?)?).await?;
        }
    }
    Ok(())
}

/// `assertSeededActiveProfileVersions`: what should be active is, once. What an operator put in its place is not
/// asked about, as it may have a key of its own.
async fn check(db: &mut Session, before: &[Version], in_code: &[Version]) -> Result<(), Stop> {
    let wanted = in_code.iter().filter(|one| is_active(one));
    let wanted = wanted.filter(|one| in_place_of(before, one).is_none());
    let providers: Vec<String> = in_code.iter().map(|one| lowered(&one.provider)).collect();
    let sql = "SELECT provider_key, profile_key, ingestion_unit_key FROM catalog_provider_integration_profile_versions WHERE provider_key = ANY($1::text[]) AND active = true AND lifecycle = 'active'";
    let rows = db.query(sql, &[(&providers, Type::TEXT_ARRAY)]).await?;
    let mut active = HashSet::new();
    for row in &rows {
        let row = node_row(row).map_err(|_| unread())?;
        let text = |name: &str| row[name].as_str().map(lowered).ok_or_else(unread);
        let one = (
            text("provider_key")?,
            text("profile_key")?,
            text("ingestion_unit_key")?,
        );
        if !active.insert(one) {
            return Err(Failed("a provider has two active versions for the same".into()).into());
        }
    }
    for one in wanted {
        let key = [&one.provider, &one.profile_key, &one.unit.key].map(|part| lowered(part));
        let [provider, profile, unit] = key;
        if !active.contains(&(provider, profile, unit)) {
            let told = format!("no version of {} is active", one.unit.key);
            return Err(Failed(told).into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile_rules::faults;

    #[test]
    fn the_versions_in_the_code_can_be_read_and_used() {
        let all = read(IN_CODE.iter()).unwrap();
        assert!(all.len() > 10);
        for one in &all {
            assert!(!is_of_an_operator(one));
            if is_active(one) {
                let others = all.iter().filter(|other| is_active(other));
                assert_eq!(others.filter(|other| other.competes_with(one)).count(), 1);
                let faults = faults(one).unwrap();
                assert!(faults.is_empty(), "{}: {}", one.unit.key, faults.len());
            }
        }
    }

    #[test]
    fn only_an_active_version_of_an_operator_stands_in_the_way() {
        let all = read(IN_CODE.iter()).unwrap();
        let built_in = all.iter().find(|one| is_active(one)).unwrap();
        let mut theirs = built_in.clone();
        theirs.version = "theirs".into();
        assert!(in_place_of(&[theirs.clone()], built_in).is_none());
        theirs.audit = json!({ "createdAt": "2026-01-01T00:00:00.000Z" });
        assert!(in_place_of(&[theirs.clone()], built_in).is_some());
        theirs.profile_key = "another".into();
        assert!(in_place_of(&[theirs.clone()], built_in).is_some());
        assert!(in_place_of(&[theirs.at("deprecated")], built_in).is_none());
    }
}

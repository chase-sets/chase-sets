//! `POST /source-observations/reapply`: has the workers promote once more what was promoted, by the
//! profile versions in force or by those it was read with. `enqueueIntegrationJob` of
//! `source-observation-integration-job-runtime.ts` for what a scope finds, and
//! `enqueueBulkReviewJob` of `source-observation-bulk-review-job-runtime.ts` for the rest.

use crate::store::{Catalog, Fault};
use catalog_source_observation_list::{ListInput, impact::promoted};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_catalog_api::{
    Refused,
    requests::{Asked, Reapplied, Stop, named, under_way},
};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::targets::Asks,
    promotion::{
        profile::{Makes, Version, promoting, small},
        single::is_set,
    },
};
use chase_sets_catalog_integration_jobs_runner::{
    job::Scope,
    postgres::{PROFILES, stored},
    profile::{Stored, reapplying},
    run::snapshot,
};
use chase_sets_event_store::{Pool, column};
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::{HashMap, hash_map::Entry};
use tokio_postgres::types::Type;

/// How the versions are chosen: `reapplyProfileMode`.
const NOW: &str = "current-active-profile";
const ORIGINAL: &str = "original-source-profile";

const READ: &str = "SELECT observation_id, provider_key, normalized->>'kind' FROM catalog_source_observations WHERE observation_id = ANY($1)";

/// What makes a version of a profile the same as another: `integrationProfileSnapshotKey`.
const VERSION: [&str; 4] = [
    "providerKey",
    "profileKey",
    "profileVersion",
    "ingestionUnitKey",
];

/// What a caller reads who names neither. Nobody is taken to mean all that was ever promoted.
pub const NONE: &str = "Reapplying requires selected observations or a scope that names some.";

/// A body that is no JSON names nothing.
pub async fn answer(of: &Asked<'_>, sent: Option<Value>) -> Result<Answer, Stop> {
    let sent = sent.unwrap_or_default();
    let mode = mode(&sent);
    let (named, scope) = (named(&sent)?, scope(&sent["scope"]));
    let job = if finds_some(&scope) {
        found(of, &scope, mode).await?
    } else if named.is_empty() {
        let refused = Answer::error(StatusCode::BAD_REQUEST, "selection_required", NONE);
        return Err(Stop::Told(refused));
    } else {
        chosen(of, &named, mode).await?
    };
    Ok(Answer::new(StatusCode::ACCEPTED, job))
}

/// `parseReapplyProfileMode`
pub fn mode(sent: &Value) -> &'static str {
    match sent["reapplyProfileMode"] == ORIGINAL {
        true => ORIGINAL,
        false => NOW,
    }
}

/// `parseReapplyIntegrationScope` and `normalizeIntegrationJobScope`. What is no text is as good as
/// missing.
fn scope(sent: &Value) -> Scope {
    let text = |name: &str| sent.get(name).filter(|value| value.is_string());
    let either = |name: &str, other: &str| text(name).or_else(|| text(other));
    Scope::read(&json!({
        "provider": either("provider", "source"),
        "profileKey": text("profileKey"),
        "ingestionUnitKey": either("ingestionUnitKey", "unitKey"),
        "language": text("language"),
        "productLineId": text("productLineId"),
        "seriesId": text("seriesId"),
        "setId": either("expansionId", "setId"),
    }))
}

/// `namesReapplyObservations`. A profile or unit alone only says how observations are read.
pub fn finds_some(scope: &Scope) -> bool {
    let places = ["provider", "language", "productLineId", "seriesId", "setId"];
    places.iter().any(|place| scope.of(place).is_some())
}

/// All that was promoted of what a scope finds. Whoever asks for the same again while the first job
/// is under way is told of that one.
pub async fn found(of: &Asked<'_>, scope: &Scope, mode: &'static str) -> Result<Value, Stop> {
    let version = match mode {
        NOW => {
            let versions = versions(of.db, scope.of("provider")).await?;
            let refused =
                |words: String| Answer::error(StatusCode::BAD_REQUEST, "invalid_scope", &words);
            let version = reapplying(&versions, scope);
            Some(version.map_err(|words| Stop::Told(refused(words)))?.clone())
        }
        _ => None,
    };
    let snapshot = version.as_ref().map(kept).transpose()?.unwrap_or_default();
    let jobs = under_way(of.db, "reapply", of.caller).await?;
    if let Some(job) = jobs.into_iter().find(|job| {
        job["scope"] == scope.value()
            && job["reapplyProfileMode"] == mode
            && is_same(&job["profileSnapshot"], &snapshot)
    }) {
        return Ok(job);
    }
    // Another ingestion unit of the provider may have observations in the same place.
    let kind = version.as_ref().map(|version| version.version.kind());
    let kind = kind.filter(|_| scope.of("ingestionUnitKey").is_some());
    let input = ListInput {
        provider: scope.of("provider"),
        language: scope.of("language"),
        product_line_id: scope.of("productLineId"),
        series_id: scope.of("seriesId"),
        set_id: scope.of("setId"),
        ..ListInput::default()
    };
    let units = [(snapshot.clone(), ids(of.db, &input, kind).await?)];
    let work = Reapplied {
        mode,
        named: &[],
        snapshot: &snapshot,
        units: &units,
    };
    work.import(of, &scope.value()).await
}

/// The observations with these ids.
async fn chosen(of: &Asked<'_>, named: &[String], mode: &'static str) -> Result<Value, Stop> {
    let (snapshot, units) = if mode == NOW {
        let mut units = by_version(of.db, named).await?;
        let snapshot = common(&units);
        // Its unit says that an observation is missing. It has the version of the others.
        if let Some((version, _)) = units.iter_mut().find(|(version, _)| version.is_null()) {
            *version = snapshot.clone();
        }
        (snapshot, units)
    } else {
        (Value::Null, vec![(Value::Null, named.to_vec())])
    };
    let work = Reapplied {
        mode,
        named,
        snapshot: &snapshot,
        units: &units,
    };
    work.review(of).await
}

/// `snapshotSelectedReapplyProfiles`: the version that promotes each kind of record of each provider
/// now, with the observations it is for. Those that are not there have none.
async fn by_version(db: &Pool, named: &[String]) -> Result<Vec<(Value, Vec<String>)>, Stop> {
    let mut catalog = Catalog::plain(db).await?;
    let rows = catalog.ask(READ, &[(&named, Type::TEXT_ARRAY)]).await?;
    let mut seen: HashMap<String, (String, String)> = HashMap::new();
    for row in &rows {
        let (id, provider, kind): (String, String, Option<String>) =
            (column(row, 0)?, column(row, 1)?, column(row, 2)?);
        seen.insert(id, (small(&provider), kind.unwrap_or_default()));
    }
    let mut stored: HashMap<&str, Vec<Stored>> = HashMap::new();
    let mut found: HashMap<Option<&(String, String)>, usize> = HashMap::new();
    let mut units: Vec<(Value, Vec<String>)> = Vec::new();
    for id in named {
        let of = seen.get(id);
        if let Some(place) = found.get(&of) {
            units[*place].1.push(id.clone());
            continue;
        }
        let snapshot = match of {
            Some((provider, kind)) => {
                if let Entry::Vacant(place) = stored.entry(provider) {
                    place.insert(read(&mut catalog, provider).await?);
                }
                kept(promotes(&stored[provider.as_str()], provider, kind)?)?
            }
            None => Value::Null,
        };
        found.insert(of, units.len());
        units.push((snapshot, vec![id.clone()]));
    }
    Ok(units)
}

/// `requireCatalogPromotionProfileVersion`, or `requireReferenceDataPromotionProfileVersion`
fn promotes<'a>(stored: &'a [Stored], provider: &str, kind: &str) -> Result<&'a Stored, Refused> {
    let makes = if is_set(kind) {
        Makes::Set
    } else {
        Makes::Item
    };
    let versions: Vec<Version> = stored.iter().map(|one| one.version.clone()).collect();
    let version = promoting(&versions, provider, kind, makes);
    let version = version.map_err(|refusal| Refused(refusal.words))?;
    let place = versions.iter().position(|one| std::ptr::eq(one, version));
    Ok(&stored[place.unwrap_or_default()])
}

/// `commonProfileSnapshot`: the version of all of them, or null where they have several.
fn common(units: &[(Value, Vec<String>)]) -> Value {
    let mut versions = units.iter().map(|(version, _)| version);
    let first = versions.find(|version| !version.is_null());
    let is_common = |first: &&Value| versions.all(|one| one.is_null() || is_same(one, first));
    first.filter(is_common).cloned().unwrap_or_default()
}

pub fn is_same(one: &Value, other: &Value) -> bool {
    VERSION.iter().all(|member| one[member] == other[member])
}

/// What a job keeps of a version.
pub fn kept(version: &Stored) -> Result<Value, Failed> {
    snapshot(version).map_err(Failed)
}

/// The versions of a provider's profiles, or of all of them.
pub async fn versions(db: &Pool, provider: Option<&str>) -> Result<Vec<Stored>, Stop> {
    let mut catalog = Catalog::plain(db).await?;
    let provider = provider.map(small).unwrap_or_default();
    Ok(read(&mut catalog, &provider).await?)
}

async fn read(catalog: &mut Catalog, provider: &str) -> Result<Vec<Stored>, Fault> {
    let rows = catalog.ask(PROFILES, &[(&provider, Type::TEXT)]).await?;
    rows.iter().map(|row| Ok(stored(row)??)).collect()
}

async fn ids(db: &Pool, input: &ListInput<'_>, kind: Option<&str>) -> Result<Vec<String>, Stop> {
    let Some(asked) = promoted(input, kind) else {
        return Ok(Vec::new());
    };
    let mut catalog = Catalog::plain(db).await?;
    let rows = catalog.select(&asked).await?;
    let ids: Result<_, Fault> = rows.iter().map(|row| Ok(column(row, 0)?)).collect();
    Ok(ids?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_scope_is_read_as_the_typescript_reads_it() {
        let read = |sent: Value| scope(&sent).value();
        let sent = json!({
            "source": " tcgdex ", "unitKey": "u", "profileKey": " ", "language": 1,
            "languageCode": "en", "categoryId": "1", "expansionId": "", "setId": "base1",
            "setName": "Base", "productId": "2",
        });
        // An empty expansion is still the one that was named.
        assert_eq!(
            read(sent),
            json!({ "provider": "tcgdex", "ingestionUnitKey": "u" })
        );
        let sent = json!({ "provider": "", "source": "tcgdex", "seriesId": "s", "setId": "a" });
        assert_eq!(read(sent), json!({ "seriesId": "s", "setId": "a" }));
        for sent in [json!("tcgdex"), json!(1), json!(["tcgdex"]), json!(true)] {
            assert_eq!(read(sent), json!({}));
        }
    }

    #[test]
    fn observations_have_one_version_together_if_they_have_the_same() {
        let of = |provider: &str, lifecycle: &str| {
            let version = json!({ "providerKey": provider, "lifecycle": lifecycle });
            (version, vec!["obs_1".to_owned()])
        };
        let none = (Value::Null, vec!["obs_2".to_owned()]);
        let a = of("a", "active");
        assert_eq!(common(&[]), Value::Null);
        assert_eq!(common(std::slice::from_ref(&none)), Value::Null);
        assert_eq!(common(&[none.clone(), a.clone(), of("a", "x")]), a.0);
        assert_eq!(common(&[a, none, of("b", "active")]), Value::Null);
    }
}

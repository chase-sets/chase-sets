//! `GET /source-observations/workbench-surfaces/{surface}`: what one page of the integration workbench
//! draws (`route-modules/primary-workbench-surface-routes.ts`, `admin/primary-workbench-surface-read.ts`).
//! Another crate puts the page together. Here is what it is made from. The settings page and a provider's
//! are told here, the daily one in `daily.rs`.

use crate::{
    daily, overview, preflight,
    routes::{Asking, now},
};
use catalog_control_plane_readiness::overview::read;
use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed, PLATFORM_ADMIN, Params, Query,
    rows::{self, Bind},
};
use chase_sets_catalog_api::requests::{
    self, Selector, Stop, Use, authoring_model, profile_reviews, references, refresh_schedules,
};
use chase_sets_catalog_workbench::{
    context,
    scope::Row,
    selection::Input,
    surface::{self, Filter, Named, Version},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Map, Value, json};
use url::Url;

pub const SURFACE: &str = "/api/catalog/source-observations/workbench-surfaces/{surface}";
/// What is on the lists that a scope is chosen from on the daily page.
pub const SOURCE_OPTIONS: &str =
    "/api/catalog/source-observations/workbench-surfaces/daily/source-options";
/// What an import of the set that is chosen there would ask its provider for.
pub const IMPORT_PREVIEW: &str =
    "/api/catalog/source-observations/workbench-surfaces/daily/import-preview";
pub const NO_SURFACE: &str = "The workbench surface must be daily, governance, or health.";
pub const NO_LOCATION: &str = "The workbench location must be a Catalog admin path.";

/// Below this are the admin's pages of the Catalog.
const PAGES: &str = "/catalog/";
/// The provider whose page offers an operator's own session: `operatorSessionProviderKey`.
pub const OF_A_SESSION: &str = "tcgplayer";
/// What can be done to a version, each with an impact of its own.
const OPERATIONS: [&str; 4] = ["activation", "rollback", "deprecate", "retire"];
/// `listSourceObservationIntegrationScopes`
pub const SCOPES: &str = "SELECT provider_key, language_code, expansion_id, expansion_name, series_id, series_name, product_line_id, product_line_name, total_observations, observed_observations, changed_observations, promoted_observations, rejected_observations, to_char(first_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS first_observed_at, to_char(latest_observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS latest_observed_at, to_char(latest_source_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS latest_source_updated_at FROM catalog_source_observation_integration_scope_summaries WHERE ($1::text IS NULL OR provider_key = $1) AND ($2::text IS NULL OR language_code = $2) AND ($3::text IS NULL OR expansion_id = $3) ORDER BY latest_observed_at DESC, provider_key ASC, language_code ASC";

pub async fn told(
    asking: &Asking,
    caller: &Caller,
    acting: Option<&Acting>,
    params: &Params,
    query: &Query,
) -> Result<Answer, Failed> {
    let surface = params.get("surface");
    match surface {
        "daily" | "governance" | "health" => {}
        // Asked for by a name whose letters are written as numbers, which the routes' own list misses.
        "evidence" => return Ok(Answer::relayed()),
        _ => {
            let code = "invalid_workbench_surface";
            return Ok(Answer::error(StatusCode::NOT_FOUND, code, NO_SURFACE));
        }
    }
    let Some(url) = query.get("location").and_then(page) else {
        return Ok(no_location());
    };
    if surface == "daily" {
        return daily::told(asking, caller, url).await;
    }
    let is_of_a_provider = surface == "health";
    let db = &asking.catalog;
    let provider = is_of_a_provider
        .then(|| context::provider_of(url.path()))
        .flatten();
    let schedules = schedules(db, provider.as_deref()).await;
    let Some(baseline) = baseline(asking, caller, &url, None).await? else {
        return Ok(Answer::relayed());
    };
    let failures = &baseline.failures;
    let (model, impacts) = match Version::of(&url, &baseline.profiles) {
        Some(version) => version_of(db, caller, &version).await?,
        None => (Value::Null, Value::Null),
    };
    let input = baseline.input(&url, caller);
    let named = Named {
        model: &model,
        impacts: &impacts,
    };
    let told = if is_of_a_provider {
        surface::health(&input, named, failures, &now()?)
    } else {
        surface::governance(&input, named, failures, &now()?)
    };
    let (page, failures) = told.map_err(|_| Failed("a page that cannot be told".into()))?;
    Ok(Answer::ok(json!({
        "readModel": page,
        "readModelFailures": failures,
        "catalogSyncScope": null,
        "providerRefreshSchedules": schedules,
        "operatorSession": provider.as_deref() == Some(OF_A_SESSION)
            && acting.is_some_and(is_an_operator)
            && !caller.user_id.is_empty(),
    })))
}

/// `GET ../daily/source-options`
pub async fn source_options(
    asking: &Asking,
    caller: &Caller,
    query: &Query,
) -> Result<Answer, Failed> {
    match query.get("location").and_then(page) {
        Some(url) => daily::source_options(asking, caller, url).await,
        None => Ok(no_location()),
    }
}

/// `GET ../daily/import-preview`
pub async fn import_preview(
    asking: &Asking,
    caller: &Caller,
    query: &Query,
) -> Result<Answer, Failed> {
    match query.get("location").and_then(page) {
        Some(url) => preflight::told(asking, caller, url).await,
        None => Ok(no_location()),
    }
}

fn no_location() -> Answer {
    let code = "invalid_workbench_location";
    Answer::error(StatusCode::BAD_REQUEST, code, NO_LOCATION)
}

/// What every page is made from. A part that cannot be read is named, and the page is told without it.
pub struct Baseline {
    pub scopes: Vec<Row>,
    pub profiles: Vec<Value>,
    pub overview: Value,
    pub failures: Vec<&'static str>,
}

impl Baseline {
    pub fn input<'a>(&'a self, url: &'a Url, caller: &Caller) -> Input<'a> {
        Input {
            url,
            scopes: &self.scopes,
            profiles: &self.profiles,
            overview_failed: self.overview.is_null(),
            overview: &self.overview,
            can_manage: caller.may("catalog.manage"),
        }
    }
}

/// `loadIntegrationsBaseline`. None where only the TypeScript tells what is stored as it is.
pub async fn baseline(
    asking: &Asking,
    caller: &Caller,
    url: &Url,
    audience: Option<&str>,
) -> Result<Option<Baseline>, Failed> {
    let db = &asking.catalog;
    let mut failures = Vec::new();
    let scopes = scopes(db, &Filter::of(url)).await.unwrap_or_else(|_| {
        failures.push(surface::SCOPES);
        Vec::new()
    });
    let asked = read::Query {
        audience,
        provider_send_window: None,
    };
    let mut overview = match overview::document(asking, caller, asked).await {
        Ok(Some((_, overview))) => overview,
        Ok(None) => return Ok(None),
        Err(_) => {
            failures.push(surface::OVERVIEW);
            Value::Null
        }
    };
    let profiles = match profile_reviews(db)
        .await
        .map(|mut told| told["items"].take())
    {
        Ok(Value::Array(profiles)) => profiles,
        _ => {
            // An overview for the daily page was put together without them. It is none either.
            if !overview.is_null() {
                overview = Value::Null;
                failures.push(surface::OVERVIEW);
            }
            failures.push(surface::PROFILES);
            Vec::new()
        }
    };
    Ok(Some(Baseline {
        scopes,
        profiles,
        overview,
        failures,
    }))
}

fn is_an_operator(acting: &Acting) -> bool {
    acting.role_key == PLATFORM_ADMIN && !acting.membership_id.is_empty()
}

/// `readProviderRefreshSchedules`: when the provider of the page is asked what it offers. None for a
/// page of no provider, and null where it cannot be read.
async fn schedules(db: &Pool, provider: Option<&str>) -> Value {
    let Some(provider) = provider else {
        return json!([]);
    };
    match refresh_schedules(db)
        .await
        .map(|mut told| told["items"].take())
    {
        Ok(Value::Array(mut items)) => {
            items.retain(|item| item["providerKey"] == provider);
            items.into()
        }
        _ => Value::Null,
    }
}

/// `workbenchLocation`
fn page(location: &str) -> Option<Url> {
    let url = location
        .starts_with(PAGES)
        .then(|| context::address(location))??;
    (context::is_own(&url) && url.path().starts_with(PAGES)).then_some(url)
}

async fn scopes(db: &Pool, filter: &Filter) -> Result<Vec<Row>, Failed> {
    let binds = [&filter.source, &filter.language, &filter.set_id];
    let binds = binds.map(|value| Bind::Maybe(value.as_deref()));
    let rows = rows::all(db, SCOPES, &binds).await?;
    rows::read(rows.into())
}

/// The version's own documents: its authoring model, and the impact of each operation. Null and none where there is no such version, or where the address leaves open which.
async fn version_of(
    db: &Pool,
    caller: &Caller,
    version: &Version,
) -> Result<(Value, Value), Failed> {
    let named = requests::Named {
        provider: &version.provider_key,
        version: &version.profile_version,
        selector: Selector::named(version.profile_key.as_deref(), version.unit_key.as_deref()),
    };
    let (stored, all) = match named.among_all(db).await {
        Ok(found) => found,
        Err(Stop::Told(_)) => return Ok((Value::Null, json!({}))),
        Err(Stop::Failed(failed)) => return Err(failed),
    };
    let mut impacts = Map::new();
    // One read serves all four, so they are left out together.
    if let Ok(rests) = Use::read(db, caller, &stored).await {
        for operation in OPERATIONS {
            if let Ok(impact) = rests.told(&stored, operation) {
                impacts.insert(operation.into(), impact);
            }
        }
    }
    let count = references(db, std::slice::from_ref(&stored)).await?;
    let count = count.first().copied().unwrap_or_default();
    Ok((authoring_model(&stored, &all, count)?, impacts.into()))
}

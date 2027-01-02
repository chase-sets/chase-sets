//! `GET /source-observations/workbench-surfaces/daily/import-preview`: what an import of the set that the
//! daily page has chosen would ask its provider for (`admin/daily-import-preview.ts`). Only Scrydex is
//! asked, for its account. A list of sets, and one product, are left to the TypeScript API.

use crate::{
    batches::unread,
    daily::{Connection, read, untold},
    routes::{Asking, now},
};
use chase_sets_api_mounts::{Answer, Caller, Failed};
use chase_sets_catalog_integration_jobs_runner::{
    job::Scope,
    postgres::{PROFILES, stored},
    profile::{Stored, chosen},
    run,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::planned::counted;
use chase_sets_catalog_sync_scope_planner::{
    preview::{self, Target},
    scrydex::PROVIDER as SCRYDEX,
};
use chase_sets_catalog_workbench::{context::Context, daily::Asked, scope};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{sync::Mutex, time::timeout};
use tokio_postgres::types::Type;
use url::Url;

/// A page waits no longer for it.
const PATIENCE: Duration = Duration::from_millis(2_500);

/// What came of a selection.
enum Told {
    Preview(Value),
    /// Only the TypeScript API can tell.
    Left,
    /// It cannot be imported, or what it takes cannot be said.
    Nothing,
}

pub async fn told(asking: &Asking, caller: &Caller, mut url: Url) -> Result<Answer, Failed> {
    let baseline = match read(asking, caller, &mut url).await? {
        Ok(baseline) => baseline,
        Err(answer) => return Ok(answer),
    };
    let input = baseline.input(&url, caller);
    let asked = Asked::of(&input, &baseline.failures, &now()?).map_err(untold)?;
    let context = &asked.context;
    let is_said = |text: &Option<String>| text.as_ref().is_some_and(|text| !text.is_empty());
    let parts = [
        &context.provider_key,
        &context.unit_key,
        &context.import_scope,
    ];
    if !parts.into_iter().all(is_said) {
        return Ok(Answer::ok(Value::Null));
    }
    let own = match &context.scope {
        Some(scope) => scope.clone(),
        None => scope::Scope::of_context(context),
    };
    let wanted = own.language_code.as_deref().filter(|own| !own.is_empty());
    let filter = context.filter("language").filter(|own| !own.is_empty());
    if is_said(&own.product_id) && filter.is_some() && wanted.is_some() && filter != wanted {
        return Ok(Answer::ok(Value::Null));
    }
    let expected = own.job_scope(context.unit_key.as_deref(), context);
    let told = match timeout(PATIENCE, previewed(asking, &expected)).await {
        Ok(Ok(Told::Left)) => return Ok(Answer::relayed()),
        Ok(Ok(Told::Preview(told))) if is_of(&told, &expected, context) => {
            let usage = summary(&told["targets"]);
            json!({ "status": "ready", "preview": told, "usageSummary": usage })
        }
        Ok(_) => Value::Null,
        Err(_) => json!({ "status": "unavailable" }),
    };
    Ok(Answer::ok(told))
}

/// `previewIntegrationImport`
async fn previewed(asking: &Asking, expected: &Value) -> Result<Told, Failed> {
    let scope = Scope::read(expected);
    let Some(provider) = scope.of("provider").filter(|_| !scope.is_tcgplayer()) else {
        return Ok(Told::Nothing);
    };
    let is_open = |capability: &str, unit: &str| {
        let stopping = asking.controls.stopping(capability, provider, unit);
        stopping.is_empty()
    };
    if !is_open("import", "") || !is_open("provider-transport", "") {
        return Ok(Told::Nothing);
    }
    let mut db = asking.catalog.session().await?;
    let versions = db.query_into(PROFILES, &[(&"", Type::TEXT)], |rows| {
        let versions = rows.iter().map(|row| stored(row).ok()?.ok());
        versions.collect::<Option<Vec<Stored>>>()
    });
    let versions = versions.await?;
    let versions = versions.ok_or_else(|| Failed("a stored profile".into()))?;
    let Ok(version) = chosen(&versions, &scope, None) else {
        return Ok(Told::Nothing);
    };
    let unit = version.version.unit.as_str();
    if !is_open("import", unit) {
        return Ok(Told::Nothing);
    }
    if scope.of("productId").is_some() {
        return Ok(Told::Left);
    }
    let Ok(snapshot) = run::snapshot(version) else {
        return Ok(Told::Nothing);
    };
    let provider = version.version.provider.as_str();
    let Some(set) = set_of(&scope, provider, &version.version.profile) else {
        return Ok(Told::Left);
    };
    let Some(set) = set else {
        return Ok(Told::Nothing);
    };
    let target = Target {
        set,
        name: scope.of("setName"),
        language: scope.of("language").unwrap_or("en"),
    };
    let target = if provider == SCRYDEX {
        let db = Connection(Mutex::new(db));
        let profiles: Vec<_> = versions.iter().map(run::planned).collect();
        let wanted = preview::counted_by(unit, &target);
        let counts = counted(&db, &asking.environment, &wanted, &profiles).await;
        // Nothing holds a connection while Scrydex is asked.
        drop(db);
        let account = asking.account.live().await?;
        preview::paid(
            unit,
            &target,
            &profiles,
            &counts.map_err(unread)?,
            &account.planned(),
        )
    } else {
        preview::free(provider, unit, &target)
    };
    Ok(match target {
        Ok(target) => Told::Preview(json!({
            "action": "import",
            "providerKey": provider,
            "scope": scope.value(),
            "profileSnapshot": snapshot,
            "targetCount": 1,
            "targets": [target],
        })),
        Err(_) => Told::Nothing,
    })
}

/// The one set that a scope names, as `resolveProviderAdapterImportTargets` has it, and none of a scope
/// without any. None where the provider is asked which sets it has.
fn set_of<'a>(scope: &'a Scope, provider: &str, profile: &Value) -> Option<Option<&'a str>> {
    let lists = profile["optionQueries"].as_array();
    let has = |kind: &str| lists.is_some_and(|all| all.iter().any(|one| one["scope"] == kind));
    let by_line = profile["supportedScopes"].as_array();
    let by_line = by_line.is_some_and(|all| all.iter().any(|one| one == "product-line/category"));
    if has("expansion") {
        // No other provider's sets are written as TCGdex's are.
        let id = scope.of("setId").filter(|_| provider == "tcgdex")?;
        return Some(Some(id));
    }
    if provider == "tcgdex" || by_line && has("set-name") {
        return None;
    }
    Some(scope.of("setId").or(scope.of("setName")))
}

/// Whether two texts are the same but for their case and the blanks around them. Any will do where none
/// is wanted.
fn same(told: Option<&str>, wanted: Option<&str>) -> bool {
    let small = |text: Option<&str>| {
        let text = js::trim(text.unwrap_or_default()).to_lowercase();
        (!text.is_empty()).then_some(text)
    };
    let wanted = small(wanted);
    wanted.is_none() || small(told) == wanted
}

/// `catalogImportPreviewMatchesSelection`
fn is_of(told: &Value, expected: &Value, context: &Context) -> bool {
    let own = context.scope.clone().unwrap_or_default();
    let of = |member: &'static str| expected[member].as_str();
    const MEMBERS: [&str; 5] = [
        "provider",
        "ingestionUnitKey",
        "language",
        "productLineId",
        "seriesId",
    ];
    fits(
        told,
        MEMBERS.map(|member| (member, of(member))),
        [of("setId"), of("setName")],
    ) && fits(
        told,
        [
            ("provider", context.provider_key.as_deref()),
            ("ingestionUnitKey", context.unit_key.as_deref()),
            ("language", own.language_code.as_deref()),
            ("productLineId", own.product_line_id.as_deref()),
            ("seriesId", own.series_id.as_deref()),
        ],
        [own.expansion_id.as_deref(), own.expansion_name.as_deref()],
    )
}

fn fits(told: &Value, members: [(&str, Option<&str>); 5], sets: [Option<&str>; 2]) -> bool {
    let scope = &told["scope"];
    let has = |member: &str, wanted| same(scope[member].as_str(), wanted);
    let sets: Vec<_> = sets.into_iter().filter(|set| !same(None, *set)).collect();
    same(told["providerKey"].as_str(), members[0].1)
        && members
            .into_iter()
            .all(|(member, wanted)| has(member, wanted))
        && (sets.is_empty()
            || sets
                .iter()
                .any(|set| has("setId", *set) || has("setName", *set)))
}

/// `summarizeCatalogImportPreviewUsage` of the one set.
fn summary(targets: &Value) -> Value {
    let usage = &targets[0]["usageEstimate"];
    let fields = usage["selectedFields"].as_array();
    let mut known = Vec::new();
    for field in fields.into_iter().flatten() {
        if !known.contains(&field) {
            known.push(field);
        }
    }
    json!({
        "requestStrategy": usage["requestStrategy"],
        "estimateState": usage["estimateState"],
        "estimatedRequestCount": usage["estimatedRequestCount"],
        "estimateReason": usage["estimateReason"],
        "usageCheckState": usage["usageCheckState"],
        "pageSize": usage["pageSize"],
        "selectedFields": known,
        "perRecordFallbackReason": usage["perRecordFallbackReason"],
        "creditDiagnostic": usage["creditDiagnostic"],
        "degradedDiagnostic": usage["degradedDiagnostic"],
    })
}

//! What a scope would ask each provider for, without asking anybody and without storing anything.
//! `createCatalogScopeSyncStateRuntime` of `source-observation-catalog-sync-run-runtime.ts`.
use super::{
    paid,
    start::{at, settled},
};
use chase_sets_catalog_integration_jobs_runner::{
    postgres::{Reads, listed},
    profile::Stored,
    run,
};
use chase_sets_catalog_sync_scope_planner::{
    game, mapping::Mapping, plan, scope::ReferenceKind, scrydex::Counts,
};
use chase_sets_projection_runner::{js, postgres::Error};
use serde_json::Value;
use tokio_postgres::types::Type;

/// `listAcceptedProviderScopeMappingsByScopeRecord`
const MAPPINGS: &str =
    "SELECT provider_key, unit_key, product_line_id, series_id, set_id, set_name,
            language_coordinates, mapping_id,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
            disposition, disposition_reason
     FROM catalog_provider_scope_mappings
     WHERE scope_record_id = $1 AND review_status IN ('accepted', 'auto-accepted')
     ORDER BY provider_key ASC, unit_key ASC, set_name ASC NULLS LAST, set_id ASC NULLS LAST";

/// `previewCatalogSyncScope`, by these versions of the profiles. The inner error is what the scope
/// does not say, for the operator. The counts of a provider's sets are those of `environment`.
pub async fn planned(
    db: &impl Reads,
    environment: &str,
    stored: &[Stored],
    scope: &Value,
) -> Result<Result<Value, &'static str>, Error> {
    let mappings = mappings(db, scope).await?;
    let profiles: Vec<_> = stored.iter().map(run::planned).collect();
    let by = |counts: &Counts| plan(scope, &mappings, &profiles, counts);
    let plan = match by(&Counts::new()) {
        Ok(plan) => plan,
        Err(words) => return Ok(Err(words)),
    };
    let counts = paid::counted(db, environment, &plan, &profiles).await?;
    if counts.is_empty() {
        return Ok(Ok(plan));
    }
    by(&counts).map(Ok).map_err(|_| Error::State)
}

/// The units of a plan that only a batch with a limit may ask for, since their requests are paid for:
/// `listCatalogSyncUnitsNeedingCreditLimit`.
pub async fn limited(db: &impl Reads, plan: &Value) -> Result<Vec<String>, Error> {
    /// Nobody is told of the import that a unit was settled by.
    const NOBODY: [&str; 3] = [""; 3];
    let mut limited = Vec::new();
    let units = run::selected(plan).map_err(|_| Error::State)?;
    for unit in units.iter().filter(|unit| unit.is_paid()) {
        let own = settled(db, &NOBODY, &plan["scope"], (unit, false), None).await?;
        if own.is_none() {
            limited.push(unit.unit().to_owned());
        }
    }
    Ok(limited)
}

/// The accepted mappings of a scope, each with where the marketplace lists its set.
async fn mappings(db: &impl Reads, scope: &Value) -> Result<Vec<Mapping>, Error> {
    let reference = |member: &str| scope["reference"][member].as_str().unwrap_or_default();
    let record = js::trim(reference("scopeRecordId"));
    let is_set = ["set", "expansion"].contains(&reference("kind"));
    let mut mappings = Vec::new();
    for row in db.read(MAPPINGS, &[(&record, Type::TEXT)]).await? {
        let said = |of: Option<String>| {
            let of = of.map(|text| js::trim(&text).to_owned());
            of.filter(|text| !text.is_empty())
        };
        let unit: String = at(&row, 1)?;
        let asks_for_products = game::asks_for_products(&unit, ReferenceKind::Set);
        let set_name: Option<String> = at(&row, 5)?;
        let set_name = match asks_for_products {
            // As the marketplace writes it.
            true => set_name.filter(|name| !name.is_empty()),
            false => said(set_name),
        };
        let language: Option<Value> = at(&row, 6)?;
        let language = language.and_then(|of| of["languageCode"].as_str().map(str::to_owned));
        mappings.push(Mapping {
            scope_record_id: record.to_owned(),
            provider_key: js::trim(at(&row, 0)?).to_lowercase(),
            unit_key: js::trim(&unit).to_owned(),
            product_line_id: said(at(&row, 2)?),
            series_id: said(at(&row, 3)?),
            set_id: said(at(&row, 4)?),
            set_name,
            language_code: said(language).map(|code| code.to_lowercase()),
            mapping_id: at(&row, 7)?,
            mapping_version: at(&row, 8)?,
            disposition: at(&row, 9)?,
            disposition_reason: at(&row, 10)?,
            sealed_coordinates: None,
        });
    }
    if is_set {
        place(db, &mut mappings).await?;
    }
    Ok(mappings)
}

/// `resolveSealedRequestCoordinates`. It holds no row: the extension's answer is checked again.
async fn place(db: &impl Reads, mappings: &mut [Mapping]) -> Result<(), Error> {
    let line = |of: &Mapping| {
        let line = game::products_line(&of.unit_key)?;
        of.names_a_set_of(line).then_some(line)
    };
    let named: Vec<&Mapping> = mappings.iter().filter(|of| line(of).is_some()).collect();
    if named.is_empty() {
        return Ok(());
    }
    let sets = listed(db, &named).await?;
    for mapping in mappings {
        mapping.sealed_coordinates = line(mapping).and_then(|line| mapping.found(line, &sets));
    }
    Ok(())
}

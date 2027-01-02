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
    game, mapping::Mapping, plan, plan_for_page, profile::Profile, scope::ReferenceKind,
    scrydex::Counts,
};
use chase_sets_projection_runner::{js, postgres::Error};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};
use tokio_postgres::{Row, types::Type};

/// `listAcceptedProviderScopeMappingsByScopeRecord`, and what the transaction does with the rows.
macro_rules! mappings {
    ($then:literal) => {
        concat!(
            "SELECT provider_key, unit_key, product_line_id, series_id, set_id, set_name,
                    language_coordinates, mapping_id,
                    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
                    disposition, disposition_reason, review_status
             FROM catalog_provider_scope_mappings
             WHERE scope_record_id = $1 AND review_status IN ('accepted', 'auto-accepted')
             ORDER BY provider_key ASC, unit_key ASC, set_name ASC NULLS LAST,
                 set_id ASC NULLS LAST",
            $then
        )
    };
}
const MAPPINGS: &str = mappings!("");
const HELD_MAPPINGS: &str = mappings!(" FOR SHARE");

/// The same of many scopes: `resolveAcceptedMappings` of `scope-sync-batches/api/planner.ts`.
const ALL_MAPPINGS: &str =
    "SELECT provider_key, unit_key, product_line_id, series_id, set_id, set_name,
            language_coordinates, mapping_id,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
            disposition, disposition_reason, scope_record_id, review_status
     FROM catalog_provider_scope_mappings
     WHERE scope_record_id = ANY($1) AND review_status IN ('accepted', 'auto-accepted')
     ORDER BY scope_record_id ASC, provider_key ASC, unit_key ASC";

/// The latest of what was imported for each unit under these keys:
/// `listCatalogScopeSyncUnitCompletion`.
const COMPLETED: &str = "SELECT state.scope_key, state.provider_key, state.unit_key,
            state.child_execution_scope, state.state, coalesce(job.status = 'completed', false)
     FROM catalog_scope_sync_state AS state
     LEFT JOIN catalog_source_observation_integration_durable_jobs AS job
       ON job.job_id = state.last_job_id
     WHERE state.scope_key = ANY($1)
     ORDER BY state.updated_at DESC";

/// `listCatalogScopesHoldingConflictedMergeCandidates`
const CONFLICTED: &str = "SELECT DISTINCT scope_record_id FROM catalog_merge_candidates
     WHERE scope_record_id = ANY($1) AND status = 'has-conflicts'";

/// An accepted mapping of a scope, and what a batch tells of it beside.
#[derive(Clone, Debug)]
pub struct Accepted {
    pub mapping: Mapping,
    /// As it is stored.
    pub unit: String,
    pub review: String,
}

/// The accepted mappings of these scopes. Of `sets`, which are the scopes that are one set, each
/// says where the marketplace lists it.
pub async fn accepted(
    db: &impl Reads,
    records: &[&str],
    sets: &[&str],
) -> Result<Vec<Accepted>, Error> {
    let rows = db
        .read(ALL_MAPPINGS, &[(&records, Type::TEXT_ARRAY)])
        .await?;
    let read = |row: &Row| {
        Ok(Accepted {
            mapping: mapping(row, at(row, 11)?)?,
            unit: at(row, 1)?,
            review: at(row, 12)?,
        })
    };
    let mut all = rows.iter().map(read).collect::<Result<Vec<_>, Error>>()?;
    let of_sets = all.iter_mut().map(|one| &mut one.mapping);
    let of_sets = of_sets.filter(|of| sets.contains(&of.scope_record_id.as_str()));
    place(db, &mut of_sets.collect::<Vec<_>>()).await?;
    Ok(all)
}

/// What Catalog counted of the sets that a plan made without counts asks for.
pub async fn counted(
    db: &impl Reads,
    environment: &str,
    plan: &Value,
    profiles: &[Profile],
) -> Result<Counts, Error> {
    paid::counted(db, environment, plan, profiles).await
}

/// Whether a batch of these plans may be stored, for who has the ledger of what is paid for until this
/// transaction ends: `reserveBatch` of `scope-sync-batches/api/count-runtime.ts`.
pub async fn may_reserve(
    db: &impl Reads,
    environment: &str,
    plans: &[&Value],
    profiles: &[Profile],
) -> Result<bool, Error> {
    paid::may_reserve(db, environment, plans, profiles).await
}

/// Which of these scopes hold a candidate that conflicts keep from being promoted.
pub async fn conflicted(db: &impl Reads, records: &[String]) -> Result<Vec<String>, Error> {
    if records.is_empty() {
        return Ok(Vec::new());
    }
    let rows = db.read(CONFLICTED, &[(&records, Type::TEXT_ARRAY)]).await?;
    rows.iter().map(|row| at(row, 0)).collect()
}

/// How many of these plans a sync would skip whole, because each selected unit is imported already:
/// `countCatalogSyncScopesAlreadyImported`.
pub async fn already_imported(db: &impl Reads, plans: &[&Value]) -> Result<usize, Error> {
    let mut scopes = Vec::new();
    for plan in plans {
        let units = run::selected(plan).map_err(|_| Error::State)?;
        if !units.is_empty() {
            scopes.push((&plan["scope"], units));
        }
    }
    if scopes.is_empty() {
        return Ok(0);
    }
    let record = |scope: &Value| -> String {
        let id = scope["reference"]["scopeRecordId"].as_str();
        id.unwrap_or_default().to_owned()
    };
    let records: Vec<String> = scopes.iter().map(|(scope, _)| record(scope)).collect();
    let conflicted = conflicted(db, &records).await?;

    let keys: BTreeSet<String> = scopes
        .iter()
        .flat_map(|(scope, units)| units.iter().flat_map(|unit| unit.keys(scope)))
        .collect();
    let keys: Vec<String> = keys.into_iter().collect();
    let rows = db.read(COMPLETED, &[(&keys, Type::TEXT_ARRAY)]).await?;
    let mut latest = HashMap::<[&str; 3], usize>::new();
    for (place, row) in rows.iter().enumerate() {
        let of = [at(row, 0)?, at(row, 1)?, at(row, 2)?];
        latest.entry(of).or_insert(place);
    }
    let mut imported = 0;
    for (scope, units) in &scopes {
        let holds_conflicts = conflicted.contains(&record(scope));
        let mut is_done = true;
        for unit in units {
            let keys = unit.keys(scope);
            let found = keys.iter().filter_map(|key| {
                let of = [key.as_str(), unit.provider(), unit.unit()];
                latest.get(&of)
            });
            is_done = is_done
                && match found.min() {
                    Some(place) if unit.may_be_skipped(holds_conflicts) => {
                        let row = &rows[*place];
                        at(row, 5)? && unit.is_settled(at(row, 4)?, &at(row, 3)?)
                    }
                    _ => false,
                };
        }
        imported += usize::from(is_done);
    }
    Ok(imported)
}

/// `previewCatalogSyncScope`, by these versions of the profiles. The inner error is what the scope
/// does not say, for the operator. The counts of a provider's sets are those of `environment`.
pub async fn planned(
    db: &impl Reads,
    environment: &str,
    stored: &[Stored],
    scope: &Value,
) -> Result<Result<Value, &'static str>, Error> {
    planned_by(plan, db, environment, stored, scope).await
}

/// The same as a set's own page asks for it.
pub async fn planned_for_page(
    db: &impl Reads,
    environment: &str,
    stored: &[Stored],
    scope: &Value,
) -> Result<Result<Value, &'static str>, Error> {
    planned_by(plan_for_page, db, environment, stored, scope).await
}

type Plan = fn(&Value, &[Mapping], &[Profile], &Counts) -> Result<Value, &'static str>;

async fn planned_by(
    plan: Plan,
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
    let own = of_scope(db, record, false).await?;
    let mut mappings: Vec<Mapping> = own.into_iter().map(|of| of.mapping).collect();
    if is_set {
        place(db, &mut mappings.iter_mut().collect::<Vec<_>>()).await?;
    }
    Ok(mappings)
}

/// The accepted mappings of a scope. Those that are `held` stay as they are until the transaction ends.
pub(super) async fn of_scope(
    db: &impl Reads,
    record: &str,
    held: bool,
) -> Result<Vec<Accepted>, Error> {
    let sql = if held { HELD_MAPPINGS } else { MAPPINGS };
    let rows = db.read(sql, &[(&record, Type::TEXT)]).await?;
    let read = |row: &Row| {
        Ok(Accepted {
            mapping: mapping(row, record)?,
            unit: at(row, 1)?,
            review: at(row, 11)?,
        })
    };
    rows.iter().map(read).collect()
}

/// The first columns of either statement.
fn mapping(row: &Row, record: &str) -> Result<Mapping, Error> {
    let said = |of: Option<String>| {
        let of = of.map(|text| js::trim(&text).to_owned());
        of.filter(|text| !text.is_empty())
    };
    let unit: String = at(row, 1)?;
    let asks_for_products = game::asks_for_products(&unit, ReferenceKind::Set);
    let set_name: Option<String> = at(row, 5)?;
    let set_name = match asks_for_products {
        // As the marketplace writes it.
        true => set_name.filter(|name| !name.is_empty()),
        false => said(set_name),
    };
    let language: Option<Value> = at(row, 6)?;
    let language = language.and_then(|of| of["languageCode"].as_str().map(str::to_owned));
    Ok(Mapping {
        scope_record_id: record.to_owned(),
        provider_key: js::trim(at(row, 0)?).to_lowercase(),
        unit_key: js::trim(&unit).to_owned(),
        product_line_id: said(at(row, 2)?),
        series_id: said(at(row, 3)?),
        set_id: said(at(row, 4)?),
        set_name,
        language_code: said(language).map(|code| code.to_lowercase()),
        mapping_id: at(row, 7)?,
        mapping_version: at(row, 8)?,
        disposition: at(row, 9)?,
        disposition_reason: at(row, 10)?,
        sealed_coordinates: None,
    })
}

/// `resolveSealedRequestCoordinates`. It holds no row: the extension's answer is checked again.
async fn place(db: &impl Reads, mappings: &mut [&mut Mapping]) -> Result<(), Error> {
    let line = |of: &Mapping| {
        let line = game::products_line(&of.unit_key)?;
        of.names_a_set_of(line).then_some(line)
    };
    let named = mappings.iter().map(|of| &**of);
    let named: Vec<&Mapping> = named.filter(|of| line(of).is_some()).collect();
    if named.is_empty() {
        return Ok(());
    }
    let sets = listed(db, &named).await?;
    for mapping in mappings.iter_mut() {
        mapping.sealed_coordinates = line(mapping).and_then(|line| mapping.found(line, &sets));
    }
    Ok(())
}

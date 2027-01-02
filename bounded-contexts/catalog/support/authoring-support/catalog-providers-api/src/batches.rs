//! What an operator is told of a batch of syncs before it is confirmed: `POST /scope-sync-batches/preview`.
//! `batch.rs` has its rules. Here the scopes are read and planned, and Scrydex is asked where a plan needs
//! to know how its account stands.

use crate::{
    batch::{self, Chosen, Excluded, Plan, Record, Selection, Told, Wanted, needed},
    daily::Connection,
    routes::{Asking, now},
    units,
    usage::Usage,
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_catalog_api::requests::Stop;
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::Controls;
use chase_sets_catalog_integration_jobs_runner::{
    postgres::{PROFILES, stored},
    run,
};
use chase_sets_catalog_scope_sync_batch_runner::postgres::planned::{
    Accepted, accepted, already_imported, counted,
};
use chase_sets_catalog_sync_scope_planner::{
    Blocker, game,
    gates::{self, Gates, Readiness},
    mapping::Mapping,
    plan, plan_behind,
    profile::Profile,
    scrydex::Counts,
};
use chase_sets_event_store::{
    DbError, Param, Row, Session, Type, column, room::changes_only_databases,
};
use chase_sets_projection_runner::postgres::Error;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use tokio::sync::{Mutex, Semaphore};

/// How many scopes are planned here. The plans of more are left to the TypeScript API, because all of them
/// are held until the answer is made.
pub const MOST: usize = 250;
/// One request at a time holds the plans of a batch.
pub static PLANNING: Semaphore = Semaphore::const_new(1);

/// What a batch reads of each of its scopes.
const COLUMNS: &str = "scope_record_id,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
    lifecycle_status, scope_kind, product_domain";
const CHOSEN: &str = "scope_record_id = ANY($1)";
const MATCHING: &str = "lifecycle_status = 'active'
    AND ($1::text IS NULL OR product_domain = $1)
    AND ($2::text IS NULL OR scope_kind = $2)
    AND ($3::text IS NULL OR language_editions ? $3)";
/// The one game whose sets are chosen by the languages they appeared in.
const BY_LANGUAGE: &str = "pokemon";

/// `resolveScopeRecords`: these columns of the scopes that were chosen, and of one more than are planned here.
pub async fn chosen(
    db: &mut Session,
    columns: &str,
    selection: &Selection,
) -> Result<Vec<Row>, DbError> {
    let sql = |which: &str| {
        format!(
            "SELECT {columns} FROM catalog_scope_records
             WHERE {which} ORDER BY scope_record_id ASC LIMIT 251"
        )
    };
    match selection {
        Selection::Ids(ids) if ids.is_empty() => Ok(Vec::new()),
        Selection::Ids(ids) => db.query(&sql(CHOSEN), &[(ids, Type::TEXT_ARRAY)]).await,
        Selection::Matching {
            domain,
            kind,
            language,
        } => {
            let is_by_language = domain.as_deref().and_then(game::domain) == Some(BY_LANGUAGE);
            let language = language.as_ref().filter(|_| is_by_language);
            let binds: [Param; 3] = [
                (domain, Type::TEXT),
                (kind, Type::TEXT),
                (&language, Type::TEXT),
            ];
            db.query(&sql(MATCHING), &binds).await
        }
    }
}

async fn records(db: &mut Session, selection: &Selection) -> Result<Vec<Record>, Failed> {
    let rows = chosen(db, COLUMNS, selection).await?;
    let read = |row| {
        Ok(Record {
            id: column(row, 0)?,
            version: column(row, 1)?,
            status: column(row, 2)?,
            kind: column(row, 3)?,
            domain: column(row, 4)?,
        })
    };
    rows.iter().map(read).collect()
}

/// What the scopes of a batch are planned by.
struct Read {
    records: Vec<Record>,
    mappings: Vec<Accepted>,
    profiles: Vec<Profile>,
    versions: Vec<units::Version>,
}

pub fn unread(_: Error) -> Failed {
    Failed("what a batch is planned by could not be read".into())
}

/// None where there are more scopes than are planned here.
async fn read(asking: &Asking, selection: &Selection) -> Result<Option<Read>, Failed> {
    let versions = units::versions(&asking.catalog).await?;
    let mut db = asking.catalog.session().await?;
    let records = records(&mut db, selection).await?;
    if records.len() > MOST {
        return Ok(None);
    }
    let profiles = db.query_into(PROFILES, &[(&"", Type::TEXT)], |rows| {
        let versions = rows.iter().map(|row| {
            let stored = stored(row).ok()?.ok()?;
            Some(run::planned(&stored))
        });
        versions.collect::<Option<Vec<_>>>()
    });
    let profiles = profiles.await?.ok_or_else(|| unread(Error::State))?;
    let of = |is_set: bool| -> Vec<&str> {
        let chosen = records.iter();
        let chosen = chosen.filter(|one| !is_set || ["set", "expansion"].contains(&&*one.kind));
        chosen.map(|one| one.id.as_str()).collect()
    };
    let mappings = accepted(&Connection(Mutex::new(db)), &of(false), &of(true)).await;
    let mappings = mappings.map_err(unread)?;
    Ok(Some(Read {
        records,
        mappings,
        profiles,
        versions,
    }))
}

/// How each unit stands while the scopes are planned. What is not known yet is noted, and keeps no unit out.
struct Stand<'a> {
    controls: &'a Controls,
    versions: &'a [units::Version],
    account: Option<&'a Usage>,
    live: Option<&'a Usage>,
    asks_for_account: AtomicBool,
    asks_for_usage: AtomicBool,
    /// Something that only the TypeScript API can tell.
    is_unknown: AtomicBool,
}

impl<'a> Stand<'a> {
    fn new(
        asking: &'a Asking,
        read: &'a Read,
        account: Option<&'a Usage>,
        live: Option<&'a Usage>,
    ) -> Self {
        Self {
            controls: &asking.controls,
            versions: &read.versions,
            account,
            live,
            asks_for_account: AtomicBool::new(false),
            asks_for_usage: AtomicBool::new(false),
            is_unknown: AtomicBool::new(false),
        }
    }
}

impl Gates for Stand<'_> {
    fn rollout(&self, profile: &Profile) -> (Vec<Value>, Vec<Blocker>) {
        let mut stops = Vec::new();
        let evidence = ["provider-transport", "import"].map(|capability| {
            let stopping = self
                .controls
                .stopping(capability, profile.provider(), &profile.unit);
            if let Some(first) = stopping.first() {
                stops.push(Blocker::new(
                    "provider-rollout-blocked",
                    first.says,
                    "Open the provider rollout gate before confirming this sync.",
                ));
            }
            let controls = stopping
                .iter()
                .map(|one| json!({ "controlId": one.id, "status": "blocked" }));
            json!({
                "capability": capability,
                "allowed": stopping.is_empty(),
                "controls": controls.collect::<Vec<_>>(),
            })
        });
        (evidence.into(), stops)
    }

    fn readiness(&self, profile: &Profile) -> Readiness {
        let unit = (profile.provider(), profile.unit.as_str());
        if let Some(known) = units::standing(unit, self.versions, self.account) {
            return known;
        }
        if profile.provider() == batch::PAID && self.account.is_none() {
            self.asks_for_account.store(true, Relaxed);
        } else {
            self.is_unknown.store(true, Relaxed);
        }
        Readiness::default()
    }

    fn usage(&self) -> gates::Usage<'_> {
        self.live.map(Usage::planned).unwrap_or_else(|| {
            self.asks_for_usage.store(true, Relaxed);
            gates::Usage {
                check: "unavailable",
                credits: None,
                degraded: None,
            }
        })
    }
}

/// The scopes of a batch, planned.
pub struct Resolved {
    pub plans: Vec<Plan>,
    pub excluded: Vec<Excluded>,
    /// The versions they were planned by.
    pub profiles: Vec<Profile>,
}

impl Resolved {
    /// What each scope would ask its providers for.
    pub fn asked(&self) -> Vec<&Value> {
        let plans = self.plans.iter();
        plans.map(|plan| &plan.0["participationPreview"]).collect()
    }
}

/// A scope that was chosen, with the units it needs, what is asked for it and its mappings.
type Asked<'a> = (Wanted<'a>, Vec<String>, Value, Vec<Mapping>);

/// None where the TypeScript API has to say.
async fn wanted<'a>(read: &'a Read, selection: &'a Selection) -> Option<Vec<Asked<'a>>> {
    let none = Counts::new();
    let mut wanted = Vec::with_capacity(read.records.len());
    for record in &read.records {
        let one = Wanted::of(record, &read.mappings, selection);
        let mut needs = Vec::new();
        if one.is_mapped() {
            needs = needed(&plan(&one.bare, &[], &read.profiles, &none).ok()?);
        }
        let scope = one.scope(&needs);
        let mappings = one.mappings();
        wanted.push((one, needs, scope, mappings));
        tokio::task::yield_now().await;
    }
    Some(wanted)
}

/// What has to be known besides, so that the scopes can be planned.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Lacks {
    Nothing,
    Account,
    Usage,
    /// Something that only the TypeScript API can tell.
    Another,
}

/// What it plans is let go.
async fn lacks(stand: &Stand<'_>, wanted: &[Asked<'_>], profiles: &[Profile]) -> Lacks {
    let none = Counts::new();
    for (_, _, scope, mappings) in wanted {
        if plan_behind(Some(stand), scope, mappings, profiles, &none).is_err() {
            return Lacks::Another;
        }
        tokio::task::yield_now().await;
    }
    if stand.is_unknown.load(Relaxed) {
        Lacks::Another
    } else if stand.asks_for_account.load(Relaxed) {
        Lacks::Account
    } else if stand.asks_for_usage.load(Relaxed) {
        Lacks::Usage
    } else {
        Lacks::Nothing
    }
}

/// Whether these scopes can be planned here, for which nobody but the database is asked.
pub async fn is_planned_here(asking: &Asking, selection: &Selection) -> Result<bool, Failed> {
    let Some(read) = read(asking, selection).await? else {
        return Ok(false);
    };
    let Some(wanted) = wanted(&read, selection).await else {
        return Ok(false);
    };
    let stand = Stand::new(asking, &read, None, None);
    Ok(lacks(&stand, &wanted, &read.profiles).await != Lacks::Another)
}

/// `createScopeSyncBatchPlanner`. None where the TypeScript API has to say.
pub async fn resolved(asking: &Asking, selection: &Selection) -> Result<Option<Resolved>, Failed> {
    let Some(read) = read(asking, selection).await? else {
        return Ok(None);
    };
    let Some(wanted) = wanted(&read, selection).await else {
        return Ok(None);
    };

    // Each look tells what is missing for the next. No connection is held while Scrydex is asked.
    let (mut account, mut live) = (None, None);
    loop {
        let stand = Stand::new(asking, &read, account.as_deref(), live.as_ref());
        match lacks(&stand, &wanted, &read.profiles).await {
            Lacks::Another => return Ok(None),
            Lacks::Account => account = Some(asking.account.usage().await?),
            Lacks::Usage => live = Some(asking.account.live().await?),
            Lacks::Nothing => break,
        }
    }

    let none = Counts::new();
    let stand = Stand::new(asking, &read, account.as_deref(), live.as_ref());
    let db = Connection(Mutex::new(asking.catalog.session().await?));
    let (mut plans, mut excluded) = (Vec::new(), Vec::new());
    let unplanned = |_| Failed("a scope that was planned cannot be planned again".into());
    for (one, needs, scope, mappings) in wanted {
        let by = |counts: &Counts| {
            plan_behind(Some(&stand), &scope, &mappings, &read.profiles, counts).map_err(unplanned)
        };
        let mut plan = by(&none)?;
        let counts = counted(&db, &asking.environment, &plan, &read.profiles).await;
        let counts = counts.map_err(unread)?;
        if !counts.is_empty() {
            plan = by(&counts)?;
        }
        match one.told(&needs, scope, plan) {
            Told::Planned(plan) => plans.push(plan),
            Told::Excluded(scope) => excluded.push(scope),
        }
        tokio::task::yield_now().await;
    }
    Ok(Some(Resolved {
        plans,
        excluded,
        profiles: read.profiles,
    }))
}

pub async fn preview(asking: &Asking, sent: &Value) -> Result<Answer, Stop> {
    let chosen = Chosen::read(sent)?;
    changes_only_databases();
    let _turn = PLANNING.acquire().await;
    let Some(resolved) = resolved(asking, &chosen.selection).await? else {
        return Ok(Answer::relayed());
    };
    let mut told = batch::preview(&chosen, &resolved.plans, &resolved.excluded, &now()?);
    let db = asking.catalog.session().await?;
    let imported = already_imported(&Connection(Mutex::new(db)), &resolved.asked()).await;
    told["alreadyImportedScopes"] = imported.map_err(unread)?.into();
    Ok(Answer::ok(told))
}

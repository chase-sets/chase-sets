//! What an operator confirms of a batch of syncs: `POST /scope-sync-batches/confirm`. Its scopes are planned
//! again, and it is stored for the workers only where they come to what the operator saw. `confirm` of
//! `scope-sync-batches/api/runtime.ts` and `reserveBatch` of `api/count-runtime.ts`.

use crate::{
    batch::{self, Confirmed},
    batches::{PLANNING, Resolved, resolved, unread},
    daily::Connection,
    routes::{Asking, now},
};
use chase_sets_api_mounts::{Answer, Caller};
use chase_sets_catalog_api::requests::{
    Stop, add_batch, batch_overlap, batch_under_way, completed_batch, importing_again,
    lock_importing_again, lock_ledger, sync_run,
};
use chase_sets_catalog_integration_jobs_runner::run::{self, Selected};
use chase_sets_catalog_scope_sync_batch_runner::postgres::planned::{conflicted, may_reserve};
use chase_sets_event_store::{Session, Trace, room::changes_only_databases};
use chase_sets_projection_runner::postgres::Error;
use http::StatusCode;
use serde_json::{Value, json};
use tokio::sync::Mutex;

/// `CountAcquisitionRefused`
pub const HELD: [&str; 2] = [
    "count-acquisition-refused",
    "Count acquisition is blocked. Redisplay the quote or review retained usage and uncertain spend.",
];

fn stored(batch: Value) -> Answer {
    Answer::new(StatusCode::ACCEPTED, batch)
}

pub async fn confirm(
    asking: &Asking,
    caller: &Caller,
    trace: Option<&Trace>,
    sent: &Value,
) -> Result<Answer, Stop> {
    // The check of Scrydex's account is kept by itself, and asking for it once more changes nothing.
    changes_only_databases();
    let Some(confirmed) = Confirmed::read(sent)? else {
        return Ok(Answer::relayed());
    };
    let fingerprint = confirmed.fingerprint.as_str();
    // Before planning, so a repeated confirmation is answered also when the plan has changed since, which
    // what its batch holds of the month can do.
    {
        let mut db = asking.catalog.session().await?;
        if let Some(batch) = started(&mut db, &confirmed, caller).await? {
            return Ok(stored(batch));
        }
    }
    let _turn = PLANNING.acquire().await;
    let Some(current) = resolved(asking, &confirmed.chosen.selection).await? else {
        return Ok(Answer::relayed());
    };
    let Resolved {
        plans, excluded, ..
    } = &current;
    let mut preview = batch::preview(&confirmed.chosen, plans, excluded, &now()?);
    if let Some((code, message)) = confirmed.refusal(&preview) {
        let told = json!({
            "error": { "code": code, "message": message },
            "currentPreview": preview,
        });
        return Ok(Answer::new(StatusCode::CONFLICT, told));
    }
    if let Some(at) = &confirmed.previewed_at {
        preview["confirmedPreviewAt"] = at.as_str().into();
    } else if let Some(batch) = settled(asking, caller, &current, fingerprint).await? {
        return Ok(stored(batch));
    }
    reserve(asking, caller, trace, &confirmed, &current, &preview).await
}

/// The batch of the same plan that answers for this one, because nothing would be asked for anew.
async fn settled(
    asking: &Asking,
    caller: &Caller,
    current: &Resolved,
    fingerprint: &str,
) -> Result<Option<Value>, Stop> {
    let units = |plan: &Value| {
        let units = run::selected(plan);
        units.map_err(|_| unread(Error::State))
    };
    let mut free = Vec::new();
    for plan in current.asked() {
        let units = units(plan)?;
        // The sets of a marketplace change, and its cards are linked to the items that a set has then.
        if !units.iter().all(|unit| unit.may_be_skipped(false)) {
            return Ok(None);
        }
        if units.iter().any(Selected::is_free_to_repeat) {
            let record = plan["scope"]["reference"]["scopeRecordId"].as_str();
            free.push(record.unwrap_or_default().to_owned());
        }
    }
    let batch = {
        let mut db = asking.catalog.session().await?;
        completed_batch(&mut db, fingerprint, caller).await?
    };
    let Some(batch) = batch else {
        return Ok(None);
    };
    for unit in batch["units"].as_array().into_iter().flatten() {
        let Some(id) = unit["syncRunId"].as_str().filter(|id| !id.is_empty()) else {
            return Ok(None);
        };
        let run = sync_run(&asking.catalog, id, caller).await?;
        if !run.is_some_and(|run| is_completed(&run)) {
            return Ok(None);
        }
    }
    // A candidate with conflicts is looked at again only when its set is.
    let db = asking.catalog.session().await?;
    let conflicted = conflicted(&Connection(Mutex::new(db)), &free).await;
    Ok(conflicted.map_err(unread)?.is_empty().then_some(batch))
}

fn is_completed(run: &Value) -> bool {
    let children = run["childJobs"].as_array();
    run["status"] == "completed"
        && children.is_some_and(|all| all.iter().all(|child| child["status"] == "completed"))
}

/// The batch that the same confirmation has started before.
async fn started(
    db: &mut Session,
    confirmed: &Confirmed,
    caller: &Caller,
) -> Result<Option<Value>, Stop> {
    let fingerprint = confirmed.fingerprint.as_str();
    match &confirmed.previewed_at {
        Some(at) => importing_again(db, (fingerprint, at), caller).await,
        None => batch_under_way(db, fingerprint, caller).await,
    }
}

/// Stores the batch, with its limit of paid requests, while nobody else can take what is left of them,
/// unless another one still imports a set of it from a paid provider.
async fn reserve(
    asking: &Asking,
    caller: &Caller,
    trace: Option<&Trace>,
    confirmed: &Confirmed,
    current: &Resolved,
    preview: &Value,
) -> Result<Answer, Stop> {
    // Dropped before its end, a transaction leaves nothing behind.
    let mut db = asking.catalog.session().await?;
    db.begin().await?;
    let is_again = confirmed.previewed_at.is_some();
    if is_again {
        lock_importing_again(&mut db, &confirmed.fingerprint, caller).await?;
    } else {
        lock_ledger(&mut db, &asking.environment).await?;
    }
    if let Some(batch) = started(&mut db, confirmed, caller).await? {
        db.commit().await?;
        return Ok(stored(batch));
    }
    if is_again {
        lock_ledger(&mut db, &asking.environment).await?;
    }
    let held = Connection(Mutex::new(db));
    let asked = current.asked();
    let may = may_reserve(&held, &asking.environment, &asked, &current.profiles).await;
    let may = may.map_err(unread)?;
    let mut db = held.0.into_inner();
    if !may {
        db.rollback().await?;
        let [code, message] = HELD;
        return Ok(Answer::error(StatusCode::CONFLICT, code, message));
    }
    let plans: Vec<&Value> = current.plans.iter().map(|plan| &plan.0).collect();
    let batch = add_batch(&mut db, caller, trace, preview, &plans).await?;
    let id = batch["batchId"].as_str().unwrap_or_default();
    if let Some(refused) = batch_overlap(&mut db, id, None).await? {
        db.rollback().await?;
        return Ok(refused);
    }
    db.commit().await?;
    Ok(stored(batch))
}

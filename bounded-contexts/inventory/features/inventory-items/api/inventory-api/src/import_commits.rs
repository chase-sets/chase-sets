//! A file whose accepted rows a seller asks to have put into stock: `enqueueCommitBatchJob` of
//! `import-batches/api/runtime.ts`. Its rows are kept as they are now, and an import job puts each of
//! them into stock from there.

use crate::{
    Row,
    attempts::fingerprint,
    import_stock::{read, refuse_unclear},
    imports,
    jobs::{self, Job, snapshot},
    mutations::{self, Attempt, Making, Step, Stop, Work, text as bind},
    refused, text,
};
use chase_sets_api_mounts::{Answer, Call, Caller, Commits, Failed, rows};
use chase_sets_event_store::{Context, Pool, Session, Trace, Type, create_id};
use chase_sets_inventory_import_batch_jobs_runner::commit::EVIDENCE;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const NO_NAME: &str = "A caller-created Inventory mutation attempt is required.";
pub const EXPIRED: &str = "Import batch expired; create a new import from the source.";
pub const UNCHECKED: &str = "Import validation must finish before committing rows.";
pub const RUNNING: &str = "Import commit is already running.";
pub const NOTHING: &str = "Import batch has no accepted rows waiting to commit.";
pub const QUEUED: &str = "Commit queued.";
pub const KIND: &str = "commit";
pub const UNIT: &str = "commit-row-v1";

pub const KEEP: &str = "INSERT INTO inventory_import_commit_inputs \
    (input_id, tenant_id, actor_user_id, account_id, batch_id, snapshot_version, snapshot_hash, row_count, accepted_rows, created_at) \
    VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8::jsonb, now())";

/// `commitInputRow`
pub const KEPT: [&str; 29] = [
    "row_id",
    "batch_id",
    "row_number",
    "status",
    "raw_row",
    "external_reference",
    "row_fingerprint",
    "quantity_mode",
    "quantity_delta",
    "set_quantity",
    "source_price_amount",
    "resolution_status",
    "catalog_item_id",
    "product_id",
    "selected_options",
    "storage_location_id",
    "total_quantity",
    "acquisition_occurred_at",
    "acquisition_cost_amount",
    "acquisition_cost_currency_code",
    "seller_sku",
    "listing_price_amount",
    "listing_price_currency_code",
    "listing_quantity_cap",
    "row_note",
    "validation_errors",
    "committed_inventory_item_id",
    "committed_listing_id",
    "committed_at",
];

/// `POST /import-batches/{id}/commit`
pub async fn commit(dbs: [&Pool; 2], call: Call, batch: &str) -> Result<Answer, Failed> {
    let caller = call.signed_in()?.clone();
    let Some(attempt) = mutations::attempt(call.header(mutations::NAMED)) else {
        return Ok(refused(NO_NAME));
    };
    match made(dbs, &caller, call.trace, &call.commits, &attempt, batch).await {
        Ok(job) => Ok(Answer::new(StatusCode::ACCEPTED, snapshot(&job))),
        Err(stop) => stop.answer(),
    }
}

/// Leaves a file to the import jobs under the name of the change, and answers all that is kept of the job.
pub async fn made(
    dbs: [&Pool; 2],
    caller: &Caller,
    trace: Option<Trace>,
    commits: &Commits,
    attempt: &Attempt,
    batch: &str,
) -> Result<Value, Stop> {
    let step = Step {
        path: "",
        family: "import-commit",
        target: batch,
        intent: json!({
            "accountId": js::trim(&caller.account_id),
            "batchId": js::trim(batch),
        }),
    };
    let mut making = Making::new(dbs, caller, trace, Some(attempt), commits, 0);
    loop {
        let mut work = making.begin().await?;
        let done = make(&mut work, &step).await;
        if let Some(job) = making.finish(work, done).await? {
            return Ok(job);
        }
    }
}

async fn make(work: &mut Work<'_>, step: &Step<'_>) -> Result<Value, Stop> {
    if let Some(job) = work.accept(step).await? {
        return Ok(job);
    }
    let context = work.context().clone();
    let job = ask(work.session(), &context, step.target).await?;
    work.complete(step, &job).await?;
    Ok(job)
}

async fn head(session: &mut Session, [account, batch]: [&str; 2]) -> Result<Option<Row>, Stop> {
    let binds = [bind(&batch), bind(&account)];
    Ok(read(session, &imports::HEAD, &binds).await?.pop())
}

/// Leaves the rows to the workers, as they are now.
async fn ask(session: &mut Session, context: &Context, batch: &str) -> Result<Value, Stop> {
    let account = context.for_account_id.as_str();
    let found = head(session, [account, batch]).await?;
    let found = found.ok_or_else(|| Stop::refused(imports::NOT_FOUND))?;
    if !found["connector_shadow"].is_null() {
        return Err(Stop::refused(EVIDENCE));
    }
    if let Some(why) = closed(text(&found, "status")?) {
        return Err(Stop::refused(why));
    }
    let (mut waiting, can_commit) = imports::ready(&found)?;
    if !can_commit {
        return Err(Stop::refused(NOTHING));
    }
    // The check of the file refuses these already. Stock can change after it.
    if let Some(why) = refuse_unclear(session, [account, batch]).await? {
        let left = head(session, [account, batch]).await?;
        let left = left.map(|left| imports::ready(&left)).transpose()?;
        let left = left.filter(|(_, can_commit)| *can_commit);
        (waiting, _) = left.ok_or(Stop::Refused(why.into()))?;
    }
    let all = [
        bind(&batch),
        (&i64::MAX as _, Type::INT8),
        (&0_i64, Type::INT8),
    ];
    let rows = read(session, imports::BATCH_ROWS, &all).await?.into_iter();
    let rows = rows.filter(|row| row["status"] == "accepted" || row["status"] == "committed");
    let rows = rows.map(|row| input(imports::normal(row)));
    let rows = rows.collect::<Result<Vec<_>, _>>()?;
    let units = units(&rows);
    let count = rows.len();
    let input = keep(session, context, batch, rows).await?;
    let progress = json!({
        "phase": "queued",
        "completed": 0,
        "total": waiting,
        "currentRowId": null,
        "message": QUEUED,
    });
    let payload = json!({ "batchId": batch, "accountId": account, "commit": input });
    let id = create_id("job");
    let job = Job {
        id: &id,
        kind: KIND,
        payload: &payload,
        progress: &progress,
    };
    let job = jobs::add(session, context, job).await?;
    if count > 0 {
        jobs::share(session, &id, &units).await?;
    }
    Ok(job)
}

/// Why nothing of a file in this state can be put into stock now.
fn closed(status: &str) -> Option<&'static str> {
    match status {
        "expired" => Some(EXPIRED),
        "validating" | "failed-safe" | "ambiguous" => Some(UNCHECKED),
        "committing" => Some(RUNNING),
        _ => None,
    }
}

/// What the import job reads of a row.
fn input(mut row: Row) -> Result<Value, Failed> {
    let kept = KEPT.map(|name| Some((name.to_owned(), row.remove(name)?)));
    let kept: Option<Map<String, Value>> = kept.into_iter().collect();
    kept.map(Value::Object).ok_or_else(rows::unread)
}

/// Each row is a piece of work.
fn units(rows: &[Value]) -> Value {
    let units = rows.iter().map(|row| {
        json!({
            "unit_id": row["row_id"],
            "unit_kind": UNIT,
            "payload": { "rowNumber": row["row_number"] },
        })
    });
    units.collect()
}

/// `persistCommitInput`: keeps the rows with a hash of them, and answers what names them.
async fn keep(
    session: &mut Session,
    context: &Context,
    batch: &str,
    rows: Vec<Value>,
) -> Result<Value, Stop> {
    let count = i32::try_from(rows.len()).map_err(|_| rows::unread())?;
    let account = &context.for_account_id;
    let all = json!({ "version": 1, "accountId": account, "batchId": batch, "rows": rows });
    let (hash, rows) = (fingerprint(&all), js::stringify(&all["rows"]));
    let id = create_id("commit_input");
    let binds = [
        bind(&id),
        bind(&context.tenant_id),
        bind(&context.performed_by_user_id),
        bind(account),
        bind(&batch),
        bind(&hash),
        (&count as _, Type::INT4),
        bind(&rows),
    ];
    session.execute(KEEP, &binds).await?;
    Ok(json!({
        "inputId": id,
        "snapshotVersion": 1,
        "snapshotHash": hash,
        "rowCount": count,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_is_committed_only_while_it_is_open() {
        for (status, why) in [
            ("expired", Some(EXPIRED)),
            ("validating", Some(UNCHECKED)),
            ("failed-safe", Some(UNCHECKED)),
            ("ambiguous", Some(UNCHECKED)),
            ("committing", Some(RUNNING)),
            // Whether anything is left of these is counted.
            ("committed", None),
            ("partial", None),
            ("ready-to-commit", None),
            ("uploaded", None),
        ] {
            assert_eq!(closed(status), why, "{status}");
        }
    }

    #[test]
    fn a_row_is_kept_without_what_only_its_seller_is_shown() {
        let row = KEPT.map(|name| (name.to_owned(), json!(name)));
        let mut row: Row = row.into_iter().collect();
        row.insert("held_reason".into(), json!("x"));
        row.insert("updated_at".into(), json!("x"));
        let kept = input(row.clone()).unwrap();
        let names: Vec<_> = kept.as_object().unwrap().keys().collect();
        assert_eq!(names, KEPT);
        row.remove("row_note");
        assert_eq!(input(row), Err(rows::unread()));
    }

    #[test]
    fn each_row_is_a_piece_of_work() {
        let row =
            |n: i64| json!({ "row_id": format!("imr_{n}"), "row_number": n, "status": "accepted" });
        let unit = |n: i64| {
            json!({
                "unit_id": format!("imr_{n}"),
                "unit_kind": "commit-row-v1",
                "payload": { "rowNumber": n },
            })
        };
        assert_eq!(units(&[row(1), row(3)]), json!([unit(1), unit(3)]));
    }
}

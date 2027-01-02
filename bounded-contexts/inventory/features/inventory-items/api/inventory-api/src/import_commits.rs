//! A file whose accepted rows a seller asks to have put into stock: `enqueueCommitBatchJob` of
//! `import-batches/api/runtime.ts`. Its rows are kept as they are now, and an import job puts each of
//! them into stock from there.
//!
//! The database copies the rows itself, and their hash is taken a page at a time, so a file of any size is
//! never held here.

use crate::{
    Row,
    attempts::INTENT,
    import_stock::{read, refuse_unclear},
    imports,
    jobs::{self, Job, snapshot},
    mutations::{self, Attempt, Making, Step, Stop, Work, text as bind},
    refused, text,
};
use chase_sets_api_mounts::{Answer, Call, Caller, Commits, Failed, rows};
use chase_sets_event_store::{Context, DbError, Pool, Session, Trace, Type, column, create_id};
use chase_sets_inventory_import_batch_jobs_runner::commit::EVIDENCE;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

pub const NO_NAME: &str = "A caller-created Inventory mutation attempt is required.";
pub const EXPIRED: &str = "Import batch expired; create a new import from the source.";
pub const UNCHECKED: &str = "Import validation must finish before committing rows.";
pub const RUNNING: &str = "Import commit is already running.";
pub const NOTHING: &str = "Import batch has no accepted rows waiting to commit.";
pub const QUEUED: &str = "Commit queued.";
pub const KIND: &str = "commit";
pub const UNIT: &str = "commit-row-v1";

/// Keeps the accepted rows as the TypeScript reads and stores them. Their hash follows, once it was taken of them.
pub static KEEP: LazyLock<String> = LazyLock::new(|| {
    let kept = KEPT
        .map(|name| format!("'{name}', {}", said(name)))
        .join(", ");
    format!(
        "INSERT INTO inventory_import_commit_inputs \
            (input_id, tenant_id, actor_user_id, account_id, batch_id, snapshot_version, snapshot_hash, row_count, accepted_rows, created_at) \
        SELECT $4, $5, $6, $7, $1, 1, repeat('0', 64), count(*)::integer, \
            COALESCE(jsonb_agg(jsonb_build_object({kept}) ORDER BY kept.row_number), '[]'::jsonb), now() \
        FROM ({}) AS kept WHERE kept.status IN ('accepted', 'committed') \
        RETURNING row_count",
        imports::BATCH_ROWS
    )
});

/// A file is copied in one statement. That took 1 to 4 seconds for 50,000 and 100,000 rows on a database in
/// memory, and a statement of a change has 5. So these have more, and what follows has those 5 again.
const LONGER: &str = "SET LOCAL statement_timeout = '20s'";
const AS_BEFORE: &str = "SET LOCAL statement_timeout = '5s'";

/// The rows that were kept, in their order.
const ROWS: &str = "DECLARE import_commit_rows NO SCROLL CURSOR FOR \
    SELECT entry.value FROM inventory_import_commit_inputs AS input \
    CROSS JOIN LATERAL jsonb_array_elements(input.accepted_rows) WITH ORDINALITY AS entry(value, position) \
    WHERE input.input_id = $1 ORDER BY entry.position";
const PAGE: &str = "FETCH FORWARD 250 FROM import_commit_rows";
const NO_MORE: &str = "CLOSE import_commit_rows";
const PROVE: &str =
    "UPDATE inventory_import_commit_inputs SET snapshot_hash = $2 WHERE input_id = $1";

/// Each row is a piece of work.
const SHARE: &str = "INSERT INTO inventory_import_batch_work_units \
        (job_id, unit_id, unit_kind, state, payload, created_at, updated_at) \
    SELECT $1, entry.value->>'row_id', $3, 'queued', \
        jsonb_build_object('rowNumber', entry.value->'row_number'), now(), now() \
    FROM inventory_import_commit_inputs AS input \
    CROSS JOIN LATERAL jsonb_array_elements(input.accepted_rows) AS entry(value) \
    WHERE input.input_id = $2 \
    ON CONFLICT (job_id, unit_id) DO NOTHING";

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
    session.batch(LONGER).await?;
    let (input, kept) = keep(session, context, batch).await?;
    let progress = json!({
        "phase": "queued",
        "completed": 0,
        "total": waiting,
        "currentRowId": null,
        "message": QUEUED,
    });
    let payload = json!({ "batchId": batch, "accountId": account, "commit": kept });
    let id = create_id("job");
    let job = Job {
        id: &id,
        kind: KIND,
        payload: &payload,
        progress: &progress,
    };
    let job = jobs::add(session, context, job).await?;
    let units = [bind(&id), bind(&input), bind(&UNIT)];
    session.execute(SHARE, &units).await?;
    session.batch(AS_BEFORE).await?;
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

/// A column of a row as `normalizeRow` tells it and JSON writes it. One that is not of its kind is told as none.
fn said(column: &str) -> String {
    let of_kind = |kind: &str, otherwise: &str| {
        format!(
            "CASE WHEN jsonb_typeof(kept.{column}) = '{kind}' THEN kept.{column} ELSE {otherwise} END"
        )
    };
    match column {
        "raw_row" => of_kind("object", "'{}'::jsonb"),
        "external_reference" => of_kind("object", "NULL"),
        "selected_options" => of_kind("array", "'[]'::jsonb"),
        "validation_errors" => format!(
            "(SELECT COALESCE(jsonb_agg(error.value ORDER BY error.position), '[]'::jsonb) \
                FROM jsonb_array_elements({}) WITH ORDINALITY AS error(value, position) \
                WHERE jsonb_typeof(error.value) = 'string')",
            of_kind("array", "'[]'::jsonb")
        ),
        // A year of more than four digits is told with six and a sign.
        "acquisition_occurred_at" | "committed_at" => format!(
            "CASE WHEN kept.{column} >= '10000-01-01T00:00:00Z'::timestamptz THEN '+0' ELSE '' END \
                || to_char(date_trunc('milliseconds', kept.{column}) AT TIME ZONE 'UTC', \
                    'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        ),
        _ => format!("kept.{column}"),
    }
}

/// `persistCommitInput`: keeps the rows with a hash of them, and answers their name and what the job says of them.
async fn keep(
    session: &mut Session,
    context: &Context,
    batch: &str,
) -> Result<(String, Value), Stop> {
    let account = &context.for_account_id;
    let id = create_id("commit_input");
    let binds = [
        bind(&batch),
        (&i64::MAX as _, Type::INT8),
        (&0_i64, Type::INT8),
        bind(&id),
        bind(&context.tenant_id),
        bind(&context.performed_by_user_id),
        bind(account),
    ];
    let stored = session.query(&KEEP, &binds).await?;
    let count: i32 = column(stored.first().ok_or_else(rows::unread)?, 0)?;

    session.execute(ROWS, &[bind(&id)]).await?;
    let mut proof = Proof::new(account, batch);
    loop {
        let told = session.query_into(PAGE, &[], |page| {
            for row in &page {
                proof.takes(&column(row, 0)?);
            }
            Ok::<_, DbError>(page.len())
        });
        if told.await?? == 0 {
            break;
        }
    }
    session.execute(NO_MORE, &[]).await?;
    let hash = proof.ends();
    session.execute(PROVE, &[bind(&id), bind(&hash)]).await?;
    let kept = json!({
        "inputId": id,
        "snapshotVersion": 1,
        "snapshotHash": hash,
        "rowCount": count,
    });
    Ok((id, kept))
}

/// `commitInputHash`, taken of one row after the other.
struct Proof {
    digest: Sha256,
    is_begun: bool,
}

impl Proof {
    fn new(account: &str, batch: &str) -> Self {
        let [account, batch] = [account, batch].map(|name| js::identity(&json!(name)));
        let head = format!("{INTENT}{{\"accountId\":{account},\"batchId\":{batch},\"rows\":[");
        Self {
            digest: Sha256::new_with_prefix(head),
            is_begun: false,
        }
    }

    fn takes(&mut self, row: &Value) {
        if std::mem::replace(&mut self.is_begun, true) {
            self.digest.update(",");
        }
        self.digest.update(js::identity(row));
    }

    fn ends(mut self) -> String {
        self.digest.update("],\"version\":1}");
        let hash = self.digest.finalize();
        hash.iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attempts::fingerprint;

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
    fn rows_are_proven_one_after_the_other_as_all_at_once() {
        let row =
            |n: i64| json!({ "row_number": n, "b": [1.5, null], "a": { "z": "\"", "\u{e9}": n } });
        for rows in [vec![], vec![row(1)], vec![row(1), row(2), row(3)]] {
            let mut proof = Proof::new("acc_\"1", "imb_1");
            rows.iter().for_each(|row| proof.takes(row));
            let all =
                json!({ "version": 1, "accountId": "acc_\"1", "batchId": "imb_1", "rows": rows });
            assert_eq!(proof.ends(), fingerprint(&all), "{}", rows.len());
        }
    }

    #[test]
    fn a_row_is_kept_without_what_only_its_seller_is_shown() {
        for name in KEPT {
            assert!(KEEP.contains(&format!("'{name}', ")), "{name}");
        }
        assert!(!KEEP.contains("'held_reason', ") && !KEEP.contains("'updated_at', "));
    }
}

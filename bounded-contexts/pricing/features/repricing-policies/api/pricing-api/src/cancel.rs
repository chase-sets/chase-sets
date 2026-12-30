//! An upload of prices that its seller stops: `POST /account/bulk-reprice/jobs/{jobId}/cancel`, which is
//! `cancelJob` of `bulk-reprice-ingestion/api/runtime.ts`. Every row of the job gets its result with it.

use crate::{
    Row,
    bulk::{self, Counts, NOT_FOUND, OUTCOMES, QUEUE},
    counted,
    jobs::TOLD,
    text,
    upload::Line,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, money,
    rows::{self, Bind},
};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

pub const CANCELLED: &str = "Bulk reprice job was cancelled by the seller.";
pub const CANCELLED_PROGRESS: &str = "Cancelled by account.";
pub const CANCELLED_ROW: &str = "Row was not processed because the bulk reprice job was cancelled.";
pub const UNCONFIRMED_ROW: &str =
    "We couldn't confirm this price. Check the listing before you upload it again.";
pub const NOT_CANCELLED: &str = "Bulk reprice job could not be cancelled.";

/// How many rows one statement stores.
const PAGE: usize = 5_000;

const INPUT: &str = "SELECT rows FROM pricing_bulk_reprice_job_inputs WHERE input_id = $1";

/// A job that goes on, and whether no worker ever had it. It stays as it is until the transaction ends.
const ACTIVE: &str = "SELECT started_at IS NULL AND attempt_count = 0 FROM pricing_bulk_reprice_jobs \
    WHERE job_id = $1 AND status IN ('queued', 'running') \
    FOR UPDATE";

/// The same of a job that has ended.
const ENDED: &str = "SELECT started_at IS NULL AND attempt_count = 0 FROM pricing_bulk_reprice_jobs \
    WHERE job_id = $1";

const SETTLED: &str = "SELECT row_number FROM pricing_bulk_reprice_rows \
    WHERE job_id = $1 AND outcome <> 'unconfirmed'";

/// `upsertBulkRepriceRows`, with its rows in one parameter.
pub const STORE: &str = "INSERT INTO pricing_bulk_reprice_rows \
        (job_id, row_number, seller_sku, listing_id, requested_price_amount, resolved_listing_id, \
         previous_price_amount, outcome, error_message, updated_at) \
    SELECT $1, told.row_number, told.seller_sku, told.listing_id, told.requested, NULL, NULL, told.outcome, \
        told.message, now() \
    FROM jsonb_to_recordset($2::jsonb) AS told( \
        row_number integer, seller_sku text, listing_id text, requested numeric, outcome text, message text) \
    ORDER BY told.row_number \
    ON CONFLICT (job_id, row_number) DO UPDATE SET \
        seller_sku = EXCLUDED.seller_sku, \
        listing_id = EXCLUDED.listing_id, \
        requested_price_amount = EXCLUDED.requested_price_amount, \
        resolved_listing_id = COALESCE(EXCLUDED.resolved_listing_id, pricing_bulk_reprice_rows.resolved_listing_id), \
        previous_price_amount = COALESCE(EXCLUDED.previous_price_amount, pricing_bulk_reprice_rows.previous_price_amount), \
        outcome = EXCLUDED.outcome, \
        error_message = EXCLUDED.error_message, \
        updated_at = now() \
    WHERE pricing_bulk_reprice_rows.outcome = 'unconfirmed' \
        OR (pricing_bulk_reprice_rows.outcome = 'failed' AND EXCLUDED.outcome IN ('applied', 'unchanged'))";

const RESULT: &str = "UPDATE pricing_bulk_reprice_jobs SET result = $2::jsonb WHERE job_id = $1";

/// `writeEndedJob`
const REWRITE: &str = "UPDATE pricing_bulk_reprice_jobs \
    SET progress = $2::jsonb, result = $3::jsonb, error_message = $4, updated_at = now() \
    WHERE job_id = $1 AND status = 'failed'";

fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

/// What a row says that has no known result when its job ends.
#[derive(Debug, PartialEq, Serialize)]
pub struct Outcome<'a> {
    row_number: i32,
    pub seller_sku: Option<&'a str>,
    pub listing_id: Option<&'a str>,
    pub requested: Option<String>,
    pub outcome: &'static str,
    pub message: String,
}

impl<'a> Outcome<'a> {
    /// `unresolvedBulkRepriceRow`: failed where the row was not valid or its price was certainly never
    /// sent, and otherwise unconfirmed.
    pub fn of(line: &'a Line, is_unsent: bool) -> Self {
        let message = match line.validation_errors.as_slice() {
            [] => is_unsent.then(|| CANCELLED_ROW.to_owned()),
            errors => Some(errors.join(" ")),
        };
        let price = line.new_price_amount.as_deref();
        let price = price.filter(|price| !price.starts_with('-'));
        Self {
            row_number: line.row_number,
            seller_sku: line.seller_sku.as_deref(),
            listing_id: line.listing_id.as_deref(),
            requested: price.and_then(money::cents).map(money::amount),
            outcome: message.as_ref().map_or("unconfirmed", |_| "failed"),
            message: message.unwrap_or_else(|| UNCONFIRMED_ROW.to_owned()),
        }
    }
}

/// The rows of a request, as they are kept for the worker.
async fn lines(db: &Pool, input: &str) -> Result<Vec<Line>, Failed> {
    match rows::all(db, INPUT, &[Bind::Text(input)]).await?.pop() {
        Some(mut row) => rows::read(row["rows"].take()),
        None => Ok(Vec::new()),
    }
}

/// `settleCancelledRows`: gives each row a result that has none.
async fn settle(
    session: &mut Session,
    id: &str,
    lines: &[Line],
    is_unsent: bool,
) -> Result<Counts, Failed> {
    let of: [Param<'_>; 1] = [(&id, Type::TEXT)];
    let rows = session.query(SETTLED, &of).await?;
    let settled = rows.iter().map(|row| column(row, 0));
    let settled: HashSet<i32> = settled.collect::<Result<_, _>>()?;
    let open = lines
        .iter()
        .filter(|line| !settled.contains(&line.row_number));
    let open: Vec<_> = open.map(|line| Outcome::of(line, is_unsent)).collect();
    for page in open.chunks(PAGE) {
        let unwritten = |_| Failed("the results of an upload could not be written".into());
        let page = serde_json::to_string(page).map_err(unwritten)?;
        let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&page, Type::TEXT)];
        session.execute(STORE, &of).await?;
    }
    let rows = session.query(OUTCOMES, &of).await?;
    let rows = rows
        .iter()
        .map(|row| node_row(row).map_err(|_| rows::unread()));
    Counts::of(&rows.collect::<Result<Vec<_>, _>>()?)
}

fn progress(counts: Counts, total: i64) -> String {
    js::stringify(&json!({
        "phase": "failed",
        "completed": counts.settled(),
        "total": total,
        "message": CANCELLED_PROGRESS,
    }))
}

/// `cancelActiveJob`: ends a job that goes on, with its rows, and says whether there was one. The rows come
/// first, so whoever follows the job is told their counts with its end.
async fn end(db: &Pool, id: &str, job: &Row, lines: &[Line]) -> Result<bool, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    let of: [Param<'_>; 1] = [(&id, Type::TEXT)];
    let rows = session.query(ACTIVE, &of).await?;
    let Some(active) = rows.first() else {
        session.commit().await?;
        return Ok(false);
    };
    let counts = settle(&mut session, id, lines, column(active, 0)?).await?;
    let total = counted(job, "row_count")?;
    let result = js::stringify(&counts.result(total));
    let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&result, Type::TEXT)];
    session.execute(RESULT, &of).await?;
    let sql = format!(
        "UPDATE {} SET status = 'failed', progress = $2::jsonb, error_message = $3, claim_owner_id = NULL, \
             claimed_until = NULL, completed_at = now(), updated_at = now() \
         WHERE job_id = $1 AND status IN ('queued', 'running') \
         RETURNING {TOLD}",
        QUEUE.jobs
    );
    let progress = progress(counts, total);
    let of: [Param<'_>; 3] = [
        (&id, Type::TEXT),
        (&progress, Type::TEXT),
        (&CANCELLED, Type::TEXT),
    ];
    let rows = session.query(&sql, &of).await?;
    QUEUE
        .tell(&mut session, id, text(job, "job_kind")?, &rows)
        .await?;
    session.commit().await?;
    Ok(true)
}

/// `finalizeCancelledJob`: what was learned of its rows since a job was cancelled.
async fn finish(db: &Pool, id: &str, job: &Row, lines: &[Line]) -> Result<(), Failed> {
    let mut session = db.session().await?;
    let of: [Param<'_>; 1] = [(&id, Type::TEXT)];
    let rows = session.query(ENDED, &of).await?;
    let ended = rows.first().ok_or(DbError::Column)?;
    let counts = settle(&mut session, id, lines, column(ended, 0)?).await?;
    let total = counted(job, "row_count")?;
    let (progress, result) = (
        progress(counts, total),
        js::stringify(&counts.result(total)),
    );
    let of: [Param<'_>; 4] = [
        (&id, Type::TEXT),
        (&progress, Type::TEXT),
        (&result, Type::TEXT),
        (&CANCELLED, Type::TEXT),
    ];
    session.execute(REWRITE, &of).await?;
    Ok(())
}

/// `POST /account/bulk-reprice/jobs/{jobId}/cancel`
pub async fn cancel(db: &Pool, caller: Option<&Caller>, id: &str) -> Result<Answer, Failed> {
    if let Err(missing) = bulk::policy(db).await? {
        return Ok(missing);
    }
    let account = match bulk::seller(caller) {
        Ok(caller) => &caller.account_id,
        Err(refused) => return Ok(refused),
    };
    let Some(job) = bulk::find(db, account, id).await? else {
        return Ok(refused(NOT_FOUND));
    };
    let lines = match &job["input_id"] {
        Value::String(input) => lines(db, input).await?,
        _ => Vec::new(),
    };
    let told = async || {
        let job = bulk::find(db, account, id).await?;
        bulk::counts(db, job.ok_or_else(rows::unread)?).await
    };
    if end(db, id, &job, &lines).await? {
        return told().await.map(Answer::ok);
    }
    // A cancellation whose answer was lost is answered again.
    let job = bulk::find(db, account, id).await?;
    match job.filter(|job| job["status"] == "failed" && job["error_message"] == CANCELLED) {
        Some(job) => {
            finish(db, id, &job, &lines).await?;
            told().await.map(Answer::ok)
        }
        None => Ok(refused(NOT_CANCELLED)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_row_without_a_result_says_whether_its_price_was_sent() {
        let line = |price: Option<&str>, errors: &[&str]| Line {
            row_number: 3,
            seller_sku: Some("A".into()),
            new_price_amount: price.map(str::to_owned),
            validation_errors: errors.iter().map(|error| (*error).to_owned()).collect(),
            ..Line::default()
        };
        for (line, is_unsent, requested, outcome, message) in [
            (
                line(Some("05.5"), &[]),
                true,
                Some("5.50"),
                "failed",
                CANCELLED_ROW,
            ),
            (
                line(Some("5"), &[]),
                false,
                Some("5.00"),
                "unconfirmed",
                UNCONFIRMED_ROW,
            ),
            (
                line(Some("0"), &["one", "two"]),
                true,
                Some("0.00"),
                "failed",
                "one two",
            ),
            (line(Some("-0"), &["one"]), false, None, "failed", "one"),
            (
                line(Some("10000000000"), &["one"]),
                false,
                None,
                "failed",
                "one",
            ),
            (line(None, &["one"]), false, None, "failed", "one"),
        ] {
            let told = Outcome {
                row_number: 3,
                seller_sku: Some("A"),
                listing_id: None,
                requested: requested.map(str::to_owned),
                outcome,
                message: message.into(),
            };
            assert_eq!(Outcome::of(&line, is_unsent), told);
        }
    }
}

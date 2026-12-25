//! What the lanes read of the feed and write to it.
use crate::rows::{Record, Row};
use chase_sets_platform_runtime::DurableJobAcquirePolicy;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;
use std::time::{Duration, SystemTime};
use tokio_postgres::{
    Statement,
    types::{FromSql, ToSql},
};

/// `countGoogleShoppingFeedRows`.
pub(crate) const ALL: &str =
    "SELECT COUNT(*)::integer AS total FROM discovery_google_shopping_feed_rows";
/// `listGoogleShoppingFeedRowsAfter`, of what a sync goes by.
pub(crate) const AFTER: &str = "SELECT row_id,
            listing_id,
            merchant_offer_id,
            payload,
            payload_hash,
            eligibility_status,
            tombstone_status,
            last_submitted_payload_hash,
            delete_submitted_at IS NOT NULL
     FROM discovery_google_shopping_feed_rows
     WHERE ($1::text IS NULL OR row_id > $1)
     ORDER BY row_id ASC
     LIMIT $2";
/// `listGoogleShoppingFeedRowsByListingIds`, likewise.
pub(crate) const LISTED: &str = "SELECT row_id,
            listing_id,
            merchant_offer_id,
            payload,
            payload_hash,
            eligibility_status,
            tombstone_status,
            last_submitted_payload_hash,
            delete_submitted_at IS NOT NULL
     FROM discovery_google_shopping_feed_rows
     WHERE listing_id = ANY($1)
     ORDER BY array_position($1::text[], listing_id) ASC";
/// `listGoogleShoppingDiagnosticsRowsAfter`, of what a refresh goes by.
pub(crate) const SENT_AFTER: &str = "SELECT row_id,
            merchant_offer_id,
            diagnostic_issues
     FROM discovery_google_shopping_feed_rows
     WHERE ($1::text IS NULL OR row_id > $1)
       AND last_submitted_payload_hash IS NOT NULL
       AND delete_submitted_at IS NULL
     ORDER BY row_id ASC
     LIMIT $2";
/// Whether a job of this kind waits that the lane could take now: one it parked, or one
/// that is there for anyone with an attempt left. The lane's own statements take them on
/// these terms.
pub(crate) const WAITS: &str = "SELECT EXISTS (
       SELECT FROM discovery_google_shopping_sync_jobs
       WHERE job_kind = $1
         AND ((claim_owner_id IN ($2::text, $2::text || '~last') AND status = 'running')
           OR ((status = 'queued' OR (status = 'running' AND claimed_until <= now()))
             AND attempt_count < $3::integer
             AND next_eligible_at <= now())))";
/// `drainDueGoogleShoppingIncrementalSyncRequests`.
pub(crate) const DRAIN: &str = "WITH due AS (
       SELECT listing_id
       FROM discovery_google_shopping_incremental_sync_requests
       WHERE not_before <= COALESCE($2::timestamptz, now())
       ORDER BY requested_at ASC, listing_id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     DELETE FROM discovery_google_shopping_incremental_sync_requests AS request
     USING due
     WHERE request.listing_id = due.listing_id
     RETURNING request.listing_id, request.reasons";
/// `recordGoogleShoppingRowSubmitted`.
pub(crate) const SENT: &str = "UPDATE discovery_google_shopping_feed_rows
     SET sync_status = 'submitted',
         last_submitted_payload_hash = $2,
         last_submitted_at = $3::timestamptz,
         last_sync_attempted_at = $3::timestamptz,
         last_sync_error_code = NULL,
         last_sync_error_message = NULL,
         last_provider_request_id = NULL,
         last_provider_operation = $4,
         last_provider_response = $5::jsonb,
         delete_submitted_at = NULL,
         updated_at = now()
     WHERE row_id = $1";
/// `recordGoogleShoppingRowDeleted`.
pub(crate) const GONE: &str = "UPDATE discovery_google_shopping_feed_rows
     SET sync_status = 'deleted',
         delete_submitted_at = $2::timestamptz,
         last_sync_attempted_at = $2::timestamptz,
         last_sync_error_code = NULL,
         last_sync_error_message = NULL,
         last_provider_request_id = NULL,
         last_provider_operation = $3,
         last_provider_response = $4::jsonb,
         updated_at = now()
     WHERE row_id = $1";
/// `recordGoogleShoppingRowFailure`.
pub(crate) const FAILED: &str = "UPDATE discovery_google_shopping_feed_rows
     SET sync_status = 'failed',
         last_sync_attempted_at = $2::timestamptz,
         last_sync_error_code = $3,
         last_sync_error_message = $4,
         last_provider_request_id = $5,
         last_provider_operation = $6,
         last_provider_response = $7::jsonb,
         updated_at = now()
     WHERE row_id = $1";
/// `recordGoogleShoppingDiagnosticsResult`.
pub(crate) const CHECKED: &str = "UPDATE discovery_google_shopping_feed_rows
     SET diagnostic_status = $2,
         diagnostic_destination_statuses = $3::jsonb,
         diagnostic_issues = $4::jsonb,
         last_diagnostic_at = $5::timestamptz,
         last_sync_error_code = NULL,
         last_sync_error_message = NULL,
         last_provider_request_id = NULL,
         last_provider_operation = $6,
         last_provider_response = $7::jsonb,
         updated_at = now()
     WHERE row_id = $1";
/// `recordGoogleShoppingDiagnosticsFailure`.
pub(crate) const UNCHECKED: &str = "UPDATE discovery_google_shopping_feed_rows
     SET diagnostic_status = COALESCE(diagnostic_status, 'unknown'),
         last_diagnostic_at = $2::timestamptz,
         last_sync_error_code = $3,
         last_sync_error_message = $4,
         last_provider_request_id = $5,
         last_provider_operation = 'get-processed-product',
         last_provider_response = $6::jsonb,
         updated_at = now()
     WHERE row_id = $1";

/// `DEFAULT_INCREMENTAL_BATCH_SIZE`: the most requests one job is queued from.
pub(crate) const REQUESTS: i64 = 100;
/// How long a statement may take that reads the feed for a lane. A pass that begins with
/// one still has time to ask about what it found.
pub(crate) const READING: Duration = Duration::from_secs(4);

/// A column of what a statement returned. Nothing says one that cannot be read stays so, so
/// its job is tried again.
fn column<'a, T: FromSql<'a>>(row: &'a tokio_postgres::Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::Database)
}

/// Lets the rest of a lane's transaction take `READING` for each statement.
pub(crate) async fn patient(handler: &Handler<'_>) -> Result<(), Error> {
    let limit = handler
        .prepare("SELECT set_config('statement_timeout', $1, true)")
        .await?;
    let given = format!("{}s", READING.as_secs());
    handler.query(&limit, &[&given]).await.map(drop)
}

/// What a statement that counts rows counts.
pub(crate) async fn count(handler: &Handler<'_>, sql: &'static str) -> Result<u64, Error> {
    let count = handler.prepare(sql).await?;
    let rows = handler.query(&count, &[]).await?;
    let total: i32 = column(rows.first().ok_or(Error::Database)?, 0)?;
    u64::try_from(total).map_err(|_| Error::Database)
}

/// The next rows after this one, or the first.
pub(crate) async fn after(
    handler: &Handler<'_>,
    row: Option<&str>,
    page: i64,
) -> Result<Vec<Row>, Error> {
    rows(handler, AFTER, &[&row, &page]).await
}

/// The rows these listings have.
pub(crate) async fn listed(handler: &Handler<'_>, listings: &[&str]) -> Result<Vec<Row>, Error> {
    rows(handler, LISTED, &[&listings]).await
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    which: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let read = handler.prepare(sql).await?;
    let rows = handler.query(&read, which).await?;
    rows.iter()
        .map(|row| {
            Ok(Row {
                id: column(row, 0)?,
                listing: column(row, 1)?,
                offer: column(row, 2)?,
                payload: json(column(row, 3)?).ok_or(Error::State)?,
                hash: column(row, 4)?,
                eligibility: column(row, 5)?,
                tombstone: column(row, 6)?,
                sent: column(row, 7)?,
                deleted: column(row, 8)?,
            })
        })
        .collect()
}

/// The next rows Google was sent and still has, each with the issues it holds.
pub(crate) async fn sent_after(
    handler: &Handler<'_>,
    row: Option<&str>,
    page: i64,
) -> Result<Vec<(Row, Value)>, Error> {
    let read = handler.prepare(SENT_AFTER).await?;
    let rows = handler.query(&read, &[&row, &page]).await?;
    rows.iter()
        .map(|row| {
            let known = Row {
                id: column(row, 0)?,
                offer: column(row, 1)?,
                ..Row::default()
            };
            Ok((known, json(column(row, 2)?).unwrap_or_default()))
        })
        .collect()
}

/// Whether this lane could take a job of this kind now (`WAITS`).
pub(crate) async fn waits(handler: &Handler<'_>, kind: &str, lane: &str) -> Result<bool, Error> {
    let parked = format!("parked:{lane}");
    let attempts = DurableJobAcquirePolicy::default().max_attempts();
    let waits = handler.prepare(WAITS).await?;
    let rows = handler.query(&waits, &[&kind, &parked, &attempts]).await?;
    column(rows.first().ok_or(Error::Database)?, 0)
}

/// Takes the listings whose changes are due, each with why it was asked for.
pub(crate) async fn drain(handler: &Handler<'_>) -> Result<Vec<(String, Value)>, Error> {
    let drain = handler.prepare(DRAIN).await?;
    let now = None::<SystemTime>;
    let requests = handler.query(&drain, &[&REQUESTS, &now]).await?;
    requests
        .iter()
        .map(|request| {
            let reasons = json(column(request, 1)?).unwrap_or_default();
            Ok((column(request, 0)?, reasons))
        })
        .collect()
}

/// `readJsonValue`: a text is JSON again.
fn json(stored: Value) -> Option<Value> {
    match stored {
        Value::String(text) => serde_json::from_str(&text).ok(),
        stored => Some(stored),
    }
}

/// The writes to a row, prepared before Google is asked so that each is one statement after.
pub(crate) struct Writes {
    sent: Statement,
    gone: Statement,
    failed: Statement,
    checked: Statement,
    unchecked: Statement,
}

impl Writes {
    pub(crate) async fn prepare(handler: &Handler<'_>) -> Result<Self, Error> {
        Ok(Self {
            sent: handler.prepare(SENT).await?,
            gone: handler.prepare(GONE).await?,
            failed: handler.prepare(FAILED).await?,
            checked: handler.prepare(CHECKED).await?,
            unchecked: handler.prepare(UNCHECKED).await?,
        })
    }

    /// Writes what became of a row that was taken up at this time. `Error::State` is a row
    /// PostgreSQL will never take so, which nothing else in that transaction says.
    pub(crate) async fn record(
        &self,
        handler: &Handler<'_>,
        row: &Row,
        at: SystemTime,
        record: &Record,
    ) -> Result<(), Error> {
        let id = &row.id;
        let status;
        let (write, values): (_, Vec<&(dyn ToSql + Sync)>) = match record {
            Record::Sent(said) => (
                &self.sent,
                vec![id, &row.hash, &at, &said.operation, &said.response],
            ),
            Record::Gone(said) => (&self.gone, vec![id, &at, &said.operation, &said.response]),
            Record::Failed(said, why) => (
                &self.failed,
                vec![
                    id,
                    &at,
                    &why.code,
                    &why.message,
                    &why.request_id,
                    &said.operation,
                    &said.response,
                ],
            ),
            Record::Checked(said, found) => {
                status = found.status.name();
                let values: Vec<&(dyn ToSql + Sync)> = vec![
                    id,
                    &status,
                    &found.destinations,
                    &found.issues,
                    &at,
                    &said.operation,
                    &said.response,
                ];
                (&self.checked, values)
            }
            Record::Unchecked(said, why) => (
                &self.unchecked,
                vec![
                    id,
                    &at,
                    &why.code,
                    &why.message,
                    &why.request_id,
                    &said.response,
                ],
            ),
        };
        match handler.execute(write, &values).await {
            Err(Error::Handler) => Err(Error::State),
            written => written.map(drop),
        }
    }
}

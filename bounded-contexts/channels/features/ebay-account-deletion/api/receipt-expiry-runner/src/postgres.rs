use chase_sets_projection_runner::postgres::{
    Handler,
    drain::{Batch, Drain, run_drain_fenced},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use std::num::NonZeroU32;
use std::time::{Duration, SystemTime};

/// The most receipts one statement deletes (`ebayReceiptRetention.batchSize`).
pub(crate) const BATCH: i64 = 500;

pub(crate) const CUTOFF: &str = "SELECT statement_timestamp() AS at";
/// A receipt another session holds is left to a later batch, and one recorded
/// again since the cutoff is not past its time.
pub(crate) const DELETE: &str = "WITH candidates AS (
          SELECT notification_id, expires_at FROM channels_ebay_account_deletion_receipts
          WHERE expires_at <= $1::timestamptz ORDER BY expires_at, notification_id
          LIMIT $2 FOR UPDATE SKIP LOCKED
        ) DELETE FROM channels_ebay_account_deletion_receipts receipt USING candidates
          WHERE receipt.notification_id = candidates.notification_id AND receipt.expires_at = candidates.expires_at
            AND receipt.expires_at <= $1::timestamptz RETURNING receipt.notification_id";
pub(crate) const REMAINING: &str = "SELECT EXISTS (
          SELECT 1 FROM channels_ebay_account_deletion_receipts WHERE expires_at <= $1::timestamptz
          ORDER BY expires_at, notification_id LIMIT 1) AS remaining";

/// One leased pass of `channels.ebay-account-deletion-receipt-expiry`.
pub async fn run_receipt_expiry(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_drain_fenced(&ReceiptExpiry, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct ReceiptExpiry;

impl ReceiptExpiry {
    pub const SCHEDULE: Schedule = <Self as Drain>::SCHEDULE;
}

impl Drain for ReceiptExpiry {
    const SCHEDULE: Schedule = Schedule {
        name: "channels.ebay-account-deletion-receipt-expiry",
        target: "channels",
        statement_seconds: NonZeroU32::new(1).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // It starts no batch in the second half.
        pass_timeout: Duration::from_secs(20),
    };
    /// Every batch deletes what had expired when the pass began.
    type Start = SystemTime;

    async fn start(&self, handler: &mut Handler<'_>) -> Result<SystemTime, Error> {
        let statement = handler.prepare(CUTOFF).await?;
        let rows = handler.query(&statement, &[]).await?;
        let [row] = rows.as_slice() else {
            return Err(Error::State);
        };
        row.try_get(0).map_err(|_| Error::State)
    }

    async fn batch(
        &self,
        handler: &mut Handler<'_>,
        cutoff: &SystemTime,
    ) -> Result<Batch, Error> {
        let delete = handler.prepare(DELETE).await?;
        let changed = handler.execute(&delete, &[cutoff, &BATCH]).await?;
        let remaining = handler.prepare(REMAINING).await?;
        let rows = handler.query(&remaining, &[cutoff]).await?;
        let [row] = rows.as_slice() else {
            return Err(Error::State);
        };
        Ok(Batch {
            changed,
            remaining: row.try_get(0).map_err(|_| Error::State)?,
        })
    }
}

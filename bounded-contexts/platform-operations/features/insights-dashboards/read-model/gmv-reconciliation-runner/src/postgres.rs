use crate::compare;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Job, run_job_fenced},
};
use std::{num::NonZeroU32, time::Duration};
use tokio_postgres::Row;

/// The contexts it reads beyond its target and the control plane.
pub const FURTHER: &[&str] = &["pricing", "settlement"];

/// The last month that has ended in UTC.
pub(crate) const MONTH: &str = "SELECT to_char(date_trunc('month', $1::text::timestamptz AT TIME ZONE 'UTC') - interval '1 day', 'YYYY-MM')";
/// Pricing's `getPlatformGmvForMonth`.
pub(crate) const TRADES: &str =
    "SELECT COALESCE(SUM(gmv_amount), 0)::numeric(14, 2)::text AS gmv_amount
     FROM pricing_platform_daily_rollups
     WHERE date_trunc('month', day) = to_date($1, 'YYYY-MM')";
/// Settlement's `getLedgerSaleCreditTotalForMonth`.
pub(crate) const LEDGER: &str = "SELECT COALESCE(SUM(amount), 0)::numeric(14, 2)::text AS amount
     FROM settlement_ledger_entry_pages
     WHERE direction = 'credit'
       AND kind = 'sale'
       AND date_trunc('month', posted_at) = to_date($1, 'YYYY-MM')";
pub(crate) const RECORD: &str = "INSERT INTO platform_operations_gmv_reconciliation_runs (
       reconciliation_run_id, year_month, tape_gmv_amount, ledger_sale_amount,
       delta_amount, delta_ratio, status, started_at, completed_at
     ) VALUES ($1, $2, $3::text::numeric, $4::text::numeric, $5::text::numeric, $6::text::numeric, $7, $8::text::timestamptz, $9::text::timestamptz)";

/// One leased pass of `platform-operations.gmv-reconciliation`.
pub async fn run_gmv_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&GmvReconciliation, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct GmvReconciliation;

/// A month's two totals, as their contexts state them.
pub struct Totals {
    month: String,
    trades: String,
    ledger: String,
}

impl Job for GmvReconciliation {
    const SCHEDULE: Schedule = Schedule {
        name: "platform-operations.gmv-reconciliation",
        target: "platform-operations",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
    type Item = Totals;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Totals>, Error> {
        let statement = handler.prepare(MONTH).await?;
        let month = only(&handler.query(&statement, &[&now()?]).await?)?;
        let total = async |context, sql| {
            handler
                .read_context(context, async |reader| {
                    only(&reader.rows(sql, &[&month]).await?)
                })
                .await
        };
        let trades = total("pricing", TRADES).await?;
        let ledger = total("settlement", LEDGER).await?;
        Ok(vec![Totals {
            month,
            trades,
            ledger,
        }])
    }

    async fn run(&self, handler: &mut Handler<'_>, totals: &Totals) -> Result<bool, Error> {
        let Totals {
            month,
            trades,
            ledger,
        } = totals;
        let started = now()?;
        let found = compare(trades, ledger).ok_or(Error::Handler)?;
        let completed = now()?;
        let id = handler.mint("gmvrec").await?;
        let record = handler.prepare(RECORD).await?;
        let recorded = handler
            .execute(
                &record,
                &[
                    &id,
                    month,
                    trades,
                    ledger,
                    &found.delta,
                    &found.ratio,
                    &found.status,
                    &started,
                    &completed,
                ],
            )
            .await?;
        Ok(recorded == 1)
    }
}

/// The one text a statement returns.
fn only(rows: &[Row]) -> Result<String, Error> {
    let [row] = rows else {
        return Err(Error::State);
    };
    row.try_get(0).map_err(|_| Error::State)
}

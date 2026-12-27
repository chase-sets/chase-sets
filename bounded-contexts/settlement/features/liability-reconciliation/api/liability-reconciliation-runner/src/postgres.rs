use crate::reconcile;
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::{Job, run_job_fenced},
};
use std::{cell::OnceCell, num::NonZeroU32, time::Duration};

const CURRENCY: &str = "usd";

/// The incumbent's `queryLiabilitySnapshot`.
pub(crate) const SNAPSHOT: &str = "SELECT
       COALESCE((
         SELECT SUM(available_balance_amount + pending_balance_amount + prepaid_balance_amount)
         FROM settlement_wallet_pages
         WHERE currency_code = $1
       ), 0)::numeric(18, 2)::text AS wallet_liability_amount,
       COALESCE((
         SELECT SUM(net_amount)
         FROM settlement_payout_pages
         WHERE currency_code = $1
           AND status IN ('requested', 'in-transit')
       ), 0)::numeric(18, 2)::text AS in_flight_payout_demand_amount";
pub(crate) const RECORD: &str = "INSERT INTO settlement_liability_reconciliation_runs (
       reconciliation_run_id,
       currency_code,
       wallet_liability_amount,
       in_flight_payout_demand_amount,
       provider_available_amount,
       expected_obligation_amount,
       drift_amount,
       tolerance_amount,
       status,
       started_at,
       completed_at
     ) VALUES ($1, $2, $3::text::numeric, $4::text::numeric, $5::text::numeric, $6::text::numeric, $7::text::numeric, $8::text::numeric, $9, $10::text::timestamptz, $11::text::timestamptz)
     ON CONFLICT (reconciliation_run_id) DO NOTHING";

/// One leased pass of `settlement.liability-reconciliation`. The host names the
/// Stripe account (`chase_sets_stripe::keep`) before the first. A run that
/// changed something recorded a shortfall; either way the amounts it compared come
/// with it.
pub async fn run_liability_reconciliation(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let job = LiabilityReconciliation::default();
    let pass = run_job_fenced(&job, interval_ms, target, control, owner).await?;
    Ok(Done {
        amounts: job.amounts.into_inner().unwrap_or_default(),
        ..pass.into()
    })
}

/// Public so the host's registry reads its schedule.
#[derive(Default)]
pub struct LiabilityReconciliation {
    amounts: OnceCell<Vec<(&'static str, String)>>,
}

/// What Stripe holds available, in cents, and when the comparison began.
pub struct Balance {
    started: String,
    available: i64,
}

impl Job for LiabilityReconciliation {
    const SCHEDULE: Schedule = Schedule {
        name: "settlement.liability-reconciliation",
        target: "settlement",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        // The transaction waits for Stripe.
        idle_transaction_seconds: NonZeroU32::new(15).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
    type Item = Balance;

    async fn due(&self, _: &mut Handler<'_>) -> Result<Vec<Balance>, Error> {
        let started = now()?;
        let stripe = chase_sets_stripe::kept().ok_or(Error::Session)?;
        let available = stripe
            .available_balance(CURRENCY)
            .await
            .map_err(|_| Error::Source)?;
        Ok(vec![Balance { started, available }])
    }

    async fn run(&self, handler: &mut Handler<'_>, balance: &Balance) -> Result<bool, Error> {
        let snapshot = handler.prepare(SNAPSHOT).await?;
        let rows = handler.query(&snapshot, &[&CURRENCY]).await?;
        let [row] = rows.as_slice() else {
            return Err(Error::State);
        };
        let wallets: String = row.try_get(0).map_err(|_| Error::State)?;
        let payouts: String = row.try_get(1).map_err(|_| Error::State)?;
        let found = reconcile(&wallets, &payouts, balance.available).ok_or(Error::Handler)?;
        let completed = now()?;
        let id = handler.mint("rec").await?;
        let record = handler.prepare(RECORD).await?;
        handler
            .execute(
                &record,
                &[
                    &id,
                    &CURRENCY,
                    &wallets,
                    &payouts,
                    &found.available,
                    &found.obligation,
                    &found.drift,
                    &found.tolerance,
                    &found.status(),
                    &balance.started,
                    &completed,
                ],
            )
            .await?;
        // One balance a pass, so this is set once.
        let _ = self.amounts.set(found.amounts());
        Ok(found.short)
    }
}

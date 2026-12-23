use crate::{AwayStart, Decided, LIMIT, Restore, Side, Stop, restore, start, stream};
use chase_sets_projection_runner::postgres::{
    Audit, Handler,
    append::{self, Context, now},
    job::{Job, run_job_fenced},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use std::num::NonZeroU32;
use std::time::Duration;

/// `listDueSellerAvailabilityRestores`.
pub(crate) const RESTORES: &str = "WITH candidates AS (
       (SELECT account_id, available_again_at AS resume_at
        FROM marketplace_seller_listing_availability_pages
        WHERE status = 'unavailable' AND available_again_at IS NOT NULL AND available_again_at <= $1::text::timestamptz
        ORDER BY available_again_at ASC, account_id ASC LIMIT $2)
       UNION ALL
       (SELECT account_id, offers_available_again_at AS resume_at
        FROM marketplace_seller_listing_availability_pages
        WHERE offers_status = 'unavailable' AND offers_available_again_at IS NOT NULL
          AND offers_available_again_at <= $1::text::timestamptz
        ORDER BY offers_available_again_at ASC, account_id ASC LIMIT $2)
     ), due AS (
       SELECT account_id, MIN(resume_at) AS resume_at
       FROM candidates GROUP BY account_id
       ORDER BY resume_at, account_id LIMIT $2
     )
     SELECT due.account_id,
       CASE WHEN page.status = 'unavailable' AND page.available_again_at <= $1::text::timestamptz
         THEN page.available_again_at::text END AS available_again_at,
       CASE WHEN page.offers_status = 'unavailable' AND page.offers_available_again_at <= $1::text::timestamptz
         THEN page.offers_available_again_at::text END AS offers_available_again_at
     FROM due JOIN marketplace_seller_listing_availability_pages AS page USING (account_id)
     ORDER BY due.resume_at, due.account_id";

/// `listDueSellerAwayWindowStarts`.
pub(crate) const STARTS: &str = "SELECT
       account_id,
       away_window_starts_at::text AS away_window_starts_at,
       away_window_ends_at::text AS away_window_ends_at,
       away_window_reason_category,
       away_window_scope
     FROM marketplace_seller_listing_availability_pages
     WHERE away_window_starts_at IS NOT NULL
       AND away_window_starts_at <= $1::text::timestamptz
     ORDER BY away_window_starts_at ASC, account_id ASC
     LIMIT $2";

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: "marketplace",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    }
}

/// One leased pass of `marketplace.seller-availability-restore-sweep`.
pub async fn run_restores(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&Restores, interval_ms, target, control, owner).await
}

/// One leased pass of `marketplace.seller-away-window-start-sweep`.
pub async fn run_away_starts(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&AwayStarts, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct Restores;
impl Job for Restores {
    const SCHEDULE: Schedule = schedule("marketplace.seller-availability-restore-sweep");
    /// A side of a seller, and the one time the sweep runs at.
    type Item = (Restore, String);

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Self::Item>, Error> {
        let now = now()?;
        let statement = handler.prepare(RESTORES).await?;
        let mut items = Vec::new();
        for row in handler.query(&statement, &[&now, &LIMIT]).await? {
            let account: String = row.try_get(0).map_err(|_| Error::State)?;
            for (column, side) in [(1, Side::Listings), (2, Side::Offers)] {
                let due: Option<String> = row.try_get(column).map_err(|_| Error::State)?;
                if let Some(due) = due {
                    let account = account.clone();
                    items.push((Restore { account, side, due }, now.clone()));
                }
            }
        }
        Ok(items)
    }

    async fn run(&self, handler: &mut Handler<'_>, item: &Self::Item) -> Result<bool, Error> {
        let (command, now) = item;
        let stream = stream(&command.account);
        let history = handler.target_stream(&stream).await?;
        let events = restore(&history, command, now).map_err(stopped)?;
        store(handler, &stream, history.len(), events).await
    }
}

/// Public so the host's registry reads its schedule.
pub struct AwayStarts;
impl Job for AwayStarts {
    const SCHEDULE: Schedule = schedule("marketplace.seller-away-window-start-sweep");
    type Item = AwayStart;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<AwayStart>, Error> {
        let statement = handler.prepare(STARTS).await?;
        let rows = handler.query(&statement, &[&now()?, &LIMIT]).await?;
        rows.iter()
            .map(|row| {
                Ok(AwayStart {
                    account: row.try_get(0).map_err(|_| Error::State)?,
                    starts: row.try_get(1).map_err(|_| Error::State)?,
                    ends: row.try_get(2).map_err(|_| Error::State)?,
                    reason: row.try_get(3).map_err(|_| Error::State)?,
                    scope: row.try_get(4).map_err(|_| Error::State)?,
                })
            })
            .collect()
    }

    async fn run(&self, handler: &mut Handler<'_>, command: &AwayStart) -> Result<bool, Error> {
        let stream = stream(&command.account);
        let history = handler.target_stream(&stream).await?;
        let events = start(&history, command).map_err(stopped)?;
        store(handler, &stream, history.len(), events).await
    }
}

/// Appends what a command decided from a stream of `length` events, as the
/// worker's system context. Whether it decided anything.
async fn store(
    handler: &mut Handler<'_>,
    stream: &str,
    length: usize,
    events: Decided,
) -> Result<bool, Error> {
    let events: Vec<_> = events
        .into_iter()
        .map(|(kind, payload)| append::Decided { kind, payload })
        .collect();
    let context = Context {
        audit: Audit {
            performed_by_user_id: "usr_identity_system".into(),
            for_account_id: "acc_identity_system".into(),
            tenant_id: "tnt_identity".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    };
    // `target_stream` has checked that the versions run from 1 without a gap.
    let loaded = i64::try_from(length).map_err(|_| Error::State)?;
    handler.append(&context, stream, loaded, &events).await?;
    Ok(!events.is_empty())
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Refused => Error::Handler,
        Stop::Time => Error::State,
    }
}

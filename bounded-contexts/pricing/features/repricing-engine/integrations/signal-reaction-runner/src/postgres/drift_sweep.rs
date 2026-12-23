//! `pricing.repricing-drift-sweep`: once a UTC day, one evaluation of every
//! product that has an assigned listing, so that a quiet listing's price is
//! still checked. The jobs are the ones the signals queue.
use super::{enqueue, get, now_ms, round};
use crate::{Product, Trigger, context};
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    job::{Job, JobPass, Schedule, run_job_fenced},
    row::iso_millis,
};
use chrono::DateTime;
use std::num::NonZeroU32;
use std::time::Duration;

/// `DAILY_SWEEP_NAME`.
pub(crate) const SWEEP: &str = "assigned-products";
/// More products than a pass can serve before its time ends it. The incumbent
/// reads them by the five hundred and serves them all.
const LIMIT: i64 = 5_000;

pub(crate) const CURSOR: &str =
    "SELECT sweep_day::text, after_catalog_item_id, after_product_id, completed
       FROM pricing_repricing_daily_sweep_cursor
       WHERE sweep_name = $1";
/// `listAssignedRepricingProducts`.
pub(crate) const PRODUCTS: &str = "SELECT DISTINCT listing.catalog_catalog_item_id, listing.product_id
     FROM pricing_repricing_policy_assignments AS assignment
     JOIN pricing_market_listing_inputs AS listing
       ON listing.listing_id = assignment.listing_id
     JOIN pricing_repricing_policies AS policy
       ON policy.policy_id = assignment.policy_id
     WHERE (listing.status = 'active' OR (listing.status = 'paused' AND listing.pause_reason = 'policy-input-missing'))
       AND policy.status = 'active'
       AND ($1::text IS NULL OR (listing.catalog_catalog_item_id, listing.product_id) > ($1, $2))
     ORDER BY listing.catalog_catalog_item_id, listing.product_id
     LIMIT $3";
pub(crate) const SAVE: &str = "INSERT INTO pricing_repricing_daily_sweep_cursor (
         sweep_name, sweep_day, after_catalog_item_id, after_product_id, completed, updated_at
       ) VALUES ($1, $2::text::date, $3, $4, $5, $6::text::timestamptz)
       ON CONFLICT (sweep_name) DO UPDATE SET
         sweep_day = EXCLUDED.sweep_day,
         after_catalog_item_id = EXCLUDED.after_catalog_item_id,
         after_product_id = EXCLUDED.after_product_id,
         completed = EXCLUDED.completed,
         updated_at = EXCLUDED.updated_at";

/// One leased pass of the sweep.
pub async fn run_drift_sweep(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&DriftSweep, interval_ms, target, control, owner).await
}

/// The instant a pass began, which it stamps on every job it queues and whose
/// UTC day it sweeps.
#[derive(Clone)]
struct Began {
    ms: i64,
    at: String,
}

impl Began {
    fn now() -> Result<Self, Error> {
        let ms = now_ms();
        let at = DateTime::from_timestamp_millis(ms).and_then(iso_millis);
        Ok(Self {
            ms,
            at: at.ok_or(Error::State)?,
        })
    }
}

/// A product to evaluate for drift.
pub struct Assigned {
    product: Product,
    began: Began,
    after: After,
}

/// What the pass does with its place once it has served a product. Only the
/// last one it read moves it, and `cut_short` when time ends the pass first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum After {
    Keep,
    /// There may be more: the next pass starts behind this product.
    Save,
    /// It was the day's last.
    Complete,
}

/// For the product at `index` of `length` read.
pub(crate) fn after(index: usize, length: usize) -> After {
    match (index + 1 == length, length as i64 == LIMIT) {
        (false, _) => After::Keep,
        (true, true) => After::Save,
        (true, false) => After::Complete,
    }
}

/// Where a stored cursor lets the sweep of `day` start: None once that day is
/// complete, and behind no product on another day.
pub(crate) fn start(cursor: Option<Cursor>, day: &str) -> Option<Option<Product>> {
    let Some(cursor) = cursor.filter(|cursor| cursor.day == day) else {
        return Some(None);
    };
    if cursor.completed {
        return None;
    }
    // An empty id is falsy, so the incumbent starts again there too.
    let named = |id: Option<String>| id.filter(|id| !id.is_empty());
    Some(
        named(cursor.item)
            .zip(named(cursor.product))
            .map(|(item, product)| Product { item, product }),
    )
}

pub(crate) struct Cursor {
    pub day: String,
    pub item: Option<String>,
    pub product: Option<String>,
    pub completed: bool,
}

/// Public so the host's registry reads its schedule.
pub struct DriftSweep;
impl Job for DriftSweep {
    const SCHEDULE: Schedule = Schedule {
        name: "pricing.repricing-drift-sweep",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    type Item = Assigned;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Assigned>, Error> {
        let began = Began::now()?;
        let read = handler.prepare(CURSOR).await?;
        let rows = handler.query(&read, &[&SWEEP]).await?;
        let cursor = rows.first().map(|row| {
            Ok::<_, Error>(Cursor {
                day: get(row, 0)?,
                item: get(row, 1)?,
                product: get(row, 2)?,
                completed: get(row, 3)?,
            })
        });
        let Some(behind) = start(cursor.transpose()?, day(&began)?) else {
            return Ok(Vec::new());
        };
        let (item, product) = behind.map(|p| (p.item, p.product)).unzip();
        let read = handler.prepare(PRODUCTS).await?;
        let rows = handler.query(&read, &[&item, &product, &LIMIT]).await?;
        if rows.is_empty() {
            save(handler, &began, None).await?;
        }
        let assigned = rows.iter().enumerate().map(|(index, row)| {
            Ok(Assigned {
                product: Product {
                    item: get(row, 0)?,
                    product: get(row, 1)?,
                },
                began: began.clone(),
                after: after(index, rows.len()),
            })
        });
        assigned.collect()
    }

    /// Queues the product's evaluation of the day unless its round waits or a
    /// job of the day is stored already.
    async fn run(&self, handler: &mut Handler<'_>, due: &Assigned) -> Result<bool, Error> {
        let Assigned {
            product,
            began,
            after,
        } = due;
        let round = round(handler, product).await?;
        let queued = if round.is_some_and(|round| round.waits(began.ms)) {
            false
        } else {
            let trigger = Trigger::drift(day(began)?, product, &began.at);
            let system = context("tnt_identity", "usr_pricing_system", "acc_pricing_system");
            enqueue(handler, product, &trigger, &system).await?
        };
        match after {
            After::Keep => {}
            After::Save => save(handler, began, Some(product)).await?,
            After::Complete => save(handler, began, None).await?,
        }
        Ok(queued)
    }

    async fn cut_short(&self, handler: &mut Handler<'_>, last: &Assigned) -> Result<(), Error> {
        save(handler, &last.began, Some(&last.product)).await
    }
}

/// The UTC day of an instant as `toISOString` writes it.
fn day(began: &Began) -> Result<&str, Error> {
    began.at.get(..10).ok_or(Error::State)
}

/// The place behind a product, or the day's completion.
async fn save(
    handler: &mut Handler<'_>,
    began: &Began,
    behind: Option<&Product>,
) -> Result<(), Error> {
    let (item, product) = behind.map(|p| (&p.item, &p.product)).unzip();
    let statement = handler.prepare(SAVE).await?;
    let completed = behind.is_none();
    handler
        .execute(
            &statement,
            &[&SWEEP, &day(began)?, &item, &product, &completed, &began.at],
        )
        .await?;
    Ok(())
}

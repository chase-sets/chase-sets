//! The lane: its statements and transactions.
use crate::{
    policy::{self, chunk},
    skus::{Found, mapped, normalized, product, resolve},
    wave::{Listing, Outcome, Row, Sent, Step, batch, plan},
};
use chase_sets_marketplace_listing_command_runner::{
    Decision,
    postgres::{Prices, TARGET as MARKETPLACE, TERMS, size},
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::{Done, Failed},
};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    lane::{Claim, Ended, Halt, Held, Jobs, Lane, Record, run_lane_fenced},
    steps::Steps,
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    num::NonZeroU32,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio_postgres::types::FromSql;

const PRICING: &str = "pricing";
const INVENTORY: &str = "inventory";
/// The contexts the lane works on beside Pricing's.
pub const FURTHER: &[&str] = &[MARKETPLACE, TERMS, INVENTORY];

/// How many rows of an upload a transaction reads at most. An upload may have a
/// quarter of a million.
const WINDOW: usize = 5_000;

/// How many rows an upload has, and those from one place to another.
const UPLOAD: &str = "SELECT jsonb_array_length(rows),
       jsonb_path_query_array(rows, '$[$from to $to]', jsonb_build_object('from', $2::integer, 'to', $3::integer))
     FROM pricing_bulk_reprice_job_inputs
     WHERE input_id = $1";

/// `resolveAccountSellerSkusToInventoryItems`' statement of the products that a
/// seller's SKUs are mapped to.
pub(crate) const MAPPINGS: &str = "SELECT normalized_seller_sku, catalog_item_id, selected_options
     FROM inventory_import_account_sku_mappings
     WHERE account_id = $1
       AND normalized_seller_sku = ANY($2::text[])";

/// Its statement of the seller's items of those products.
pub(crate) const ITEMS: &str = "SELECT catalog_catalog_item_id, selected_options, item_id
     FROM inventory_items
     WHERE account_id = $1
       AND catalog_catalog_item_id = ANY($2::text[])
     ORDER BY item_id";

/// `processBulkRepriceWave`'s statement of the listings its rows are for.
pub(crate) const LISTINGS: &str =
    "SELECT listing_id, inventory_item_id, price_amount::text, price_currency_code, status
     FROM pricing_market_listing_inputs
     WHERE seller_account_id = $1
       AND (listing_id = ANY($2::text[]) OR inventory_item_id = ANY($3::text[]))
     ORDER BY listing_id";

/// `loadEarlierBulkRepriceRows`, of some rows.
pub(crate) const EARLIER: &str =
    "SELECT row_number, outcome, resolved_listing_id, previous_price_amount::text AS previous_price_amount
     FROM pricing_bulk_reprice_rows
     WHERE job_id = $1 AND row_number = ANY($2::integer[])";

/// `upsertBulkRepriceRows`, with its rows in one parameter.
pub(crate) const STORE: &str = "INSERT INTO pricing_bulk_reprice_rows
       (job_id, row_number, seller_sku, listing_id, requested_price_amount, resolved_listing_id, previous_price_amount, outcome, error_message, updated_at)
     SELECT $1, told.*, now()
     FROM jsonb_to_recordset($2::jsonb) AS told(
       row_number integer, seller_sku text, listing_id text, requested_price_amount numeric,
       resolved_listing_id text, previous_price_amount numeric, outcome text, error_message text)
     ORDER BY told.row_number
     ON CONFLICT (job_id, row_number) DO UPDATE SET
       seller_sku = EXCLUDED.seller_sku,
       listing_id = EXCLUDED.listing_id,
       requested_price_amount = EXCLUDED.requested_price_amount,
       resolved_listing_id = COALESCE(EXCLUDED.resolved_listing_id, pricing_bulk_reprice_rows.resolved_listing_id),
       previous_price_amount = COALESCE(EXCLUDED.previous_price_amount, pricing_bulk_reprice_rows.previous_price_amount),
       outcome = EXCLUDED.outcome,
       error_message = EXCLUDED.error_message,
       updated_at = now()
     WHERE pricing_bulk_reprice_rows.outcome = 'unconfirmed'
        OR (pricing_bulk_reprice_rows.outcome = 'failed' AND EXCLUDED.outcome IN ('applied', 'unchanged'))";

/// `summarizeBulkRepriceRowOutcomes`.
const COUNTS: &str = "SELECT COUNT(*) FILTER (WHERE outcome = 'applied'),
       COUNT(*) FILTER (WHERE outcome = 'unchanged'),
       COUNT(*) FILTER (WHERE outcome = 'failed')
     FROM pricing_bulk_reprice_rows
     WHERE job_id = $1";

/// How often a job was claimed that its seller cancelled.
const CANCELLED: &str = "SELECT attempt_count FROM pricing_bulk_reprice_jobs
     WHERE job_id = $1 AND status = 'failed' AND error_message = $2
     FOR UPDATE";

/// `writeEndedJob`'s statement.
pub(crate) const ENDED: &str = "UPDATE pricing_bulk_reprice_jobs
     SET progress = $2::jsonb,
         result = $3::jsonb,
         error_message = $4,
         updated_at = now()
     WHERE job_id = $1
       AND status = 'failed'";

/// `BULK_REPRICE_CANCELLED_ERROR`.
pub(crate) const CANCELLED_BY_SELLER: &str = "Bulk reprice job was cancelled by the seller.";
/// `BULK_REPRICE_CANCELLED_PROGRESS`.
pub(crate) const CANCELLED_BY_ACCOUNT: &str = "Cancelled by account.";
/// `BULK_REPRICE_CANCELLED_ROW`.
pub(crate) const CANCELLED_ROW: &str =
    "Row was not processed because the bulk reprice job was cancelled.";
/// `BULK_REPRICE_STOPPED_ROW`.
pub(crate) const STOPPED_ROW: &str =
    "We stopped before this row and didn't change its price. You can upload it again.";
/// `BULK_REPRICE_UNCONFIRMED_ERROR`.
pub(crate) const UNCONFIRMED_ERROR: &str =
    "We couldn't confirm every price. Download the results to see which listings to check.";

/// Where a job goes on, in its saved progress. Only the attempt that got there goes
/// on from it, and its readers are not told.
const REACHED: &str = "reached";

/// How many attempts gave the job back for an error that passes, in its progress. Where
/// that is all of them, every row whose price may have been asked for is stored.
const RETURNED: &str = "returnedAttempts";

/// The jobs this process left before they ended, and how far it had come with them:
/// one that is parked, or whose claim was gone. Their sellers may have cancelled them.
static LEFT: Mutex<Vec<(Record, Reached)>> = Mutex::new(Vec::new());

/// The jobs it ended for a reason their sellers are not told, for the worker's log.
static STOPPED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn list<T>(of: &'static Mutex<Vec<T>>) -> MutexGuard<'static, Vec<T>> {
    of.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One leased pass of `pricing.bulk-reprice-jobs`.
pub async fn run_bulk_reprices(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_lane_fenced(&BulkReprices, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct BulkReprices;

impl Lane for BulkReprices {
    const SCHEDULE: Schedule = Schedule {
        name: "job:pricing.bulk-reprice-jobs.lane-1",
        target: PRICING,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    const JOBS: Jobs = Jobs {
        snapshot,
        ..Jobs::new(
            "pricing_bulk_reprice_jobs",
            "pricing_bulk_reprice_job_events",
            &["bulk-reprice"],
        )
    };
    const FAILED: &'static str = "We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again.";
    const TERMINALS: Option<&'static str> = Some(MARKETPLACE);

    /// Adds what is known of the `LEFT` jobs that their sellers cancelled, and names
    /// those that `STOPPED`. A job that another worker took hears from Marketplace what
    /// it was given.
    async fn before(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        let left = std::mem::take(&mut *list(&LEFT));
        for (job, reached) in left {
            let told = async |handler: &mut Handler<'_>| cancelled(handler, &job, &reached).await;
            steps.on(PRICING, told).await?;
        }
        let stopped = std::mem::take(&mut *list(&STOPPED));
        if stopped.is_empty() {
            return Ok(JobPass::NotDue.into());
        }
        let failed = stopped.into_iter().map(|item| Failed { item, code: None });
        let (due, ran, acted) = (0, 0, 0);
        Ok(Done {
            failed: failed.collect(),
            ..JobPass::Ran { due, ran, acted }.into()
        })
    }

    /// `processNextBulkRepriceJob`, of the job it claims.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let job = claim.job().clone();
        let mut reached = Reached::saved(&job);
        let mut done = reprice(claim, &job, &mut reached).await;
        if let Err(Halt::Error(Error::Handler | Error::State)) = done {
            match stop(claim, &job, &reached).await {
                Ok(_) => {
                    list(&STOPPED).push(job.id);
                    // The claim ended with the job.
                    return Err(Halt::Lost);
                }
                Err(halt) => done = Err(halt),
            }
        }
        if let Err(Halt::Error(error)) = &done
            && !matches!(error, Error::Drain | Error::Lease)
            && let Err(Halt::Lost) = given_back(claim, &reached).await
        {
            done = Err(Halt::Lost);
        }
        if let Err(Halt::Lost | Halt::Pause) = done {
            list(&LEFT).push((job, reached));
        }
        done
    }

    /// Workers kept stopping before they could end the job, so its rows get their
    /// results here.
    async fn exhausted(&self, handler: &mut Handler<'_>, job: &Record) -> Result<(), Error> {
        let returned = job.progress[RETURNED] == json!(job.attempt);
        let unsent = returned.then_some((0, STOPPED_ROW));
        let counts = settle(handler, job, unsent).await?;
        ended(handler, job, counts, Self::FAILED, Self::FAILED).await
    }

    fn failed(&self, job: &Record, message: &str) -> Value {
        let mut progress = shown(&job.progress);
        progress["phase"] = json!("failed");
        progress["message"] = json!(message);
        progress
    }
}

/// `toBulkRepriceJobStatus`.
fn snapshot(job: &Record) -> Value {
    let mut told = job.public();
    told["progress"] = shown(&job.progress);
    told
}

fn shown(progress: &Value) -> Value {
    let mut progress = progress.clone();
    if let Some(progress) = progress.as_object_mut() {
        progress.remove(REACHED);
    }
    progress
}

/// How far an attempt has come with the rows of its upload.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Reached {
    attempt: i32,
    /// Whether no attempt before it can have asked for a price.
    first: bool,
    /// How many attempts had given the job back when this one began.
    returned: i64,
    /// How many rows it is done with.
    pub(crate) row: usize,
    /// How many rows it may have asked for a price by now.
    pub(crate) asked: usize,
    /// Where the wave under way ends.
    pub(crate) wave: usize,
    /// What it knows of rows it has not stored.
    pub(crate) known: Vec<Outcome>,
}

impl Reached {
    /// From the start for an attempt that has saved nothing.
    pub(crate) fn saved(job: &Record) -> Self {
        let saved = &job.progress[REACHED];
        let own = saved["attempt"] == json!(job.attempt);
        let row = saved["row"].as_u64().filter(|_| own);
        let row = row.and_then(|row| usize::try_from(row).ok());
        let place = row.zip(saved["first"].as_bool());
        let place = place.zip(saved["returned"].as_i64());
        let fresh = || {
            let first = job.started_at.as_ref() == Some(&job.updated_at);
            let returned = job.progress[RETURNED].as_i64().unwrap_or_default();
            ((0, first), returned)
        };
        let ((row, first), returned) = place.unwrap_or_else(fresh);
        Self {
            attempt: job.attempt,
            first,
            returned,
            row,
            asked: row,
            wave: row,
            known: Vec::new(),
        }
    }

    pub(crate) fn save(&self, mut progress: Value) -> Value {
        progress[REACHED] = json!({
            "attempt": self.attempt,
            "row": self.row,
            "first": self.first,
            "returned": self.returned,
        });
        progress
    }

    /// The progress of a job this attempt gives back.
    pub(crate) fn give_back(&self, mut progress: Value) -> Value {
        if let Some(progress) = progress.as_object_mut() {
            progress.remove(RETURNED);
            if self.returned == i64::from(self.attempt) - 1 {
                progress.insert(RETURNED.into(), json!(self.attempt));
            }
        }
        progress
    }

    /// The rows whose price was certainly never asked for, with what they say then: all
    /// from one on, while no other attempt can have come to them.
    pub(crate) fn unsent(&self, from: usize, words: &'static str) -> Option<(usize, &'static str)> {
        self.first.then_some((from, words))
    }
}

/// The rows of an upload from one of them on.
struct Upload {
    total: usize,
    from: usize,
    rows: Vec<Row>,
}

impl Upload {
    /// Whole waves of `chunk` rows. An upload that is not there has no rows, and one
    /// with a row that cannot be read is `Error::Handler`.
    async fn read(
        handler: &Handler<'_>,
        input: &str,
        from: usize,
        chunk: usize,
    ) -> Result<Self, Error> {
        let to = from + (WINDOW / chunk).max(1) * chunk;
        let (total, rows) = rows(handler, input, from, to).await?;
        let rows = rows.iter().map(Row::read).collect::<Option<_>>();
        let rows = rows.ok_or(Error::Handler)?;
        Ok(Self { total, from, rows })
    }

    /// The rows from one place on that make a wave.
    fn wave(&self, start: usize, chunk: usize) -> Option<&[Row]> {
        let rows = self.rows.get(start.checked_sub(self.from)?..)?;
        let rows = &rows[..rows.len().min(chunk)];
        (!rows.is_empty()).then_some(rows)
    }
}

/// How many rows an upload has, and those from one place to before another as they were
/// stored.
async fn rows(
    handler: &Handler<'_>,
    input: &str,
    from: usize,
    to: usize,
) -> Result<(usize, Vec<Value>), Error> {
    let place = |at: usize| i32::try_from(at).map_err(|_| Error::Handler);
    let statement = handler.prepare(UPLOAD).await?;
    let read = handler
        .query(&statement, &[&input, &place(from)?, &place(to - 1)?])
        .await?;
    let Some(row) = read.first() else {
        return Ok((0, Vec::new()));
    };
    let total: i32 = column(row, 0)?;
    let rows = match column(row, 1)? {
        Value::Array(rows) => rows,
        _ => Vec::new(),
    };
    Ok((total.try_into().map_err(|_| Error::Database)?, rows))
}

/// How the known outcomes of a job's rows add up.
#[derive(Clone, Copy)]
struct Counts {
    applied: i64,
    unchanged: i64,
    failed: i64,
}

impl Counts {
    async fn of(handler: &Handler<'_>, job: &str) -> Result<Self, Error> {
        let statement = handler.prepare(COUNTS).await?;
        let rows = handler.query(&statement, &[&job]).await?;
        let row = rows.first().ok_or(Error::State)?;
        Ok(Self {
            applied: column(row, 0)?,
            unchanged: column(row, 1)?,
            failed: column(row, 2)?,
        })
    }

    fn settled(self) -> i64 {
        self.applied + self.unchanged + self.failed
    }

    /// `BulkRepriceJobResult` of a job that goes on.
    fn so_far(self, total: i64) -> Value {
        self.with(0, total)
    }

    /// `endedJobResult`: a row without a known result is unconfirmed.
    fn result(self, total: i64) -> Value {
        self.with((total - self.settled()).max(0), total)
    }

    fn with(self, unconfirmed: i64, total: i64) -> Value {
        json!({
            "applied": self.applied,
            "unchanged": self.unchanged,
            "failed": self.failed,
            "unconfirmed": unconfirmed,
            "total": total,
        })
    }
}

/// Goes through the rows that are left, as far as one slice comes, and ends the job
/// after the last.
async fn reprice(
    claim: &mut Claim<'_, '_>,
    job: &Record,
    reached: &mut Reached,
) -> Result<Ended, Halt> {
    if job.event_context.is_none() {
        return Err(Error::Handler.into());
    }
    let (seller, input) = (
        text(&job.payload, "accountId")?,
        text(&job.payload, "inputId")?,
    );
    let from = reached.row;
    let (chunk, mut upload) = claim
        .on(async |held: &mut Held<'_, '_>| {
            let policy = held.active_policy(policy::KEY, &now()?).await?;
            let chunk = policy.as_ref().map_or(Some(policy::LAUNCH), chunk);
            let chunk = chunk.ok_or(Error::Handler)?;
            let upload = Upload::read(held, input, from / chunk * chunk, chunk).await?;
            Ok((chunk, upload))
        })
        .await?;
    let mut work = Work {
        job,
        seller,
        total: upload.total,
        prices: None,
    };
    while reached.row < upload.total {
        let index = reached.row / chunk;
        let start = index * chunk;
        if upload.wave(start, chunk).is_none() {
            upload = claim
                .on(async |held: &mut Held<'_, '_>| {
                    Ok(Upload::read(held, input, start, chunk).await?)
                })
                .await?;
        }
        let wave = upload.wave(start, chunk).ok_or(Error::Handler)?;
        work.wave(claim, index, start, wave, reached).await?;
    }
    work.finish(claim).await
}

/// A job, and what its waves share.
struct Work<'a> {
    job: &'a Record,
    seller: &'a str,
    /// How many rows its upload has.
    total: usize,
    /// The seller's terms, and how many prices go in one transaction.
    prices: Option<(Prices, usize)>,
}

impl Work<'_> {
    /// `processBulkRepriceWave` of the rows a wave has left. No price goes out for a
    /// row whose result is known.
    async fn wave(
        &mut self,
        claim: &mut Claim<'_, '_>,
        index: usize,
        start: usize,
        wave: &[Row],
        reached: &mut Reached,
    ) -> Result<(), Halt> {
        reached.wave = start + wave.len();
        let numbers: Vec<_> = wave.iter().map(|row| row.number).collect();
        let Earlier { settled, sent } = claim
            .on(async |held: &mut Held<'_, '_>| Ok(earlier(held, &self.job.id, &numbers).await?))
            .await?;
        let open = (start..).zip(wave);
        let open = open.filter(|(at, row)| *at >= reached.row && !settled.contains(&row.number));
        let (places, open): (Vec<_>, Vec<_>) = open.unzip();
        let found = found(claim, self.seller, &open, &sent).await?;
        let listings = claim
            .on(async |held: &mut Held<'_, '_>| {
                Ok(listings(held, self.seller, &open, &sent, &found).await?)
            })
            .await?;
        let steps = plan(&self.job.id, &open, &sent, &found, &listings).ok_or(Error::Handler)?;
        let mut left: Vec<_> = places.into_iter().zip(steps).collect();
        // What does not depend on Marketplace is not lost with what does.
        let mut told = Vec::new();
        if left.iter().any(|(_, step)| matches!(step, Step::Ask(_))) {
            let apart = left.extract_if(.., |(_, step)| matches!(step, Step::Told(_)));
            told.extend(apart.filter_map(|(_, step)| step.told()));
        }
        let batch = batch(&self.job.id, index);
        let mut left = left.as_slice();
        loop {
            let asks = left.iter().any(|(_, step)| matches!(step, Step::Ask(_)));
            if asks && self.prices.is_none() {
                let prices = Prices::open(claim, self.seller).await?;
                self.prices = Some((prices, size(claim).await?));
            }
            let (part, after) = left.split_at(match &self.prices {
                Some((_, size)) => within(left, *size),
                None => left.len(),
            });
            let targets = part.iter().filter_map(|(_, step)| match step {
                Step::Ask(ask) => Some((ask.key.clone(), ask.price.clone())),
                Step::Told(_) => None,
            });
            let targets: Vec<_> = targets.collect();
            let next = match after.first() {
                Some((at, _)) => *at,
                None => reached.wave,
            };
            let end = |decisions: &mut dyn Iterator<Item = Decision>| {
                let ends = part.iter().map(|(_, step)| match step {
                    Step::Told(outcome) => Some(outcome.clone()),
                    Step::Ask(ask) => Some(ask.end(decisions.next()?)),
                });
                ends.collect::<Option<Vec<_>>>().ok_or(Error::State)
            };
            let sending = end(&mut std::iter::repeat_with(|| Decision::Unknown))?;
            if !targets.is_empty() {
                // So a later attempt asks about the same listings, whatever the SKUs stand
                // for by then.
                told.extend_from_slice(&sending);
                claim
                    .on(async |held: &mut Held<'_, '_>| Ok(store(held, &self.job.id, &told).await?))
                    .await?;
                told.clear();
            }
            reached.asked = next;
            reached.known = sending;
            let mut decisions = match &self.prices {
                Some((prices, _)) if !targets.is_empty() => {
                    prices.batch(claim, &batch, &targets).await?.into_iter()
                }
                _ => Vec::new().into_iter(),
            };
            reached.known = end(&mut decisions)?;
            reached.row = next;
            let pause = if reached.row < self.total {
                claim.check().err()
            } else {
                None
            };
            let saves = after.is_empty() || pause.is_some();
            let come = &*reached;
            claim
                .on(async |held: &mut Held<'_, '_>| self.save(held, come, saves).await)
                .await?;
            reached.known.clear();
            match pause {
                Some(pause) => return Err(pause),
                None if after.is_empty() => return Ok(()),
                None => left = after,
            }
        }
    }

    /// Stores what became of some rows, and how far the job has come with them.
    async fn save(
        &self,
        held: &mut Held<'_, '_>,
        reached: &Reached,
        saves: bool,
    ) -> Result<(), Halt> {
        store(held, &self.job.id, &reached.known).await?;
        if !saves {
            return Ok(());
        }
        let counts = Counts::of(held, &self.job.id).await?;
        let total = self.total as i64;
        let message = "Processed a wave of rows.";
        let come = progress("processing", counts.settled(), total, message);
        held.save(&reached.save(come), Some(&counts.so_far(total)))
            .await
    }

    /// Ends the job, which fails where the result of a row is not known.
    async fn finish(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let total = self.total as i64;
        claim
            .on(async |held: &mut Held<'_, '_>| {
                let mut counts = Counts::of(held, &self.job.id).await?;
                if counts.settled() < total {
                    counts = settle(held, self.job, None).await?;
                }
                let (settled, result) = (counts.settled(), counts.result(total));
                if settled < total {
                    let failed = progress("failed", settled, total, UNCONFIRMED_ERROR);
                    held.save(&failed, Some(&result)).await?;
                    return held.fail(&failed, UNCONFIRMED_ERROR).await;
                }
                let completed = progress("completed", total, total, "Bulk reprice job completed.");
                held.complete(&completed, &result).await
            })
            .await
    }
}

/// How many of the steps have no more than so many prices to ask for.
fn within(steps: &[(usize, Step)], size: usize) -> usize {
    let mut asks = 0;
    let fit = steps.iter().take_while(|(_, step)| {
        asks += usize::from(matches!(step, Step::Ask(_)));
        asks <= size
    });
    fit.count()
}

/// What the SKUs of some rows stand for, by Inventory's own tables. A row that was sent
/// before goes to the listing it went to then.
async fn found(
    claim: &mut Claim<'_, '_>,
    seller: &str,
    rows: &[&Row],
    sent: &HashMap<i32, Sent>,
) -> Result<HashMap<String, Found>, Halt> {
    let fresh = rows.iter().filter(|row| !sent.contains_key(&row.number));
    let mut skus: Vec<_> = fresh.filter_map(|row| row.sought()).collect();
    skus.sort_unstable();
    skus.dedup();
    if skus.is_empty() {
        return Ok(HashMap::new());
    }
    let mut names: Vec<_> = skus.iter().map(|sku| normalized(sku)).collect();
    names.retain(|name| !name.is_empty());
    claim
        .elsewhere(INVENTORY, async |handler: &mut Handler<'_>| {
            let statement = handler.prepare(MAPPINGS).await?;
            let mut mappings: HashMap<String, Vec<_>> = HashMap::new();
            for row in handler.query(&statement, &[&seller, &names]).await? {
                let product = mapped(column(&row, 1)?, column(&row, 2)?);
                mappings.entry(column(&row, 0)?).or_default().push(product);
            }
            let single = mappings.values().filter(|products| products.len() == 1);
            let mut wanted: Vec<_> = single.flatten().map(|(item, _)| item.clone()).collect();
            wanted.sort_unstable();
            wanted.dedup();
            let mut items = Vec::new();
            if !wanted.is_empty() {
                let statement = handler.prepare(ITEMS).await?;
                for row in handler.query(&statement, &[&seller, &wanted]).await? {
                    let product = product(column(&row, 0)?, column(&row, 1)?);
                    items.push((product, column(&row, 2)?));
                }
            }
            Ok(resolve(&skus, &mappings, items))
        })
        .await
}

/// What is stored of some rows: which have a result that is known, and what the prices
/// of the others were sent to.
#[derive(Default)]
struct Earlier {
    settled: HashSet<i32>,
    sent: HashMap<i32, Sent>,
}

async fn earlier(handler: &Handler<'_>, job: &str, numbers: &[i32]) -> Result<Earlier, Error> {
    let statement = handler.prepare(EARLIER).await?;
    let mut earlier = Earlier::default();
    for row in handler.query(&statement, &[&job, &numbers]).await? {
        let number = column(&row, 0)?;
        if column::<&str>(&row, 1)? != "unconfirmed" {
            earlier.settled.insert(number);
        } else if let Some(listing) = column(&row, 2)? {
            let previous = column(&row, 3)?;
            earlier.sent.insert(number, Sent { listing, previous });
        }
    }
    Ok(earlier)
}

/// The seller's listings that some rows were sent to, name, or whose items they stand
/// for.
async fn listings(
    handler: &Handler<'_>,
    seller: &str,
    rows: &[&Row],
    sent: &HashMap<i32, Sent>,
    found: &HashMap<String, Found>,
) -> Result<Vec<Listing>, Error> {
    let named = rows.iter().filter_map(|row| match sent.get(&row.number) {
        Some(sent) => Some(sent.listing.as_str()),
        None => row.named(),
    });
    let named: Vec<_> = named.collect();
    let items = found.values().filter_map(|found| match found {
        Found::Items(items) => Some(items),
        _ => None,
    });
    let items: Vec<_> = items.flatten().map(String::as_str).collect();
    if named.is_empty() && items.is_empty() {
        return Ok(Vec::new());
    }
    let statement = handler.prepare(LISTINGS).await?;
    let rows = handler
        .query(&statement, &[&seller, &named, &items])
        .await?;
    let read = |row: &tokio_postgres::Row| {
        Ok(Listing {
            id: column(row, 0)?,
            item: column(row, 1)?,
            amount: column(row, 2)?,
            currency: column(row, 3)?,
            status: column(row, 4)?,
        })
    };
    rows.iter().map(read).collect()
}

async fn store(handler: &Handler<'_>, job: &str, outcomes: &[Outcome]) -> Result<(), Error> {
    if outcomes.is_empty() {
        return Ok(());
    }
    let rows: Value = outcomes.iter().map(Outcome::stored).collect();
    let statement = handler.prepare(STORE).await?;
    handler.execute(&statement, &[&job, &rows]).await?;
    Ok(())
}

/// `settleUnresolvedRows`: gives every row of a job that ends a result, where it has
/// none that is known. `unsent` is from which row on no price was asked for, but for
/// those stored as sent, and what those rows say. A row that cannot be read stays
/// without one.
async fn settle(
    handler: &Handler<'_>,
    job: &Record,
    unsent: Option<(usize, &str)>,
) -> Result<Counts, Error> {
    let input = text(&job.payload, "inputId").unwrap_or_default();
    for from in (0..).step_by(WINDOW) {
        let (total, stored) = rows(handler, input, from, from + WINDOW).await?;
        let read = (from..).zip(&stored);
        let read = read.filter_map(|(at, row)| Some((at, Row::read(row)?)));
        let read: Vec<_> = read.collect();
        let numbers: Vec<_> = read.iter().map(|(_, row)| row.number).collect();
        let Earlier { settled, sent } = earlier(handler, &job.id, &numbers).await?;
        let open = read
            .iter()
            .filter(|(_, row)| !settled.contains(&row.number));
        let open = open.map(|(at, row)| {
            let unsent = unsent.filter(|(first, _)| at >= first && !sent.contains_key(&row.number));
            Outcome::unresolved(row, unsent.map(|(_, words)| words))
        });
        store(handler, &job.id, &open.collect::<Vec<_>>()).await?;
        if from + WINDOW >= total {
            break;
        }
    }
    Counts::of(handler, &job.id).await
}

/// How many rows the upload of a job had when it was asked for.
fn asked(job: &Record) -> i64 {
    job.payload["rowCount"].as_i64().unwrap_or_default()
}

/// Saves that this attempt gives the job back, as the lane does after an error that
/// passes. Where that cannot be saved the attempt counts as one whose end nobody saw.
async fn given_back(claim: &mut Claim<'_, '_>, reached: &Reached) -> Result<(), Halt> {
    let progress = reached.give_back(claim.job().progress.clone());
    claim
        .on(async |held: &mut Held<'_, '_>| held.save(&progress, None).await)
        .await
}

/// Fails a job that cannot go on, with a result for each of its rows. Those of the wave
/// under way count as asked for, as the incumbent's do. What was known of them is left
/// out where that is what the database refuses.
async fn stop(claim: &mut Claim<'_, '_>, job: &Record, reached: &Reached) -> Result<Ended, Halt> {
    let unsent = reached.unsent(reached.asked.max(reached.wave), STOPPED_ROW);
    let mut known = reached.known.as_slice();
    let came = shown(&claim.job().progress);
    loop {
        let stopped = claim
            .on(async |held: &mut Held<'_, '_>| {
                store(held, &job.id, known).await?;
                let counts = settle(held, job, unsent).await?;
                let total = asked(job);
                let ends = progress("failed", counts.settled(), total, BulkReprices::FAILED);
                let mut failed = came.clone();
                if let (Some(failed), Value::Object(ends)) = (failed.as_object_mut(), ends) {
                    failed.extend(ends);
                }
                held.save(&failed, Some(&counts.result(total))).await?;
                held.fail(&failed, BulkReprices::FAILED).await
            })
            .await;
        match stopped {
            Err(Halt::Error(Error::Handler | Error::State)) if !known.is_empty() => known = &[],
            stopped => return stopped,
        }
    }
}

/// `finalizeCancelledJob`, with what the worker that had the job knew of its rows. Does
/// nothing for one that its seller did not cancel.
async fn cancelled(handler: &Handler<'_>, job: &Record, reached: &Reached) -> Result<(), Error> {
    let statement = handler.prepare(CANCELLED).await?;
    let found = handler
        .query(&statement, &[&job.id, &CANCELLED_BY_SELLER])
        .await?;
    let Some(row) = found.first() else {
        return Ok(());
    };
    store(handler, &job.id, &reached.known).await?;
    // Another worker may have had the job in between.
    let only = column::<i32>(row, 0)? == job.attempt;
    let unsent = reached
        .unsent(reached.asked, CANCELLED_ROW)
        .filter(|_| only);
    let counts = settle(handler, job, unsent).await?;
    ended(
        handler,
        job,
        counts,
        CANCELLED_BY_ACCOUNT,
        CANCELLED_BY_SELLER,
    )
    .await
}

/// `writeEndedJob`.
async fn ended(
    handler: &Handler<'_>,
    job: &Record,
    counts: Counts,
    message: &str,
    error: &str,
) -> Result<(), Error> {
    let total = asked(job);
    let progress = progress("failed", counts.settled(), total, message);
    let result = counts.result(total);
    let statement = handler.prepare(ENDED).await?;
    handler
        .execute(&statement, &[&job.id, &progress, &result, &error])
        .await?;
    Ok(())
}

/// `jobProgress`.
fn progress(phase: &str, completed: i64, total: i64, message: &str) -> Value {
    json!({ "phase": phase, "completed": completed, "total": total, "message": message })
}

fn text<'a>(of: &'a Value, name: &str) -> Result<&'a str, Error> {
    of.get(name).and_then(Value::as_str).ok_or(Error::Handler)
}

/// A column that cannot be read is the database's failure, after which the job is
/// tried again.
fn column<'a, T: FromSql<'a>>(row: &'a tokio_postgres::Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::Database)
}

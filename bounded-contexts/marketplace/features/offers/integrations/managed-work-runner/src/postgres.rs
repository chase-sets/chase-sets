use crate::{
    CLAIM_MS, CLAIMED, PAGE, PROGRESSED, Refused, Work, decide,
    offer::{self, Offer},
    policy::Policy,
    target::Price,
};
use chase_sets_marketplace_managed_offer_request_runner::{REQUESTED, Request};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    contexts::keep,
    job::{JobPass, Schedule},
};
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Handler,
        append::now,
        job::{Job, Write, run_job_fenced},
    },
    time::{self, Parsed},
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// The contexts the work job reads beyond its own.
pub const FURTHER: &[&str] = &["pricing"];

/// `MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS`.
const HISTORY: usize = 10_000;

/// The next piece of work that is due, as far as its projection knows.
pub(crate) const CANDIDATE: &str = "SELECT work_id, last_stream_version::int8 FROM marketplace_managed_offer_work
      WHERE status <> 'completed' AND available_at <= $1::text::timestamptz ORDER BY kind, available_at, work_id LIMIT 1";
/// The last fact of a stream that reached a version.
const LATEST: &str = "SELECT stream_version::int8, payload FROM event_store_events
     WHERE stream_id = $1 AND stream_version >= $2 ORDER BY stream_version DESC LIMIT 1";
pub(crate) const OFFERS: &str = "SELECT offer.offer_id FROM marketplace_offer_pages AS offer
      JOIN marketplace_buyer_offer_policy_memberships AS membership ON membership.offer_id = offer.offer_id
      JOIN marketplace_buyer_offer_policy_pages AS policy ON policy.policy_id = membership.policy_id
      WHERE offer.catalog_catalog_item_id = $1 AND offer.product_id = $2 AND offer.status = 'submitted'
        AND policy.state->>'status' = 'active' AND offer.offer_id > $3
      ORDER BY offer.offer_id LIMIT 100";
/// `loadBuyerOfferMarketPrices` for the work's one Product, from Pricing.
const PRICE: &str = "SELECT estimate_version::text, amount::text, currency_code, estimated_at::text, fresh_until::text
     FROM pricing_market_price_estimates WHERE catalog_catalog_item_id = $1 AND product_id = $2";
const HEAD: &str =
    "SELECT current_version::int8 FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
pub(crate) const BEGIN_RECOVERY: &str = "INSERT INTO marketplace_managed_offer_recovery (singleton) VALUES (true) ON CONFLICT DO NOTHING";
pub(crate) const CURSOR: &str = "SELECT after_offer_id, generation, pending_work_ids FROM marketplace_managed_offer_recovery WHERE singleton = true FOR UPDATE";
pub(crate) const MANAGED: &str = "
      SELECT offer.offer_id, offer.catalog_catalog_item_id, offer.product_id FROM marketplace_offer_pages AS offer
      JOIN marketplace_buyer_offer_policy_memberships AS membership ON membership.offer_id = offer.offer_id
      JOIN marketplace_buyer_offer_policy_pages AS policy ON policy.policy_id = membership.policy_id
      WHERE offer.offer_id > $1 AND offer.status = 'submitted' AND policy.state->>'status' = 'active'
      ORDER BY offer.offer_id LIMIT 100";
pub(crate) const PENDING: &str = "SELECT work_id FROM marketplace_managed_offer_work
        WHERE catalog_item_id = $1 AND product_id = $2 AND status <> 'completed' LIMIT 1";
pub(crate) const ADVANCE: &str =
    "UPDATE marketplace_managed_offer_recovery SET after_offer_id = $1,
        generation = generation + $4, pending_work_ids = $5
      WHERE singleton = true AND after_offer_id = $2 AND generation = $3";

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: "marketplace",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        // Under the minute a claim keeps the work.
        pass_timeout: Duration::from_secs(40),
    }
}

/// One leased pass of `marketplace.managed-offer-work`.
pub async fn run_work(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&ManagedOfferWork, interval_ms, target, control, owner).await
}

/// One leased pass of `marketplace.managed-offer-recovery`.
pub async fn run_recovery(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&ManagedOfferRecovery, interval_ms, target, control, owner).await
}

impl From<Refused> for Error {
    fn from(Refused: Refused) -> Self {
        Self::Handler
    }
}

fn work_stream(id: &str) -> String {
    format!("marketplace.offer-work-{id}")
}

/// A claimed piece of work and the offers its claim takes.
pub struct Page {
    id: String,
    work: Work,
    /// The version of the claim, which must still be the stream's last.
    claim: i64,
    offers: Vec<String>,
    price: OnceLock<Option<Price>>,
}

pub enum Step {
    /// Reads the Product's Market Price, once for the page.
    Price,
    /// Evaluates one offer, by its place in the page.
    Offer(usize),
    /// Records what the claim took.
    Progress,
}

pub struct Turn {
    page: Arc<Page>,
    step: Step,
}

/// Public so the host's registry reads its schedule.
pub struct ManagedOfferWork;
impl Job for ManagedOfferWork {
    const SCHEDULE: Schedule = schedule("marketplace.managed-offer-work");
    type Item = Turn;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Turn>, Error> {
        let Some(page) = claim(handler).await? else {
            return Ok(Vec::new());
        };
        let page = Arc::new(page);
        let turn = |step| Turn {
            page: page.clone(),
            step,
        };
        let mut turns = Vec::with_capacity(page.offers.len() + 2);
        if !page.offers.is_empty() {
            turns.push(turn(Step::Price));
        }
        turns.extend((0..page.offers.len()).map(|at| turn(Step::Offer(at))));
        turns.push(turn(Step::Progress));
        Ok(turns)
    }

    async fn run(&self, handler: &mut Handler<'_>, turn: &Turn) -> Result<bool, Error> {
        let page = &turn.page;
        match turn.step {
            Step::Price => {
                let price = price(handler, &page.work).await?;
                page.price.set(price).map_err(|_| Error::State)?;
                Ok(false)
            }
            Step::Offer(at) => apply(handler, page, &page.offers[at]).await,
            Step::Progress => {
                let complete = page.offers.len() < PAGE;
                progress(handler, page, &page.offers, complete).await
            }
        }
    }

    async fn cut_short(&self, handler: &mut Handler<'_>, last: &Turn) -> Result<(), Error> {
        // With no offer taken yet, the claim lapses and the work starts again.
        if let Step::Offer(at) = last.step {
            progress(handler, &last.page, &last.page.offers[..=at], false).await?;
        }
        Ok(())
    }
}

/// Claims the next piece of work for a minute and reads the offers it takes.
async fn claim(handler: &mut Handler<'_>) -> Result<Option<Page>, Error> {
    let now = now()?;
    let Parsed::Ms(ms) = time::parse(&now) else {
        return Err(Error::State);
    };
    let statement = handler.prepare(CANDIDATE).await?;
    let candidates = handler.query(&statement, &[&now]).await?;
    let Some(candidate) = candidates.first() else {
        return Ok(None);
    };
    let id: String = candidate.try_get(0).map_err(|_| Error::State)?;
    let seen: i64 = candidate.try_get(1).map_err(|_| Error::State)?;
    let stream = work_stream(&id);
    let Some((version, work)) = latest(handler, &stream, seen).await? else {
        return Ok(None);
    };
    let work = Work::read(work);
    if !work.due(ms) {
        return Ok(None);
    }
    let until = time::iso(ms + CLAIM_MS).ok_or(Error::State)?;
    handler
        .append_as_system(vec![Write {
            stream,
            length: usize::try_from(version).map_err(|_| Error::State)?,
            events: vec![(CLAIMED, work.claimed(&until))],
        }])
        .await?;
    let statement = handler.prepare(OFFERS).await?;
    let offers = handler
        .query(
            &statement,
            &[&work.catalog_item, &work.product, &work.after],
        )
        .await?
        .iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect::<Result<_, _>>()?;
    Ok(Some(Page {
        id,
        work,
        claim: version + 1,
        offers,
        price: OnceLock::new(),
    }))
}

/// The version and payload of a stream's last fact, if it reached `from`.
async fn latest(
    handler: &Handler<'_>,
    stream: &str,
    from: i64,
) -> Result<Option<(i64, Value)>, Error> {
    let statement = handler.prepare(LATEST).await?;
    let rows = handler.query(&statement, &[&stream, &from]).await?;
    rows.first()
        .map(|row| {
            Ok((
                row.try_get(0).map_err(|_| Error::State)?,
                row.try_get(1).map_err(|_| Error::State)?,
            ))
        })
        .transpose()
}

async fn price(handler: &Handler<'_>, work: &Work) -> Result<Option<Price>, Error> {
    let rows = handler
        .read_context("pricing", async |pricing| {
            pricing
                .rows(PRICE, &[&work.catalog_item, &work.product])
                .await
        })
        .await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
    let moment = |at: usize| match time::parse(&text(at)?) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN | Parsed::Unknown => Err(Error::Handler),
    };
    Ok(Some(Price {
        version: text(0)?,
        amount: text(1)?,
        currency: text(2)?,
        estimated: moment(3)?,
        fresh: moment(4)?,
    }))
}

async fn history(handler: &Handler<'_>, stream: &str) -> Result<Vec<Fact>, Error> {
    let history = handler.target_stream(stream).await?;
    if history.len() > HISTORY {
        return Err(Error::Handler);
    }
    Ok(history)
}

/// `applyManagedOffer` for one offer of the page. Whether it wrote anything.
async fn apply(handler: &mut Handler<'_>, page: &Page, id: &str) -> Result<bool, Error> {
    let stream = format!("marketplace.offer-{id}");
    let operation = format!("{}_{id}", page.id);
    let facts = history(handler, &stream).await?;
    let taken = |offer: &Offer| !offer.open || offer.operations.contains(&operation);
    let Some(offer) = offer::fold(&facts)?.filter(|offer| !taken(offer)) else {
        return Ok(false);
    };
    let Some(policy) = &offer.policy else {
        return Ok(false);
    };
    let policy_stream = format!("marketplace.offer-policy-{policy}");
    let policy = Policy::fold(&history(handler, &policy_stream).await?)?;
    let Some(selection) = policy.admits(&offer)? else {
        return Ok(false);
    };
    // The page was read by Product, and an offer never changes its own.
    if offer.id != id
        || Some(&offer.catalog_item) != page.work.catalog_item.as_ref()
        || Some(&offer.product) != page.work.product.as_ref()
    {
        return Err(Error::State);
    }
    let price = page.price.get().ok_or(Error::State)?.as_ref();
    let events = decide(&offer, &policy, selection, &operation, price, &now()?)?;
    let write = Write {
        stream,
        length: facts.len(),
        events,
    };
    if !handler.append_as_system(vec![write]).await? {
        return Ok(false);
    }
    // Locked after the offer, in the order the incumbent's store locks streams.
    unmoved(handler, &policy_stream, policy.version).await?;
    unmoved(handler, &work_stream(&page.id), page.claim).await?;
    Ok(true)
}

/// Locks a stream this transaction read but does not write, and fails if it has
/// moved since.
async fn unmoved(handler: &Handler<'_>, stream: &str, version: i64) -> Result<(), Error> {
    let statement = handler.prepare(HEAD).await?;
    let rows = handler.query(&statement, &[&stream]).await?;
    let head: Option<i64> = rows
        .first()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .transpose()?;
    if head == Some(version) {
        Ok(())
    } else {
        Err(Error::Database)
    }
}

async fn progress(
    handler: &mut Handler<'_>,
    page: &Page,
    offers: &[String],
    complete: bool,
) -> Result<bool, Error> {
    let payload = page.work.progressed(page.claim, offers, complete, &now()?);
    handler
        .append_as_system(vec![Write {
            stream: work_stream(&page.id),
            length: usize::try_from(page.claim).map_err(|_| Error::State)?,
            events: vec![(PROGRESSED, payload)],
        }])
        .await
}

/// Public so the host's registry reads its schedule.
pub struct ManagedOfferRecovery;
impl Job for ManagedOfferRecovery {
    const SCHEDULE: Schedule = schedule("marketplace.managed-offer-recovery");
    /// The next page.
    type Item = ();

    async fn due(&self, _handler: &mut Handler<'_>) -> Result<Vec<()>, Error> {
        Ok(vec![()])
    }

    async fn run(&self, handler: &mut Handler<'_>, (): &()) -> Result<bool, Error> {
        let statement = handler.prepare(BEGIN_RECOVERY).await?;
        handler.execute(&statement, &[]).await?;
        let statement = handler.prepare(CURSOR).await?;
        let cursor = handler.query(&statement, &[]).await?;
        let cursor = cursor.first().ok_or(Error::State)?;
        let after: String = cursor.try_get(0).map_err(|_| Error::State)?;
        let generation: i64 = cursor.try_get(1).map_err(|_| Error::State)?;
        let waiting: Vec<String> = cursor.try_get(2).map_err(|_| Error::State)?;
        // The streams say whether the last page's work is done, even while the
        // work projection is behind or being rebuilt.
        for id in &waiting {
            let last = latest(handler, &work_stream(id), 1).await?;
            if last.is_none_or(|(_, work)| work["status"] != "completed") {
                return Ok(false);
            }
        }
        let statement = handler.prepare(MANAGED).await?;
        let page = handler.query(&statement, &[&after]).await?;
        let mut last = String::new();
        let mut products: Vec<(String, String)> = Vec::new();
        for row in &page {
            last = row.try_get(0).map_err(|_| Error::State)?;
            let product = (
                row.try_get(1).map_err(|_| Error::State)?,
                row.try_get(2).map_err(|_| Error::State)?,
            );
            if !products.contains(&product) {
                products.push(product);
            }
        }
        let mut work = Vec::with_capacity(products.len());
        for (catalog_item, product) in products {
            work.push(request(handler, catalog_item, product, generation).await?);
        }
        let turned = i64::from(page.is_empty());
        let statement = handler.prepare(ADVANCE).await?;
        let advanced = handler
            .execute(&statement, &[&last, &after, &generation, &turned, &work])
            .await?;
        if advanced == 1 {
            Ok(true)
        } else {
            Err(Error::State)
        }
    }
}

/// The work already waiting on a Product, or new work for this generation.
async fn request(
    handler: &mut Handler<'_>,
    catalog_item: String,
    product: String,
    generation: i64,
) -> Result<String, Error> {
    let statement = handler.prepare(PENDING).await?;
    let pending = handler
        .query(&statement, &[&catalog_item, &product])
        .await?;
    if let Some(row) = pending.first() {
        return row.try_get(0).map_err(|_| Error::State);
    }
    let request = Request::new(catalog_item, product, &format!("recovery_{generation}"));
    // Work this generation asked for before is not asked for again.
    if latest(handler, &request.stream(), 1).await?.is_none() {
        handler
            .append_as_system(vec![Write {
                stream: request.stream(),
                length: 0,
                events: vec![(REQUESTED, request.payload_of("recovery", &now()?))],
            }])
            .await?;
    }
    Ok(request.work)
}

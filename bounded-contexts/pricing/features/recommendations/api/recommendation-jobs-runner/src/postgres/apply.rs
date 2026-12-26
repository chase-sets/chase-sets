//! An `apply` job: what Marketplace decides of each recommendation, and then what
//! the recommendation's own stream and the job say of it.
use super::{CHUNK, Whole, column, folded, milliseconds, progress};
use crate::{
    apply::{Chosen, Command, End, Outcome, Request, Settled, Step, Told, plan},
    recommendation::{Refused, stream},
};
use chase_sets_marketplace_listing_command_runner::{
    Listed,
    postgres::{Prices, create},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Decided, now},
    lane::{Claim, Ended, Halt, Held},
};
use serde_json::Value;
use tokio_postgres::Row;

/// `JOB_STOPPED` of an apply.
pub(super) const STOPPED: &str =
    "We couldn't finish applying these. Check the list, then apply the rest again.";

/// The recommendations a seller chose, as `listAccountRecommendationsByIds` finds
/// them, and the place each has among them. Its feed has one row for each page.
/// What it says of them beside this comes from their streams.
const CHOSEN: &str = "SELECT
       array_position($2::text[], page.recommendation_id) - 1,
       page.recommendation_id,
       page.action_type,
       page.listing_id,
       COALESCE(listing.price_currency_code, '') <> '',
       page.status IN ('applied', 'dismissed')
     FROM pricing_recommendation_pages AS page
     LEFT JOIN pricing_market_listing_inputs AS listing ON listing.listing_id = page.listing_id
     WHERE page.seller_account_id = $1
       AND page.recommendation_id = ANY($2::text[])
     ORDER BY page.updated_at DESC, page.recommendation_id DESC";

/// `applyRecommendations`, as far as one slice comes with it. Marketplace is asked
/// for one recommendation after another until the slice is spent. Each of them is
/// then told what became of it, the first alone: what ends the slice then does not
/// undo it.
pub(super) async fn apply(claim: &mut Claim<'_, '_>, job: &Whole<'_>) -> Result<Ended, Halt> {
    let record = job.record;
    let mut told = Told::saved(&record.progress);
    let request = Request {
        approved: approved(&record.payload),
        started: milliseconds(record.started_at.as_deref())?,
        created: milliseconds(Some(&record.created_at))?,
        attempt: record.attempt,
    };
    let (steps, settled) = claim
        .on(async |held: &mut Held<'_, '_>| {
            let rows = chosen(held, job).await?;
            let names = rows.iter().map(|row| stream(&row.recommendation));
            let streams = folded(held, names.collect(), true).await?;
            Ok(plan(&rows, &streams, &request, &told))
        })
        .await?;
    let telling = Telling {
        job,
        settled,
        total: told.completed() + steps.len(),
    };
    let (mut ends, stopped) = decide(claim, job, &steps).await?;
    let mut at = 0;
    let (mut size, mut next) = (1, CHUNK);
    loop {
        let until = ends.len().min(at + size);
        if let Some(halt) = &stopped
            && at == until
        {
            return Err(halt.clone());
        }
        let decided: Vec<_> = steps[at..until].iter().zip(&ends[at..until]).collect();
        let last = stopped.is_none() && until == ends.len();
        let saves = until - at == size || !last;
        let done = claim
            .on(async |held: &mut Held<'_, '_>| {
                telling.tell(held, &decided, &told, saves, last).await
            })
            .await;
        match done {
            Ok((_, Some(ended))) => return Ok(ended),
            Ok((now, None)) => (at, told, size) = (until, now, next),
            // The database refuses one of them for good. They are told one at a time
            // until it is found, and that one stays as it is.
            Err(Halt::Error(Error::Handler | Error::State)) if until - at > 1 => {
                (size, next) = (1, 1);
            }
            Err(Halt::Error(Error::Handler | Error::State))
                if until > at && ends[at] != End::Unconfirmed =>
            {
                ends[at] = End::Unconfirmed;
                next = CHUNK;
            }
            Err(halt) => return Err(halt),
        }
    }
}

/// `approvedPrices` by recommendation, the last for one that has several.
fn approved(payload: &Value) -> std::collections::HashMap<String, Value> {
    let prices = payload["approvedPrices"].as_array().into_iter().flatten();
    let named = |price: &Value| Some((price["recommendationId"].as_str()?.into(), price.clone()));
    prices.filter_map(named).collect()
}

/// The recommendations the job names, in the order of their seller's feed.
async fn chosen(handler: &Handler<'_>, job: &Whole<'_>) -> Result<Vec<Chosen>, Error> {
    let statement = handler.prepare(CHOSEN).await?;
    let rows = handler
        .query(&statement, &[&job.seller, &job.asked])
        .await?;
    let read = |row: &Row| {
        let place: i32 = column(row, 0)?;
        Ok(Chosen {
            place: place.try_into().map_err(|_| Error::Database)?,
            recommendation: column(row, 1)?,
            action: column(row, 2)?,
            listing: column(row, 3)?,
            priced: column(row, 4)?,
            settled: column(row, 5)?,
        })
    };
    rows.iter().map(read).collect()
}

/// What becomes of the steps until the slice is spent, and why it stopped before
/// the last of them.
async fn decide(
    claim: &mut Claim<'_, '_>,
    job: &Whole<'_>,
    steps: &[Step],
) -> Result<(Vec<End>, Option<Halt>), Halt> {
    let mut ends = Vec::with_capacity(steps.len());
    let mut prices = None;
    for step in steps {
        // Every slice comes one further, even one that is spent already.
        let spent = if ends.is_empty() {
            Ok(())
        } else {
            claim.check()
        };
        let asked = match spent {
            Ok(()) => ask(claim, job, step, &mut prices).await,
            Err(halt) => Err(halt),
        };
        match asked {
            Ok(end) => ends.push(end),
            // Nothing more may be written for this claim or in this pass.
            Err(halt @ (Halt::Lost | Halt::Error(Error::Drain | Error::Lease))) => {
                return Err(halt);
            }
            Err(halt) => return Ok((ends, Some(halt))),
        }
    }
    Ok((ends, None))
}

/// What becomes of one step. The first price reads the seller's terms for all.
async fn ask(
    claim: &mut Claim<'_, '_>,
    job: &Whole<'_>,
    step: &Step,
    prices: &mut Option<Prices>,
) -> Result<End, Halt> {
    let ask = match &step.ask {
        Ok(ask) => ask,
        Err(end) => return Ok(end.clone()),
    };
    let key = ask
        .command
        .key(job.seller, &job.record.id, &step.recommendation);
    let judge = |listed: Option<&Listed>| ask.judge(listed);
    let sent = match &ask.command {
        Command::Create(asked) => create(claim, job.seller, &key, asked, judge).await?,
        Command::Price(price) => {
            let prices = match prices {
                Some(prices) => prices,
                None => prices.insert(Prices::open(claim, job.seller).await?),
            };
            prices.update(claim, &key, price, judge).await?
        }
    };
    Ok(ask.end(sent))
}

/// What the transactions that tell recommendations what became of them share.
struct Telling<'a> {
    job: &'a Whole<'a>,
    settled: Settled,
    /// How many the job has told and has left.
    total: usize,
}

impl Telling<'_> {
    /// Marks each recommendation with what became of it, in one transaction with
    /// what the job then says: how far it has come, or with the `last` that it ended.
    /// One whose stream takes no mark stays as it is.
    async fn tell(
        &self,
        held: &mut Held<'_, '_>,
        decided: &[(&Step, &End)],
        told: &Told,
        saves: bool,
        last: bool,
    ) -> Result<(Told, Option<Ended>), Halt> {
        let (job, mut told) = (self.job, told.clone());
        let marked = decided.iter().filter(|(_, end)| **end != End::Unconfirmed);
        let names = marked.map(|(step, _)| stream(&step.recommendation));
        let streams = folded(held, names.collect(), false).await?;
        for (step, end) in decided {
            let name = stream(&step.recommendation);
            let marked = match streams.get(&name) {
                Some(Some(own)) => step.mark(&own.recommendation, end, &now()?),
                _ => Err(Refused),
            };
            let (end, event) = marked.unwrap_or((End::Unconfirmed, None));
            if let (Some(Some(own)), Some((kind, payload))) = (streams.get(&name), event) {
                let event = [Decided { kind, payload }];
                held.append(&job.context, &name, own.version, &event)
                    .await?;
            }
            told.add(step.place, end);
        }
        let outcome = Outcome::of(self.settled, &told, &job.asked);
        if saves {
            let (completed, message) = (told.completed(), "Applying recommendations.");
            let come = told.save(progress("processing", completed, self.total, message));
            held.save(&come, Some(&outcome.result())).await?;
        }
        if !last {
            return Ok((told, None));
        }
        let (message, result) = (outcome.message(), outcome.whole());
        let ended = job.complete(held, &message, &result).await?;
        Ok((told, Some(ended)))
    }
}

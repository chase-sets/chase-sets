//! `applyBulkListingPriceUpdates` with a batch: several prices in one transaction,
//! with the record of what became of each.
use super::{Prices, Stream, again, context, update};
use crate::{
    Decision, Key, Price,
    attempt::Attempt,
    batch::{Batch, MOST, RECORDED, Recorded, Vector},
    price,
};
use chase_sets_marketplace_inventory_supply_runner::{listing, postgres::column};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Decided, now},
    lane::{Claim, Halt},
};
use serde_json::Value;

const POLICY: &str = "marketplace.listing-bulk-price-update";
/// `MARKETPLACE_LISTING_BULK_PRICE_UPDATE_LAUNCH_POLICY_VALUE.chunkSize`.
const SIZE: usize = 50;

/// One more than a batch may have, by which it is known to have too many.
const HISTORY: &str = "SELECT stream_version, event_type, for_account_id, payload, metadata
     FROM event_store_events
     WHERE stream_id = $1
     ORDER BY stream_version
     LIMIT $2";

/// `attemptTargetId`: of a listing whose id no attempt can name.
const UNNAMED: &str = "This ID is invalid. Check it and try again.";

/// A price and the key it is known by.
pub type Target = (Key, Price);

/// `chunkSize`: how many prices Marketplace takes in one transaction, which is how
/// many a job passes to `Prices::batch` at a time. `Error::Handler` for a policy that
/// cannot be read.
pub async fn size(claim: &mut Claim<'_, '_>) -> Result<usize, Halt> {
    let policy = again(claim, async |handler: &mut Handler<'_>| {
        handler.active_policy(POLICY, &now()?).await
    })
    .await?;
    let Some(policy) = policy else {
        return Ok(SIZE);
    };
    let dial = |name: &str, least: i64, most: i64| {
        let count = whole(&policy[name]);
        count.filter(|count| (least..=most).contains(count))
    };
    let size = dial("chunkSize", 1, 500).filter(|_| dial("yieldIntervalMs", 0, 60_000).is_some());
    let size = size.and_then(|size| usize::try_from(size).ok());
    Ok(size.ok_or(Error::Handler)?)
}

/// A whole number an operator wrote, as a number or as its digits.
fn whole(value: &Value) -> Option<i64> {
    match value {
        Value::String(text) => text.trim().parse().ok(),
        value => {
            let number = value.as_f64()?;
            (number.fract() == 0.0 && number.abs() < 1e15).then_some(number as i64)
        }
    }
}

impl Prices {
    /// Gives listings their prices, each at most once for its key, and returns what
    /// became of them in their order. No two are for the same listing.
    ///
    /// A listing whose id is of another form is refused, and not recorded. What the
    /// batch `id` recorded of any other answers for it, unless that is `Unknown`. The
    /// rest are decided and recorded in one transaction. Where the
    /// database refuses one of them for good, each gets a transaction of its own, and
    /// that one is recorded as unknown.
    pub async fn batch(
        &self,
        claim: &mut Claim<'_, '_>,
        id: &Key,
        targets: &[Target],
    ) -> Result<Vec<Decision>, Halt> {
        let batch = Batch::new(&self.seller, id);
        match self.record(claim, &batch, targets, true).await {
            Err(Halt::Error(Error::Handler | Error::State)) => {}
            done => return done,
        }
        let mut decisions = Vec::with_capacity(targets.len());
        for target in targets.chunks(1) {
            for drives in [true, false] {
                match self.record(claim, &batch, target, drives).await {
                    Err(Halt::Error(Error::Handler | Error::State)) if drives => continue,
                    Err(Halt::Error(Error::Handler | Error::State)) => {
                        decisions.push(Decision::Unknown);
                    }
                    done => decisions.extend(done?),
                }
                break;
            }
        }
        Ok(decisions)
    }

    /// One transaction of the batch. One that does not drive its targets records those
    /// that are not decided as unknown.
    async fn record(
        &self,
        claim: &mut Claim<'_, '_>,
        batch: &Batch,
        targets: &[Target],
        drives: bool,
    ) -> Result<Vec<Decision>, Halt> {
        let asked = targets.iter().map(|(key, price)| {
            let quoted = price::quoted(&self.terms, &price.amount, &self.at);
            (price, Attempt::price(&self.seller, key, price), quoted)
        });
        let asked: Vec<_> = asked.collect();
        let name = batch.stream();
        again(claim, async |handler: &mut Handler<'_>| {
            let Some(vector) = recorded(handler, batch, &name).await? else {
                let unread = |(_, attempt, _): &(_, Option<_>, _)| match attempt {
                    Some(_) => Decision::Unknown,
                    None => Decision::refused(UNNAMED),
                };
                return Ok(asked.iter().map(unread).collect());
            };
            let mut decisions = Vec::with_capacity(targets.len());
            let mut entries = Vec::new();
            for (price, attempt, quoted) in &asked {
                let Some(attempt) = attempt else {
                    decisions.push(Decision::refused(UNNAMED));
                    continue;
                };
                if let Some(decision) = vector.decided(&price.listing, attempt) {
                    decisions.push(decision);
                    continue;
                }
                let decision = if drives {
                    let id = format!("{}{}", listing::STREAM, price.listing);
                    let history = handler.target_stream(&id).await?;
                    let stream = Stream { id, history };
                    update(handler, &self.seller, &stream, attempt, price, quoted).await?
                } else {
                    Decision::Unknown
                };
                entries.extend(vector.entry(&price.listing, attempt, &decision));
                decisions.push(decision);
            }
            let fact = |payload| Decided {
                kind: RECORDED,
                payload,
            };
            let facts: Vec<_> = batch.facts(&entries).into_iter().map(fact).collect();
            let context = context(&self.seller);
            handler
                .append_with(&context, &name, vector.version, &Batch::metadata(), &facts)
                .await?;
            Ok(decisions)
        })
        .await
    }
}

/// What the batch has recorded, or `None` for a history that cannot be read.
async fn recorded(
    handler: &Handler<'_>,
    batch: &Batch,
    stream: &str,
) -> Result<Option<Vector>, Error> {
    let statement = handler.prepare(HISTORY).await?;
    let most = MOST as i64 + 1;
    let rows = handler.query(&statement, &[&stream, &most]).await?;
    let mut history = Vec::with_capacity(rows.len());
    for row in &rows {
        history.push(Recorded {
            version: column(row, 0)?,
            kind: column(row, 1)?,
            account: column(row, 2)?,
            payload: column(row, 3)?,
            metadata: column(row, 4)?,
        });
    }
    Ok(batch.read(&history))
}

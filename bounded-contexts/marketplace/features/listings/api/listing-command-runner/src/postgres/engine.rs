//! The repricing engine's commands, each in a transaction of its own.
use super::{Fault, Prices, Stream, again, context, receipt, stamp, version};
use crate::{
    Decision, Key,
    attempt::Attempt,
    create,
    engine::{self, Planned, Reprice, Repriced},
    price,
    stock::{FULL, INCOMPLETE, follows},
};
use chase_sets_marketplace_inventory_supply_runner::{
    listing::{self, Listing, Status},
    postgres::{Shelf, evidence, published, refreshed, refreshed_once},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Append, Context, Decided, now},
    lane::{Claim, Halt},
};

const WITHDRAWN: &str = "Withdrawn listings cannot refresh evidence requirements.";
const ACTIVE: &str = "Listing is already active.";

impl Prices {
    /// Gives a listing the price a repricing round planned, unless an earlier send of
    /// `key` did.
    pub async fn reprice(
        &self,
        claim: &mut Claim<'_, '_>,
        key: &Key,
        asked: &Reprice,
    ) -> Result<Repriced, Halt> {
        let attempt = Attempt::reprice(&self.seller, key, &asked.price);
        let quoted = price::quote(&self.terms, 1, &asked.price.amount, &self.at).map(|_| ());
        let done = again(claim, async |handler: &mut Handler<'_>| {
            let Some(attempt) = &attempt else {
                return Ok(Repriced::from(Decision::Unknown));
            };
            let stream = stream(handler, &asked.price.listing).await?;
            match reprice(handler, &self.seller, &stream, attempt, asked, &quoted).await {
                Ok(repriced) => Ok(repriced),
                Err(fault) => decided(fault).map(Repriced::from),
            }
        });
        match done.await {
            Err(Halt::Error(Error::Handler | Error::State)) => Ok(Decision::Unknown.into()),
            done => done,
        }
    }
}

/// `pauseListing` for `engine::MISSING`.
pub async fn pause(
    claim: &mut Claim<'_, '_>,
    seller: &str,
    key: &Key,
    listing: &str,
    planned: &Planned,
) -> Result<Decision, Halt> {
    let attempt = Attempt::pause(seller, key, listing);
    send(claim, listing, attempt, async |handler, stream, attempt| {
        let found = owned(stream, seller, listing)?;
        if !planned.stands(&found) {
            return Err(moved());
        }
        let payload = engine::pause(&found, engine::MISSING)?;
        let kind = listing::PAUSED;
        let paused = payload.map(|payload| Decided { kind, payload });
        Ok(change(handler, seller, stream, attempt, paused).await?)
    })
    .await
}

/// `publishListing` for a listing the engine had paused, at the version `standing`
/// (see `Repriced`). Once the policy has judged its evidence, the listing records
/// what that asks for, whether or not it goes on sale, unless it is on record.
pub async fn publish(
    claim: &mut Claim<'_, '_>,
    seller: &str,
    key: &Key,
    listing: &str,
    standing: Option<i64>,
) -> Result<Decision, Halt> {
    let attempt = Attempt::publish(seller, key, listing);
    send(claim, listing, attempt, async |handler, stream, attempt| {
        let found = owned(stream, seller, listing)?;
        let (context, sale) = (context(seller), Sale::Planned(standing));
        offer(handler, &context, &found, stream, attempt, sale).await
    })
    .await
}

/// Does `work` for a listing, unless an earlier send of `attempt` did.
async fn send(
    claim: &mut Claim<'_, '_>,
    listing: &str,
    attempt: Option<Attempt>,
    work: impl AsyncFn(&mut Handler<'_>, &Stream, &Attempt) -> Result<Decision, Fault>,
) -> Result<Decision, Halt> {
    let Some(attempt) = attempt else {
        return Ok(Decision::Unknown);
    };
    let done = again(claim, async |handler: &mut Handler<'_>| {
        let stream = stream(handler, listing).await?;
        if let Some(done) = receipt(handler, &stream, &attempt).await? {
            return Ok(done);
        }
        work(handler, &stream, &attempt).await.or_else(decided)
    });
    match done.await {
        Err(Halt::Error(Error::Handler | Error::State)) => Ok(Decision::Unknown),
        done => done,
    }
}

fn decided(fault: Fault) -> Result<Decision, Error> {
    match fault {
        Fault::Decided(decision) => Ok(decision),
        Fault::Failed(error) => Err(error),
    }
}

fn moved() -> Fault {
    Decision::Conflict(engine::MOVED.into()).into()
}

pub(super) async fn stream(handler: &Handler<'_>, listing: &str) -> Result<Stream, Error> {
    let id = format!("{}{listing}", listing::STREAM);
    let history = handler.target_stream(&id).await?;
    Ok(Stream { id, history })
}

pub(super) fn owned(stream: &Stream, seller: &str, listing: &str) -> Result<Listing, Decision> {
    let owned = price::owned(&stream.history, listing, seller)?;
    let owned = owned.ok_or_else(|| Decision::refused(price::NOT_FOUND))?;
    Ok(owned.1)
}

/// Writes the one event of a command, or nothing.
async fn change(
    handler: &mut Handler<'_>,
    seller: &str,
    stream: &Stream,
    attempt: &Attempt,
    event: Option<Decided>,
) -> Result<Decision, Error> {
    let loaded = version(&stream.history);
    let Some(event) = event else {
        return Ok(Decision::Succeeded {
            version: loaded,
            no_op: true,
        });
    };
    let (context, stamp) = (context(seller), stamp(attempt));
    handler
        .append_attempt(&context, &stream.id, loaded, &stamp, &[event])
        .await?;
    Ok(Decision::Succeeded {
        version: loaded + 1,
        no_op: false,
    })
}

async fn reprice(
    handler: &mut Handler<'_>,
    seller: &str,
    stream: &Stream,
    attempt: &Attempt,
    asked: &Reprice,
    quoted: &Result<(), Decision>,
) -> Result<Repriced, Fault> {
    if let Some(done) = receipt(handler, stream, attempt).await? {
        return Ok(done.into());
    }
    let (payload, stands) = engine::reprice(&stream.history, seller, asked, quoted.clone())?;
    let kind = price::UPDATED;
    let updated = payload.map(|payload| Decided { kind, payload });
    let repriced = Repriced::from(change(handler, seller, stream, attempt, updated).await?);
    Ok(Repriced {
        standing: repriced.standing.filter(|_| stands),
        ..repriced
    })
}

/// What puts a listing on sale.
pub(super) enum Sale {
    /// A round, for a listing it had paused, at the version it left it at.
    Planned(Option<i64>),
    /// The job of unlisted stock, for the draft it made.
    Stock,
}

pub(super) async fn offer(
    handler: &mut Handler<'_>,
    context: &Context,
    listing: &Listing,
    stream: &Stream,
    attempt: &Attempt,
    sale: Sale,
) -> Result<Decision, Fault> {
    let price = engine::offered(listing)?;
    let at = now()?;
    let evidence = evidence(handler, listing, &stream.history, price, &at).await?;
    let evidence = evidence.ok_or(Decision::Unknown)?;
    let loaded = version(&stream.history);
    if let Sale::Planned(standing) = sale
        && standing != Some(loaded)
    {
        return Err(moved());
    }
    if listing.status == Status::Withdrawn {
        return Err(Decision::refused(WITHDRAWN).into());
    }
    if listing.status == Status::Draft && matches!(sale, Sale::Planned(_)) {
        // No round plans for one.
        return Err(Decision::Unknown.into());
    }
    let refreshed = match sale {
        Sale::Planned(_) => refreshed_once(&stream.history, evidence.requirements),
        Sale::Stock => Some(refreshed(evidence.requirements)),
    };
    // A draft that follows its item's stock goes on sale with whatever is left of it, as
    // a paused listing does. All that any other draft offers has to be there.
    let whole = listing.status == Status::Draft && !follows(&stream.history);
    let shelf = match evidence.ready {
        true => shelf(handler, listing, whole).await?,
        false => Err(INCOMPLETE),
    };
    let shelf = match shelf {
        Ok(shelf) => shelf,
        Err(words) => {
            if let Some(refreshed) = refreshed {
                handler
                    .append(context, &stream.id, loaded, &[refreshed])
                    .await?;
            }
            return Ok(Decision::refused(words));
        }
    };
    // The refresh is no part of the attempt.
    let first = usize::from(refreshed.is_some());
    let mut events: Vec<_> = refreshed.into_iter().collect();
    events.push(published(listing, &at));
    let writes = [
        Append {
            stream: &shelf.stream,
            loaded: shelf.version,
            events: &shelf.registration(listing),
        },
        Append {
            stream: &stream.id,
            loaded,
            events: &events,
        },
    ];
    handler
        .append_all_attempt(context, &stamp(attempt), (&stream.id, first), &writes)
        .await?;
    Ok(Decision::Succeeded {
        version: loaded + events.len() as i64,
        no_op: false,
    })
}

/// The listings of the item `listing` offers, which have room for it, for the `whole` of
/// it where that is asked, or why it cannot go on sale beside them.
async fn shelf(
    handler: &Handler<'_>,
    listing: &Listing,
    whole: bool,
) -> Result<Result<Shelf, &'static str>, Error> {
    let shelf = Shelf::load(handler, &listing.item).await?;
    Ok(match shelf {
        None => Err(create::NO_ITEM),
        Some(_) if listing.status == Status::Active => Err(ACTIVE),
        Some(shelf) if !shelf.takes(listing) => Err(FULL),
        Some(shelf) if whole && shelf.left() < listing.cap => Err(FULL),
        Some(shelf) => Ok(shelf),
    })
}

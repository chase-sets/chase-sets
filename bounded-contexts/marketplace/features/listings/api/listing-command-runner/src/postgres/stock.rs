//! Unlisted stock, listed and put on sale in the caller's transactions of
//! Marketplace's database.
use super::{Fault, Prepared, prepare, receipt, stamp, version};
use crate::{
    Creation, Decision, Key, Outcome, Stock,
    attempt::{Attempt, listing_id},
    create, engine, outside,
    postgres::engine::{Sale, offer, owned, stream},
    price,
    stock::{EMPTY, LISTED, TAKEN},
};
pub use chase_sets_marketplace_inventory_draft_consumer_runner::postgres::IDENTITY;
use chase_sets_marketplace_inventory_supply_runner::{listing::Status, postgres::Shelf};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Context, Decided},
};

/// `createListingForUnlistedStock`: a draft of an item that no listing offers, at the
/// attempt's own id (`attempt::listing_id`). It follows the item's stock and begins with
/// all of it. The events are `context`'s, which acts for the seller.
pub async fn create(
    handler: &mut Handler<'_>,
    context: &Context,
    seller: &str,
    key: &Key,
    asked: &Stock,
) -> Result<Outcome, Error> {
    ended(list(handler, context, seller, key, asked).await)
}

/// `publishItem`: puts the draft on sale. One that went on sale already is done,
/// also where its seller has paused it since. Channels is asked whether the item may still
/// sell elsewhere, and while it cannot say, nothing goes on sale.
pub async fn publish(
    handler: &mut Handler<'_>,
    context: &Context,
    seller: &str,
    key: &Key,
    listing: &str,
) -> Result<Outcome, Error> {
    ended(sell(handler, context, seller, key, listing).await)
}

fn ended(done: Result<Outcome, Fault>) -> Result<Outcome, Error> {
    match done {
        Ok(outcome) => Ok(outcome),
        Err(Fault::Decided(decision)) => Ok(decision.into()),
        Err(Fault::Failed(error)) => Err(error),
    }
}

async fn list(
    handler: &mut Handler<'_>,
    context: &Context,
    seller: &str,
    key: &Key,
    asked: &Stock,
) -> Result<Outcome, Fault> {
    let attempt = Attempt::stock(seller, key, asked).ok_or(Decision::Unknown)?;
    let listing = listing_id(seller, key);
    let stream = stream(handler, &listing).await?;
    if let Some(done) = receipt(handler, &stream, &attempt).await? {
        return Ok(done.into());
    }
    if !stream.history.is_empty() {
        return Ok(TAKEN);
    }
    // The fee of one unit says whether there is one. How many there are comes later.
    let asked = Creation {
        listing,
        item: asked.item.clone(),
        amount: asked.amount.clone(),
        currency: asked.currency.clone(),
        cap: 1,
    };
    let Prepared {
        supply,
        described,
        terms,
        resolved,
        evidence,
        ..
    } = prepare(handler, seller, &asked, true).await?;
    let shelf = Shelf::load(handler, &asked.item).await?;
    let shelf = shelf.ok_or_else(|| Decision::refused(create::NO_ITEM))?;
    // Another send of this attempt made it since its stream was read. It is decided again.
    if shelf.holds(&asked.listing) {
        return Err(Error::Database.into());
    }
    if shelf.listed() {
        return Ok(LISTED);
    }
    if shelf.left() < 1 {
        return Ok(EMPTY);
    }
    let asked = Creation {
        cap: shelf.left(),
        ..asked
    };
    let lock = price::quote(&terms, asked.cap, &asked.amount, &resolved)?;
    let mut payload = create::created(&asked, seller, &supply, &described, &lock, &evidence)?;
    payload["followsStock"] = true.into();

    let registered = shelf.registered(&asked.listing);
    let registered: Vec<_> = registered.into_iter().collect();
    handler
        .append(context, &shelf.stream, shelf.version, &registered)
        .await?;
    let kind = create::CREATED;
    let created = [Decided { kind, payload }];
    let loaded = version(&stream.history);
    handler
        .append_attempt(context, &stream.id, loaded, &stamp(&attempt), &created)
        .await?;
    Ok(Outcome::Done)
}

async fn sell(
    handler: &mut Handler<'_>,
    context: &Context,
    seller: &str,
    key: &Key,
    listing: &str,
) -> Result<Outcome, Fault> {
    let attempt = Attempt::publish(seller, key, listing).ok_or(Decision::Unknown)?;
    let stream = stream(handler, listing).await?;
    let found = owned(&stream, seller, listing)?;
    if matches!(found.status, Status::Active | Status::Paused) {
        return Ok(Outcome::Done);
    }
    if let Some(done) = receipt(handler, &stream, &attempt).await? {
        return Ok(done.into());
    }
    engine::offers(&found)?;
    if elsewhere(handler, seller, &found.item).await? {
        return Err(Decision::refused(outside::ELSEWHERE).into());
    }
    let offered = offer(handler, context, &found, &stream, &attempt, Sale::Stock).await?;
    Ok(offered.into())
}

/// `isListedElsewhere`.
async fn elsewhere(handler: &Handler<'_>, seller: &str, item: &str) -> Result<bool, Error> {
    let found = handler
        .read_context(outside::CONTEXT, async |channels| {
            channels.rows(outside::LISTED, &[&seller, &item]).await
        })
        .await?;
    Ok(!found.is_empty())
}

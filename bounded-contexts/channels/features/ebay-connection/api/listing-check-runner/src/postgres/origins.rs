//! Which eBay listing a card in stock was added from, and whether it may still sell there.
use crate::origins::Reading;
use chase_sets_channels_ebay::card_origins::{ADDED, DAY, FOUND, LAG, LATEST, TO_ADD};
use chase_sets_projection_runner::postgres::{Error, Handler};
use chrono::{DateTime, Utc};

/// Keeps what a finished check read, in the transaction that finishes it. It comes after every
/// change of order reads and sale links, the order in which orders are saved.
pub(crate) async fn found(
    handler: &Handler<'_>,
    account: &str,
    binding: &str,
    reading: Option<&Reading>,
    started: DateTime<Utc>,
) -> Result<(), Error> {
    handler.run(ADDED, &[&account]).await?;
    read(handler, binding, reading, started).await
}

/// Keeps one complete reading of a seller's listings, unless one that began later is kept already.
pub async fn read(
    handler: &Handler<'_>,
    binding: &str,
    reading: Option<&Reading>,
    started: DateTime<Utc>,
) -> Result<(), Error> {
    let Some(Reading { live, unclear }) = reading else {
        return Ok(());
    };
    if handler
        .rows(LATEST, &[&binding, &started, &DAY])
        .await?
        .is_empty()
    {
        return Ok(());
    }
    handler
        .run(FOUND, &[&binding, live, unclear, &started, &LAG])
        .await?;
    Ok(())
}

/// Notes which listing a card comes from before it is added, so it is never in stock without this.
/// False when the connection has ended (`rememberCardToAdd`).
pub async fn to_add(
    handler: &Handler<'_>,
    [account, connection, item, listing]: [&str; 4],
) -> Result<bool, Error> {
    let noted = handler
        .rows(TO_ADD, &[&account, &connection, &item, &listing])
        .await?;
    Ok(!noted.is_empty())
}

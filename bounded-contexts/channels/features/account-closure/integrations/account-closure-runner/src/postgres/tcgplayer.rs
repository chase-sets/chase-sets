//! `createTcgplayerAccountClosure`. The seller's extension loses its pairing and grant, so
//! it gets no more work and nothing it sends later is accepted. Nothing here contacts
//! TCGplayer.
use super::{AccountClosure, STARTING, broken, end, end_grants, remove};
use crate::tcgplayer::{By, CLEARED, CLOSE, CONNECTIONS, DELETES, UNREAD_ORDERS};
use chase_sets_channels_ebay::{
    disconnect::{LOCK_ACCOUNT, NAME_ACCOUNT},
    postgres::CHANNELS,
};
use chase_sets_projection_runner::{
    notes,
    postgres::{Error, Handler, steps::Steps},
};

const PROVIDER: &str = "tcgplayer";

/// A Connection of the account, and whether it has ended.
type Known = (String, bool);

async fn known(handler: &Handler<'_>, account: &str) -> Result<Vec<Known>, Error> {
    let rows = handler.rows(CONNECTIONS, &[&account]).await?;
    rows.iter()
        .map(|row| {
            let id = row.try_get(0).map_err(|_| Error::State)?;
            Ok((id, row.try_get(1).map_err(|_| Error::State)?))
        })
        .collect()
}

pub(super) async fn cleared(handler: &Handler<'_>, account: &str) -> Result<bool, Error> {
    let known = known(handler, account).await?;
    if known.iter().any(|(_, ended)| !ended) {
        return Ok(false);
    }
    let connections: Vec<String> = known.into_iter().map(|(id, _)| id).collect();
    let rows = handler.rows(&CLEARED, &[&account, &connections]).await?;
    let row = rows.first().ok_or(Error::State)?;
    row.try_get(0).map_err(|_| Error::State)
}

/// `closeTcgplayerSellerAccount`.
pub(super) async fn refuse(handler: &Handler<'_>, account: &str, at: &str) -> Result<(), Error> {
    handler.run(NAME_ACCOUNT, &[&account]).await?;
    let locked = handler.rows(LOCK_ACCOUNT, &[&account]).await?;
    if locked.is_empty() {
        return Err(Error::Handler);
    }
    handler.run(CLOSE, &[&account, &at]).await?;
    Ok(())
}

pub(super) async fn clear(
    steps: &mut Steps<'_>,
    account: &str,
    size: &AccountClosure,
) -> Result<(), Error> {
    let find = async |handler: &mut Handler<'_>| known(handler, account).await;
    let mut ended = Vec::new();
    let mut fault = None;
    for (connection, already) in steps.on(CHANNELS, find).await? {
        let gone = match already {
            true => Ok(()),
            false => disconnect(steps, account, &connection).await,
        };
        match gone.map_err(broken) {
            Ok(()) => ended.push(connection),
            Err(stop @ (Error::Lease | Error::Drain)) => return Err(stop),
            Err(error) => {
                fault.get_or_insert(error);
            }
        }
    }
    report_unread_orders(steps, &ended).await?;
    delete(steps, account, &ended, size).await?;
    fault.map_or(Ok(()), Err)
}

async fn disconnect(steps: &mut Steps<'_>, account: &str, connection: &str) -> Result<(), Error> {
    let connections = [connection.to_owned()];
    let paired = end_grants(steps, account, PROVIDER, &connections).await?;
    let work = async |handler: &mut Handler<'_>| {
        remove(handler, account, PROVIDER, connection, &paired).await
    };
    end(steps, &connections, work).await
}

async fn report_unread_orders(steps: &mut Steps<'_>, ended: &[String]) -> Result<(), Error> {
    let count = async |handler: &mut Handler<'_>| {
        let rows = handler.rows(UNREAD_ORDERS, &[&ended]).await?;
        rows.iter()
            .map(|row| {
                let connection: String = row.try_get(0).map_err(|_| Error::State)?;
                let orders: i32 = row.try_get(1).map_err(|_| Error::State)?;
                Ok((connection, orders))
            })
            .collect::<Result<Vec<_>, Error>>()
    };
    for (connection, orders) in steps.on(CHANNELS, count).await? {
        notes::warn(format_args!(
            "[channels] an account closure forgets unread TCGplayer orders connection={connection} orders={orders}"
        ));
    }
    Ok(())
}

/// Outside the Connections' locks and in short steps: a large shop has millions of
/// inventory rows. `Error::Database` when more is left than one closure deletes.
async fn delete(
    steps: &mut Steps<'_>,
    account: &str,
    ended: &[String],
    size: &AccountClosure,
) -> Result<(), Error> {
    let mut batches = 0;
    for (by, sql) in DELETES.iter() {
        loop {
            if batches == size.batches || steps.elapsed() >= STARTING {
                return Err(Error::Database);
            }
            batches += 1;
            let batch = async |handler: &mut Handler<'_>| match by {
                By::Account => handler.run(sql, &[&account, &size.batch_rows]).await,
                By::Connections => handler.run(sql, &[&ended, &size.batch_rows]).await,
            };
            let deleted = steps.on(CHANNELS, batch).await?;
            if i64::try_from(deleted) != Ok(size.batch_rows) {
                break;
            }
        }
    }
    Ok(())
}

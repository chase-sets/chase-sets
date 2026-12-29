//! `createEbayAccountClosure`.
use super::{end, end_grants, remove};
use chase_sets_channels_ebay::{PROVIDER, disconnect::forget_seller, postgres::CHANNELS};
use chase_sets_projection_runner::postgres::{Error, Handler, steps::Steps};

pub(crate) const CLEARED: &str = "SELECT EXISTS (SELECT 1 FROM channels_ebay_closed_accounts WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_oauth_attempts WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_seller_setup WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_setup_cycles WHERE account_id=$1 AND eligibility IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_listing_checks WHERE account_id=$1)
      AND NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings
        WHERE account_id=$1 AND (current_connection_id IS NOT NULL OR subject_fingerprint IS NOT NULL)) AS cleared";
/// Starting and finishing a connection at eBay take these two locks first too, in this
/// order.
pub(crate) const HOLD_ATTEMPTS: &str =
    "LOCK TABLE channels_ebay_oauth_attempts IN ROW EXCLUSIVE MODE";
pub(crate) const LOCK_ACCOUNT: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";
pub(crate) const MARK_CLOSED: &str =
    "INSERT INTO channels_ebay_closed_accounts (account_id) VALUES ($1) ON CONFLICT DO NOTHING";
pub(crate) const DROP_ATTEMPTS: &str =
    "DELETE FROM channels_ebay_oauth_attempts WHERE account_id=$1";
pub(crate) const BINDINGS: &str =
    "SELECT binding_id,current_connection_id FROM channels_ebay_seller_bindings
      WHERE account_id=$1 ORDER BY binding_id ";
pub(crate) const LOCKED_BINDINGS: &str =
    "SELECT binding_id,current_connection_id FROM channels_ebay_seller_bindings
      WHERE account_id=$1 ORDER BY binding_id FOR UPDATE";
pub(crate) const DROP_SETUP: &str = "DELETE FROM channels_ebay_seller_setup WHERE account_id=$1";
/// What the setup checks found names the seller's eBay policies and locations.
pub(crate) const FORGET_CHECKS: &str = "UPDATE channels_ebay_setup_cycles SET eligibility=NULL WHERE account_id=$1 AND eligibility IS NOT NULL";

/// `ebayAccountCleared`.
pub(super) async fn cleared(handler: &Handler<'_>, account: &str) -> Result<bool, Error> {
    let rows = handler.rows(CLEARED, &[&account]).await?;
    let row = rows.first().ok_or(Error::State)?;
    row.try_get(0).map_err(|_| Error::State)
}

/// A start that ran before this commits has its attempt removed here, and a later start
/// is refused. A callback takes the same account lock, so it either finished and is found
/// by `clear` or is refused.
pub(super) async fn refuse(handler: &Handler<'_>, account: &str) -> Result<(), Error> {
    handler.run(HOLD_ATTEMPTS, &[]).await?;
    let lock = format!("channels.ebay-account:{account}");
    handler.rows(LOCK_ACCOUNT, &[&lock]).await?;
    handler.run(MARK_CLOSED, &[&account]).await?;
    handler.run(DROP_ATTEMPTS, &[&account]).await?;
    Ok(())
}

/// A seller's binding and the Connection it has now.
type Binding = (String, Option<String>);

async fn bindings(
    handler: &Handler<'_>,
    sql: &'static str,
    account: &str,
) -> Result<Vec<Binding>, Error> {
    let rows = handler.rows(sql, &[&account]).await?;
    rows.iter()
        .map(|row| {
            let id = row.try_get(0).map_err(|_| Error::State)?;
            Ok((id, row.try_get(1).map_err(|_| Error::State)?))
        })
        .collect()
}

pub(super) async fn clear(steps: &mut Steps<'_>, account: &str) -> Result<(), Error> {
    let find = async |handler: &mut Handler<'_>| bindings(handler, BINDINGS, account).await;
    let found = steps.on(CHANNELS, find).await?;
    let connections: Vec<String> = found
        .into_iter()
        .filter_map(|(_, current)| current)
        .collect();
    let paired = end_grants(steps, account, PROVIDER, &connections).await?;
    let work = async |handler: &mut Handler<'_>| {
        for (binding, current) in bindings(handler, LOCKED_BINDINGS, account).await? {
            if let Some(connection) = current {
                // Only a process of an earlier release can still connect here. The next
                // pass covers its Connection.
                if !connections.contains(&connection) {
                    return Err(Error::Database);
                }
                remove(handler, account, PROVIDER, &connection, &paired).await?;
            }
            forget_seller(handler, &binding).await?;
        }
        handler.run(DROP_SETUP, &[&account]).await?;
        handler.run(FORGET_CHECKS, &[&account]).await?;
        Ok(())
    };
    end(steps, &connections, work).await
}

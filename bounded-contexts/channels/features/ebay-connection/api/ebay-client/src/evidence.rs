//! What a seller's connector told of the market, and how it is withdrawn when the Connection ends
//! (`withdrawSellerMarketEvidence` of the connector feed's `seller-market-evidence.ts`).
use chase_sets_projection_runner::postgres::{Error, Handler};

pub const NAME_ACCOUNT: &str = "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING";
pub const LOCK_ACCOUNT: &str = "SELECT (closed_at IS NOT NULL) AS closed FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 FOR UPDATE";
pub(crate) const DROP_REQUESTS: &str =
    "DELETE FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND account_id=$2";
pub(crate) const FORGET_SCANNED: &str = "UPDATE channel_order_history_scans SET seller=NULL
     WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2) AND seller IS NOT NULL";
pub(crate) const DROP_SELLER: &str = "DELETE FROM channel_tcgplayer_seller_bindings WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2)";
pub(crate) const DROP_SUBJECT: &str =
    "DELETE FROM channel_seller_market_evidence_subjects WHERE connection_id=$1 AND account_id=$2
       RETURNING subject::text AS subject";
pub(crate) const QUEUE_WITHDRAWAL: &str = "INSERT INTO channel_seller_market_evidence_pending_withdrawals (subject,reason) VALUES ($1::text::uuid,'disconnected')
     ON CONFLICT (subject) DO NOTHING";

/// Belongs in the transaction that ends the Connection. The event that tells of it is a job's, later.
pub async fn withdraw(handler: &Handler<'_>, account: &str, connection: &str) -> Result<(), Error> {
    handler.run(NAME_ACCOUNT, &[&account]).await?;
    handler.rows(LOCK_ACCOUNT, &[&account]).await?;
    handler.run(DROP_REQUESTS, &[&connection, &account]).await?;
    handler
        .run(FORGET_SCANNED, &[&account, &connection])
        .await?;
    handler.run(DROP_SELLER, &[&account, &connection]).await?;
    for row in handler.rows(DROP_SUBJECT, &[&connection, &account]).await? {
        let subject: String = row.try_get(0).map_err(|_| Error::State)?;
        handler.run(QUEUE_WITHDRAWAL, &[&subject]).await?;
    }
    Ok(())
}

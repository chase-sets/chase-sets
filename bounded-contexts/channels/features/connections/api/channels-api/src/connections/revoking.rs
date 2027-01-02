//! Has eBay end what a seller allowed, once their connection has ended here: `revokeDisconnectedGrant` of the
//! `ebay-connection` runtime. Nobody is told how that went, and the connection's record says of each that eBay did not
//! confirm it, because no answer of eBay's proves it.

use crate::{NAME, inbound::on, millis};
use chase_sets_channels_ebay::{
    Custody, REVOCATION, TokenSet,
    lease::{GIVE_BACK, TAKE, revocation},
    postgres::Credential,
};
use chase_sets_event_store::{Pool, now, room::changes_elsewhere};
use chase_sets_projection_runner::postgres::{Error, Handler};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tracing::{Instrument, Span};

/// How long nobody else may sign in as this seller at most. Who did meanwhile might lose what they just allowed.
const HELD: Duration = Duration::from_secs(20);
/// What of it is kept for the record of when eBay was last asked.
const RECORDING: Duration = Duration::from_secs(5);

/// Whose the seller's binding is now. It stays so until the transaction ends.
pub const BOUND: &str =
    "SELECT current_connection_id FROM channels_ebay_seller_bindings WHERE binding_id=$1 FOR SHARE";
/// What a seller allowed before eBay answered may have ended with it.
pub const ENDED: &str = "UPDATE channels_ebay_disconnect_records SET disconnected_at=GREATEST(disconnected_at,$2::text::timestamptz) WHERE connection_id=$1";

/// `UnsentRevocation`
const UNUSABLE: &str = "no-usable-credential";
const REVOKING: &str = "already-revoking";
const CHANGED: &str = "seller-binding-changed";
const REFUSED: &str = "not-accepted";
const INTERRUPTED: &str = "interrupted";

/// Asks eBay, and comes back once that is over. It goes on when the caller has left meanwhile.
pub async fn revoke(
    db: &Pool,
    custody: &Arc<Custody>,
    connection: &str,
    credential: Box<Credential>,
) {
    changes_elsewhere();
    let over = Over {
        db: db.clone(),
        custody: Arc::clone(custody),
        connection: connection.to_owned(),
    };
    let asked = async move {
        if let Err(reason) = over.revoke(&credential).await {
            over.warn(reason, None);
        }
    };
    // One that panicked has said so.
    let _ = tokio::spawn(asked.instrument(Span::current())).await;
}

/// A connection that has ended.
struct Over {
    db: Pool,
    custody: Arc<Custody>,
    connection: String,
}

impl Over {
    /// The token stays out of what is logged, and so does whatever a failure says.
    fn warn(&self, reason: &'static str, status: Option<u16>) {
        let connection = &self.connection;
        tracing::warn!(%connection, reason, status, "an eBay revocation was skipped or failed");
    }

    /// The seller's tokens, where eBay's environment here gave them.
    fn tokens(&self, credential: &Credential) -> Option<TokenSet> {
        let Credential {
            envelope, sealed, ..
        } = credential;
        let keyring = self.custody.keyring.as_ref();
        let keyring = keyring.filter(|_| self.custody.issued(envelope))?;
        keyring.open(envelope, sealed).ok()
    }

    async fn revoke(&self, credential: &Credential) -> Result<(), &'static str> {
        let at = millis(&now()).map_err(|_| INTERRUPTED)?;
        let tokens = self.tokens(credential);
        let token = tokens.as_ref().and_then(|tokens| tokens.refresh_token(at));
        let (Some(ebay), Some(token)) = (&self.custody.ebay, token) else {
            return Err(UNUSABLE);
        };
        let since = Instant::now();
        let key = revocation(&credential.binding_id);
        let holder = self.alone(&key, &credential.binding_id).await?;
        // Whoever signs in after this time finds the record, so it has to be there before the lease is over.
        let is_in_time = since.elapsed() <= HELD - REVOCATION - RECORDING;
        if is_in_time {
            let status = ebay.revoke(token).await;
            if !status.is_some_and(|status| (200..300).contains(&status)) {
                self.warn(REFUSED, status);
            }
        }
        let connection = self.connection.clone();
        let record = async move |handler: &mut Handler<'_>| {
            if is_in_time {
                handler.run(ENDED, &[&connection, &now()]).await?;
            }
            handler.run(GIVE_BACK, &[&key, &holder]).await?;
            Ok(())
        };
        let recorded = on(&self.db, NAME, record).await;
        match recorded.is_ok() && is_in_time {
            true => Ok(()),
            false => Err(INTERRUPTED),
        }
    }

    /// Keeps everybody else from signing in as this seller, unless somebody has. The name it does so by.
    async fn alone(&self, key: &str, binding: &str) -> Result<String, &'static str> {
        let (key, binding) = (key.to_owned(), binding.to_owned());
        let held = HELD.as_secs_f64() * 1_000.0;
        let take = async move |handler: &mut Handler<'_>| {
            let taken = handler.rows(TAKE, &[&key, &held]).await?;
            let Some(taken) = taken.first() else {
                return Ok(Err(REVOKING));
            };
            let holder: String = taken.try_get(0).map_err(|_| Error::State)?;
            let bound = handler.rows(BOUND, &[&binding]).await?;
            let bound = bound.first().map(|row| row.try_get(0)).transpose();
            let bound: Option<Option<String>> = bound.map_err(|_| Error::State)?;
            if bound != Some(None) {
                handler.run(GIVE_BACK, &[&key, &holder]).await?;
                return Ok(Err(CHANGED));
            }
            Ok(Ok(holder))
        };
        let (taken, _) = on(&self.db, NAME, take).await.map_err(|_| INTERRUPTED)?;
        taken
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ebay_has_its_time_and_so_has_the_record_of_it() {
        // One statement to begin and one to end have five seconds each, and eBay all of its own.
        assert!(HELD >= REVOCATION + 2 * RECORDING);
    }
}

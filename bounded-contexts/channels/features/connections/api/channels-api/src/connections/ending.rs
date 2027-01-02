//! `POST /connections/{id}/disconnect`: `disconnect` of the connector feed's `runtime.ts`.
//!
//! What a connection had is given up in the transaction that ends it. The grant of the seller's extension is
//! Auth's, and is ended first, with no transaction open here. One that then does not end has a pairing without a
//! grant, which can only be closed. eBay is asked last, to end what its seller allowed, by whoever's transaction
//! ended the connection.

use super::{Changing, EBAY, ended, events, folded, left, only, revoking::revoke, told_now};
use crate::{
    NAME,
    closing::{Stop, stream},
    configuration::Which,
    inbound::{locked, on},
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_channels_connection_runner::DISCONNECTED;
use chase_sets_channels_ebay::{
    disconnect::forget_ebay,
    evidence::withdraw,
    pairing::{AUTH, Pairing},
    postgres::{Credential, current},
};
use chase_sets_event_store::{Append, Client, DbError, Expected, StoreError, append};
use chase_sets_owner_writes::transaction;
use chase_sets_projection_runner::postgres::{Error, Handler};
use std::sync::Arc;

/// How often a connection, or a pairing, that others change is looked at.
const LOOKS: usize = 4;

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        StoreError::from(error).into()
    }
}

impl From<Failed> for Stop {
    fn from(_: Failed) -> Self {
        Self::Failed
    }
}

/// What the transaction that ends a connection came to.
enum End {
    /// Nothing is stored, because the grant of this pairing is still good.
    Paired(Pairing),
    /// It is over. A connection to eBay that ended by this had the credential.
    Over(Option<Box<Credential>>),
}

impl Changing<'_> {
    pub async fn disconnect(&self, body: Body) -> Answer {
        if let Err(refused) = self.says_nothing(body).await {
            return refused;
        }
        ended(self.disconnected().await)
    }

    /// One that ended before is told as it is, and its extension loses what it may still have.
    async fn disconnected(&self) -> Result<Answer, Stop> {
        let Which { account, id } = self.which;
        let mut revoked = None;
        for _ in 0..LOOKS {
            let (mut events, version) = events(self.fence.db, id).await?;
            let past = match folded(&events, account, id) {
                Ok(past) => past,
                Err(untold) => return Ok(untold.answer()),
            };
            let is_ebay = past.known.provider == EBAY;
            if is_ebay && self.ebay.is_none() {
                return Ok(left());
            }
            let is_over = past.status == "disconnected";
            match self.end(version, is_over, is_ebay, revoked.clone()).await {
                Ok(End::Over(credential)) => {
                    if let (Some(custody), Some(credential)) = (self.ebay, credential) {
                        revoke(self.fence.db, custody, id, credential).await;
                    }
                    if !is_over {
                        let event = only(DISCONNECTED, id);
                        events.push((event.kind.to_owned(), event.payload));
                    }
                    return Ok(told_now(&events, account, id));
                }
                Ok(End::Paired(pairing)) => {
                    let pairing = Arc::new(pairing);
                    let over = Arc::clone(&pairing);
                    let end = async move |handler: &mut Handler<'_>| over.end_grant(handler).await;
                    on(self.auth, AUTH, end).await?;
                    revoked = Some(pairing);
                }
                Err(Stop::Conflict) => {}
                Err(stop) => return Err(stop),
            }
        }
        Err(Stop::Failed)
    }

    /// Ends it at this version, in one transaction. A pairing whose grant is still good is told instead, and
    /// nothing is stored.
    async fn end(
        &self,
        version: i64,
        is_over: bool,
        is_ebay: bool,
        revoked: Option<Arc<Pairing>>,
    ) -> Result<End, Stop> {
        let Which { account, id } = self.which;
        let expected = Expected::Version(version);
        let session = self.fence.open(id, expected).await?;
        let (account, connection) = (account.to_owned(), id.to_owned());
        let wakes = self.fence.db.wakes().is_some();
        let give_up = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, NAME, wakes);
            // Whoever changes a connection to eBay locks its seller's binding before its stream.
            let credential = match is_ebay {
                true => current(&handler, &account, &connection).await?,
                false => None,
            };
            let last = locked(&handler, &connection).await?;
            if let Some(last) = last.filter(|last| !last.is_closed()) {
                if revoked.as_deref() != Some(&last) {
                    return Ok(End::Paired(last));
                }
                last.close(&mut handler).await?;
            }
            if is_over {
                return Ok(End::Over(None));
            }
            if is_ebay {
                let credential = credential.as_ref().ok_or(Error::State)?;
                forget_ebay(&handler, &account, &connection, credential).await?;
            }
            withdraw(&handler, &account, &connection).await?;
            Ok::<_, Error>(End::Over(credential.map(Box::new)))
        };
        let (mut session, done) = session.lend(give_up).await?;
        let (done, credential) = match done {
            Ok(End::Paired(open)) => {
                session.rollback().await?;
                return Ok(End::Paired(open));
            }
            Ok(End::Over(_)) if is_over => (Ok(Vec::new()), None),
            Ok(End::Over(credential)) => {
                let ending = Append {
                    stream: &stream(id),
                    expected,
                    context: self.context,
                    events: &[only(DISCONNECTED, id)],
                };
                let stored = append(&mut session, ending).await;
                (stored.map_err(Stop::from), credential)
            }
            Err(_) => (Err(Stop::Failed), None),
        };
        let stored = transaction::finish(session, done).await?;
        // What happened to the pairing is no part of the receipt.
        self.commits.record(NAME, &stored);
        Ok(End::Over(credential))
    }
}

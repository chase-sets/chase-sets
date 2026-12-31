//! `POST /connections/{id}/disconnect`: `disconnect` of the connector feed's `runtime.ts`.
//!
//! What a connection had is given up in the transaction that ends it. The grant of the seller's extension is
//! Auth's, and is ended first, with no transaction open here. One that then does not end has a pairing without a
//! grant, which can only be closed.

use super::{Changing, EBAY, ended, events, folded, only, told_now};
use crate::{
    NAME,
    closing::{Stop, stream},
    configuration::Which,
    inbound::{locked, on},
};
use chase_sets_api_mounts::{Answer, Body, Failed};
use chase_sets_channels_connection_runner::DISCONNECTED;
use chase_sets_channels_ebay::{
    evidence::withdraw,
    pairing::{AUTH, Pairing},
};
use chase_sets_event_store::{
    Append, Client, DbError, Expected, StoreError, append, room::changes_only_databases,
};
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
            // Only the TypeScript API can ask eBay to end the seller's grant.
            if past.known.provider == EBAY {
                changes_only_databases();
                return Ok(Answer::relayed());
            }
            let is_over = past.status == "disconnected";
            match self.end(version, is_over, revoked.clone()).await {
                Ok(None) if is_over => return Ok(told_now(&events, account, id)),
                Ok(None) => {
                    let event = only(DISCONNECTED, id);
                    events.push((event.kind.to_owned(), event.payload));
                    return Ok(told_now(&events, account, id));
                }
                Ok(Some(pairing)) => {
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
        revoked: Option<Arc<Pairing>>,
    ) -> Result<Option<Pairing>, Stop> {
        let Which { account, id } = self.which;
        let expected = Expected::Version(version);
        let session = self.fence.open(id, expected).await?;
        let (account, connection) = (account.to_owned(), id.to_owned());
        let wakes = self.fence.db.wakes().is_some();
        let give_up = async move |client: &Client, awaited: &dyn Fn() -> bool| {
            let mut handler = Handler::for_request(client, awaited, NAME, wakes);
            let last = locked(&handler, &connection).await?;
            if let Some(last) = last.filter(|last| !last.is_closed()) {
                if revoked.as_deref() != Some(&last) {
                    return Ok(Some(last));
                }
                last.close(&mut handler).await?;
            }
            if !is_over {
                withdraw(&handler, &account, &connection).await?;
            }
            Ok::<_, Error>(None)
        };
        let (mut session, done) = session.lend(give_up).await?;
        let done = match done {
            Ok(Some(open)) => {
                session.rollback().await?;
                return Ok(Some(open));
            }
            Ok(None) if is_over => Ok(Vec::new()),
            Ok(None) => {
                let ending = Append {
                    stream: &stream(id),
                    expected,
                    context: self.context,
                    events: &[only(DISCONNECTED, id)],
                };
                append(&mut session, ending).await.map_err(Stop::from)
            }
            Err(_) => Err(Stop::Failed),
        };
        let stored = transaction::finish(session, done).await?;
        // What happened to the pairing is no part of the receipt.
        self.commits.record(NAME, &stored);
        Ok(None)
    }
}

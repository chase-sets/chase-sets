//! What a change of a membership owes to those who were given a grant that rests on it: `enroll` and
//! `transaction` of `accounts/api/owner-epochs.ts` and `account-management/api/fences.ts`.
//!
//! Marketplace puts a listing on sale by such a grant. Before a membership changes, every store that holds one
//! for it says that it takes none any more. While one has not, only that the key is closing is kept.

use crate::{NAME, members::GRANTED};
use chase_sets_event_store::{Pool, Session, Type, column};
use chase_sets_owner_writes::{
    Consumer, Created, Creation, Epochs, Failure, Route, identify, identity,
};

/// The only other store that is given grants of this one.
pub const MARKETPLACE: &str = "marketplace";
const FIRST: &str = "SELECT event_type, stream_version FROM event_store_events \
    WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
const UNMADE: Failure = Failure::Epoch(std::borrow::Cow::Borrowed(
    "Identity canonical creation unavailable",
));

/// `readCanonicalCreation`: a membership is as old as its first event, and so is its first epoch.
struct FromStream(Consumer);

impl Creation for FromStream {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let id = key.strip_prefix(PREFIX).ok_or(UNMADE)?;
        let stream = format!("identity.membership-{id}");
        let rows = session.query(FIRST, &[(&stream, Type::TEXT)]).await?;
        let row = rows.first().ok_or(UNMADE)?;
        let (kind, version): (String, i64) = (column(row, 0)?, column(row, 1)?);
        if (kind.as_str(), version) != (GRANTED, 1) {
            return Err(UNMADE);
        }
        Ok(Some(Created {
            source_incarnation: self.0.incarnation.clone(),
            key_creation_epoch: 0,
        }))
    }
}

const PREFIX: &str = "membership/";

fn key(id: &str) -> String {
    format!("{PREFIX}{id}")
}

fn epochs(db: &Pool, own: Consumer, routes: Vec<Route>) -> Result<Epochs<FromStream>, Failure> {
    let incarnation = own.incarnation.clone();
    Epochs::new(db.clone(), incarnation, routes, FromStream(own))
}

/// Closes what was given for a membership, in the transaction that changes it and before it does. False while
/// a store still has to say that it takes none: then the change is not made.
pub async fn close(db: &Pool, session: &mut Session, id: &str) -> Result<bool, Failure> {
    let own = identify(session, NAME).await?;
    let (epochs, key) = (epochs(db, own, Vec::new())?, key(id));
    if !epochs
        .begin_closure(session, &key)
        .await?
        .pending
        .is_empty()
    {
        return Ok(false);
    }
    epochs.install_closure(session, &key).await?;
    Ok(true)
}

/// Keeps that it is closing, in a transaction that changes nothing else.
pub async fn begin(db: &Pool, session: &mut Session, id: &str) -> Result<(), Failure> {
    let own = identify(session, NAME).await?;
    let epochs = epochs(db, own, Vec::new())?;
    epochs.begin_closure(session, &key(id)).await.map(drop)
}

/// Asks those who have not said so, and tells whether all of them have now. Its caller holds no transaction.
pub async fn drive(db: &Pool, marketplace: &Pool, id: &str) -> Result<bool, Failure> {
    let own = identity(db, NAME).await?;
    // Without a way to it the closing says that it could not be asked.
    let consumer = identity(marketplace, MARKETPLACE).await.ok();
    let route = consumer.map(|consumer| Route {
        consumer,
        pool: marketplace.clone(),
    });
    let epochs = epochs(db, own, route.into_iter().collect())?;
    let closure = epochs.drive_closure(&key(id)).await?;
    Ok(closure.pending.is_empty())
}

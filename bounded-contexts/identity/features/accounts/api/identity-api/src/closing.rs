//! What a change of an account, a person or a membership owes to those who were given a grant that rests on
//! it: `enroll` and `transaction` of `accounts/api/owner-epochs.ts` and `account-management/api/fences.ts`.
//!
//! Marketplace puts a listing on sale by such a grant. Before one of the three changes, every store that holds one
//! for it says that it takes none any more. While one has not, only that the key is closing is kept.

use crate::{NAME, owners::Kind};
use chase_sets_event_store::{Pool, Session, Type, column};
use chase_sets_owner_writes::{
    Closure, Consumer, Created, Creation, Epochs, Failure, Route, identify, identity,
};

/// The only other store that is given grants of this one.
pub const MARKETPLACE: &str = "marketplace";
const FIRST: &str = "SELECT event_type, stream_version FROM event_store_events \
    WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
const UNMADE: Failure = Failure::Epoch(std::borrow::Cow::Borrowed(
    "Identity canonical creation unavailable",
));

/// What a grant looks at, by the event that makes each: `identityOwnerKey`.
const OF_GRANTS: [(Kind, &str); 3] = [
    (Kind::Account, "created"),
    (Kind::User, "created"),
    (Kind::Membership, "granted"),
];

/// What closes the grants that rest on it: `identityAuthorityEvents`. The events that make one are left out,
/// because nobody holds a grant yet.
pub const ENDING: [&str; 8] = [
    "identity.account.suspended",
    "identity.account.reactivated",
    "identity.account.closed",
    "identity.user.suspended",
    "identity.user.reactivated",
    "identity.membership.role-changed",
    "identity.membership.revoked",
    "identity.membership.reinstated",
];

/// `readCanonicalCreation`: each is as old as its first event, and so is its first epoch.
struct FromStream(Consumer);

impl Creation for FromStream {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let (sort, id) = key.split_once('/').ok_or(UNMADE)?;
        let mut kinds = OF_GRANTS.into_iter();
        let (kind, made) = kinds.find(|(it, _)| it.name() == sort).ok_or(UNMADE)?;
        let stream = kind.stream(id);
        let rows = session.query(FIRST, &[(&stream, Type::TEXT)]).await?;
        let row = rows.first().ok_or(UNMADE)?;
        let (first, version): (String, i64) = (column(row, 0)?, column(row, 1)?);
        if (first, version) != (format!("identity.{sort}.{made}"), 1) {
            return Err(UNMADE);
        }
        Ok(Some(Created {
            source_incarnation: self.0.incarnation.clone(),
            key_creation_epoch: 0,
        }))
    }
}

/// What a grant names when it rests on this.
pub fn key(kind: Kind, id: &str) -> String {
    format!("{}/{id}", kind.name())
}

fn epochs(db: &Pool, own: Consumer, routes: Vec<Route>) -> Result<Epochs<FromStream>, Failure> {
    let incarnation = own.incarnation.clone();
    Epochs::new(db.clone(), incarnation, routes, FromStream(own))
}

/// Closes what was given for a key, in the transaction that changes what it names and before it does. False
/// while a store still has to say that it takes none: then the change is not made.
pub async fn close(db: &Pool, session: &mut Session, key: &str) -> Result<bool, Failure> {
    let own = identify(session, NAME).await?;
    let epochs = epochs(db, own, Vec::new())?;
    if !epochs.begin_closure(session, key).await?.pending.is_empty() {
        return Ok(false);
    }
    epochs.install_closure(session, key).await?;
    Ok(true)
}

/// Keeps that it is closing, in a transaction that changes nothing else.
pub async fn begin(db: &Pool, session: &mut Session, key: &str) -> Result<(), Failure> {
    let own = identify(session, NAME).await?;
    let epochs = epochs(db, own, Vec::new())?;
    epochs.begin_closure(session, key).await.map(drop)
}

/// Asks those who have not said so, and tells who still has not. Its caller holds no transaction.
pub async fn drive(db: &Pool, marketplace: &Pool, key: &str) -> Result<Closure, Failure> {
    let own = identity(db, NAME).await?;
    // Without a way to it the closing says that it could not be asked.
    let consumer = identity(marketplace, MARKETPLACE).await.ok();
    let route = consumer.map(|consumer| Route {
        consumer,
        pool: marketplace.clone(),
    });
    let epochs = epochs(db, own, route.into_iter().collect())?;
    epochs.drive_closure(key).await
}

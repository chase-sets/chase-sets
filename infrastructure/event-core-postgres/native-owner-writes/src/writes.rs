use crate::{Failure, streams, transaction};
use chase_sets_event_store::{Client, Pool, Session};

/// `pendingOriginalTerminalSettlement`
pub(crate) const PENDING: &str = "Owner predicate write pending original terminal settlement.";

/// A write that closes the predicates others decided on: `withOwnerPredicateWrite`.
///
/// Its work is done in the transaction of [`OwnerWrite::begin`] and handed to [`OwnerWrite::finish`]
/// with what came of it. When a predicate was still reserved, all of the work is rolled back, the
/// reservations are settled and it is to be done once more, so it must change nothing outside the
/// transaction.
///
/// ```ignore
/// let mut writes = OwnerWrite::new(&owner, Some(&consumer));
/// loop {
///     let mut write = writes.begin().await?;
///     let done = work(&mut write).await;
///     if let Finished::Done(done) = writes.finish(write, done).await? {
///         return Ok(done);
///     }
/// }
/// ```
pub struct OwnerWrite<'a> {
    owner: &'a Pool,
    consumer: Option<&'a Pool>,
    has_settled: bool,
}

/// One try.
pub struct Write {
    pub session: Session,
    unsettled: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Finished<T> {
    /// Committed.
    Done(T),
    /// Rolled back, and what was in its way is settled as far as it could be.
    Again,
}

impl Write {
    /// `enrollOwnerPredicateWriteInTransaction`: closes the predicates, which [`crate::predicate`] names.
    /// Call it before the write that changes them. After [`Failure::Unsettled`] this try is over.
    pub async fn enroll(&mut self, keys: &[String]) -> Result<(), Failure> {
        if keys.is_empty() || streams::close(&mut self.session, keys).await?.is_empty() {
            return Ok(());
        }
        self.meets(keys);
        Err(Failure::Unsettled)
    }

    /// Says that the work met predicates which are still reserved. [`OwnerWrite::finish`] settles them.
    pub fn meets(&mut self, keys: &[String]) {
        self.unsettled = streams::ordered(keys);
    }

    /// [`Session::lend`], for work that closes the predicates it changes by itself.
    pub async fn lend<T, E, F>(self, work: F) -> Result<(Self, Result<T, E>), Failure>
    where
        T: Send + 'static,
        E: Send + 'static,
        F: AsyncFnOnce(&Client, &dyn Fn() -> bool) -> Result<T, E> + Send + 'static,
    {
        let Self { session, unsettled } = self;
        let (session, done) = session.lend(work).await?;
        Ok((Self { session, unsettled }, done))
    }
}

impl<'a> OwnerWrite<'a> {
    /// `consumer` is the database of the requests. Without one no reservation is ever settled.
    pub const fn new(owner: &'a Pool, consumer: Option<&'a Pool>) -> Self {
        Self {
            owner,
            consumer,
            has_settled: false,
        }
    }

    pub async fn begin(&self) -> Result<Write, Failure> {
        Ok(Write {
            session: transaction::begin(self.owner).await?,
            unsettled: Vec::new(),
        })
    }

    /// Commits what was done, or rolls it back and answers with the error it ended with. A second try
    /// that meets a reservation is a conflict.
    pub async fn finish<T, E: From<Failure>>(
        &mut self,
        write: Write,
        done: Result<T, E>,
    ) -> Result<Finished<T>, E> {
        let Write { session, unsettled } = write;
        if unsettled.is_empty() {
            return transaction::finish(session, done).await.map(Finished::Done);
        }
        transaction::abandon(session).await;
        // Committed on its own, so that no new reservation comes before the next try.
        transaction::run(self.owner, async |session| {
            streams::open(session, &unsettled).await
        })
        .await?;
        if std::mem::replace(&mut self.has_settled, true) {
            return Err(Failure::Conflict(PENDING).into());
        }
        for key in &unsettled {
            streams::settle(self.owner, self.consumer, key).await?;
        }
        Ok(Finished::Again)
    }
}

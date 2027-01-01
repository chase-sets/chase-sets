//! Where a check of the account is kept: the ledger of counts that the Catalog's paid requests are
//! admitted by. The statements and their order are those of the crate that has them; `retainUsage` of
//! `scope-sync-batches/read-model/count-store.ts`.

mod claims;

use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_ledger::{ScrydexUsageLedgerError, retain_scrydex_usage_observation},
};
use catalog_scope_sync_count_quote::{
    COUNT_LEDGER_APPEND_SQL, COUNT_LEDGER_LOCK_SQL, CountAccountSlot, CountLedgerAppend,
    CountLedgerEventStamp, CountLedgerLock, CountLedgerOperationError, CountLedgerTransaction,
    CountLedgerWriteError, NewCountQuote, USAGE_AUTHORITY_UPSERT_SQL, UsageAuthorityQuery,
    UsageAuthorityReads, UsageAuthorityRow, UsageAuthorityWrite, UsageHistoryQuery,
    UsageHistoryRow, UsageLedgerTransaction, write_count_quote,
};
use chase_sets_api_mounts::Failed;
use chase_sets_catalog_api::dates;
use chase_sets_catalog_integration_jobs_runner::postgres::Reads;
use chase_sets_catalog_scope_sync_batch_runner::postgres::counts;
use chase_sets_event_store::{DbError, Param, Pool, Row, Session, Type, column};
use chase_sets_projection_runner::postgres::Error;
use tokio::sync::Mutex;

/// The Catalog's one revision of the account, `countAccountRevision`.
const REVISION: &str = "runtime";

/// None where a check may not be kept natively, which is everywhere but in staging.
pub fn slot(environment: &str) -> Option<CountAccountSlot> {
    let slot = CountAccountSlot::from_configuration(environment, REVISION);
    slot.permits_preparation().then_some(slot)
}

/// Keeps one check of the account. An error may leave it kept, where the answer to the commit was lost.
pub async fn keep(
    db: &Pool,
    slot: &CountAccountSlot,
    check: &ProviderUsageObservation,
) -> Result<(), Failed> {
    let kept = retain_scrydex_usage_observation(slot, check, || Books::open(db)).await;
    kept.map_err(|error| match error {
        ScrydexUsageLedgerError::Refused => Failed("a check of Scrydex may not be kept".into()),
        ScrydexUsageLedgerError::Open(error) => error,
        ScrydexUsageLedgerError::Ledger(error) => unkept(error),
    })
}

fn unkept(error: CountLedgerWriteError<Failed>) -> Failed {
    match error {
        CountLedgerWriteError::Commit(error)
        | CountLedgerWriteError::Rollback { error, .. }
        | CountLedgerWriteError::Operation(CountLedgerOperationError::Storage(error)) => error,
        CountLedgerWriteError::Operation(_) => {
            Failed("what is kept of Scrydex's account could not be read".into())
        }
    }
}

/// Keeps a quote of counts. An error may leave it kept, where the answer to the commit was lost.
pub async fn quoted(
    db: &Pool,
    slot: &CountAccountSlot,
    quote: NewCountQuote<'_>,
) -> Result<(), Failed> {
    let kept = write_count_quote(Books::open(db).await?, slot, quote).await;
    kept.map_err(unkept)
}

/// A new name for what is kept.
pub async fn new_id(session: &mut Session) -> Result<String, DbError> {
    let rows = session.query("SELECT gen_random_uuid()::text", &[]).await?;
    column(rows.first().ok_or(DbError::Column)?, 0)
}

/// The connection of one transaction. Its rows are dropped as soon as they are read, so they count towards
/// the request only until then: a request may keep hundreds of counts one after another.
struct Passing(Mutex<Session>);

impl Reads for Passing {
    async fn read(&self, sql: &'static str, binds: &[Param<'_>]) -> Result<Vec<Row>, Error> {
        let rows = passing(&mut *self.0.lock().await, sql, binds).await;
        rows.map_err(|_| Error::Database)
    }
}

async fn passing(
    session: &mut Session,
    sql: &str,
    binds: &[Param<'_>],
) -> Result<Vec<Row>, DbError> {
    session.query_into(sql, binds, |rows| rows).await
}

/// One open transaction.
pub struct Books {
    session: Passing,
    /// For the one event it keeps.
    event_id: Option<String>,
}

impl Books {
    pub async fn open(db: &Pool) -> Result<Self, Failed> {
        let mut session = db.session().await?;
        session.begin().await?;
        let event_id = Some(new_id(&mut session).await?);
        Ok(Self {
            session: Passing(Mutex::new(session)),
            event_id,
        })
    }

    fn session(&mut self) -> &mut Session {
        self.session.0.get_mut()
    }
}

fn text<'a>(value: &'a &'a str) -> Param<'a> {
    (value, Type::TEXT)
}

fn unread(_: Error) -> Failed {
    Failed("what is kept of counts could not be read".into())
}

impl CountLedgerTransaction<Failed> for Books {
    async fn lock_headroom(&mut self, lock: CountLedgerLock) -> Result<(), Failed> {
        let lock = lock.binding();
        let binds = [text(&lock)];
        let locked = self.session().query(COUNT_LEDGER_LOCK_SQL, &binds);
        locked.await?;
        Ok(())
    }

    async fn append_count_event(&mut self, event: CountLedgerAppend<'_>) -> Result<(), Failed> {
        let binds = event.bindings();
        let binds: Vec<Param<'_>> = binds.iter().map(|bind| (bind as _, Type::TEXT)).collect();
        let added = self.session().execute(COUNT_LEDGER_APPEND_SQL, &binds);
        added.await?;
        Ok(())
    }

    fn now_unix_ms(&self) -> i64 {
        dates::now()
    }

    fn new_event_stamp(&mut self) -> Result<CountLedgerEventStamp, Failed> {
        let event_id = self.event_id.take();
        Ok(CountLedgerEventStamp {
            event_id: event_id.ok_or_else(|| Failed("one event is kept at a time".into()))?,
            now_unix_ms: dates::now(),
        })
    }

    async fn commit(mut self) -> Result<(), Failed> {
        Ok(self.session().commit().await?)
    }

    async fn rollback(mut self) -> Result<(), Failed> {
        Ok(self.session().rollback().await?)
    }
}

impl UsageAuthorityReads<Failed> for Books {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, Failed> {
        let [slot] = query.bindings();
        counts::usage(&self.session, slot).await.map_err(unread)
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, Failed> {
        let [slot, after] = query.bindings();
        let rows = counts::usage_after(&self.session, slot, after).await;
        rows.map_err(unread)
    }
}

impl UsageLedgerTransaction<Failed> for Books {
    async fn write_usage_authority(
        &mut self,
        write: UsageAuthorityWrite<'_>,
    ) -> Result<(), Failed> {
        let binds = write.bindings();
        let binds: Vec<Param<'_>> = binds.iter().map(text).collect();
        let written = self.session().execute(USAGE_AUTHORITY_UPSERT_SQL, &binds);
        written.await?;
        Ok(())
    }
}

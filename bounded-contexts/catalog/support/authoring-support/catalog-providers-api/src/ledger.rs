//! Where a check of the account is kept: the ledger of counts that the Catalog's paid requests are
//! admitted by. The statements and their order are those of the crate that has them; `retainUsage` of
//! `scope-sync-batches/read-model/count-store.ts`.

use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_ledger::{ScrydexUsageLedgerError, retain_scrydex_usage_observation},
};
use catalog_scope_sync_count_quote::{
    COUNT_LEDGER_APPEND_SQL, COUNT_LEDGER_LOCK_SQL, CountAccountSlot, CountLedgerAppend,
    CountLedgerEventStamp, CountLedgerLock, CountLedgerOperationError, CountLedgerTransaction,
    CountLedgerWriteError, NewCountQuote, USAGE_AUTHORITY_SQL, USAGE_AUTHORITY_UPSERT_SQL,
    USAGE_HISTORY_SQL, UsageAuthorityQuery, UsageAuthorityReads, UsageAuthorityRow,
    UsageAuthorityWrite, UsageHistoryQuery, UsageHistoryRow, UsageLedgerTransaction,
    write_count_quote,
};
use chase_sets_api_mounts::Failed;
use chase_sets_catalog_api::dates;
use chase_sets_event_store::{DbError, Param, Pool, Row, Session, Type, column};
use serde_json::value::RawValue;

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
        ScrydexUsageLedgerError::Open(error) => error.into(),
        ScrydexUsageLedgerError::Ledger(error) => unkept(error),
    })
}

fn unkept(error: CountLedgerWriteError<DbError>) -> Failed {
    match error {
        CountLedgerWriteError::Commit(error)
        | CountLedgerWriteError::Rollback { error, .. }
        | CountLedgerWriteError::Operation(CountLedgerOperationError::Storage(error)) => {
            error.into()
        }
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

/// One open transaction.
struct Books {
    session: Session,
    /// For the one event it keeps.
    event_id: Option<String>,
}

impl Books {
    async fn open(db: &Pool) -> Result<Self, DbError> {
        let mut session = db.session().await?;
        session.begin().await?;
        let event_id = Some(new_id(&mut session).await?);
        Ok(Self { session, event_id })
    }
}

fn text<'a>(value: &'a &'a str) -> Param<'a> {
    (value, Type::TEXT)
}

fn document(row: &Row, at: usize) -> Result<Box<RawValue>, DbError> {
    RawValue::from_string(column(row, at)?).map_err(|_| DbError::Column)
}

impl CountLedgerTransaction<DbError> for Books {
    async fn lock_headroom(&mut self, lock: CountLedgerLock) -> Result<(), DbError> {
        let lock = lock.binding();
        self.session
            .query(COUNT_LEDGER_LOCK_SQL, &[text(&lock)])
            .await?;
        Ok(())
    }

    async fn append_count_event(&mut self, event: CountLedgerAppend<'_>) -> Result<(), DbError> {
        let binds = event.bindings();
        let binds: Vec<Param<'_>> = binds.iter().map(|bind| (bind as _, Type::TEXT)).collect();
        self.session
            .execute(COUNT_LEDGER_APPEND_SQL, &binds)
            .await?;
        Ok(())
    }

    fn now_unix_ms(&self) -> i64 {
        dates::now()
    }

    fn new_event_stamp(&mut self) -> Result<CountLedgerEventStamp, DbError> {
        Ok(CountLedgerEventStamp {
            event_id: self.event_id.take().ok_or(DbError::Column)?,
            now_unix_ms: dates::now(),
        })
    }

    async fn commit(mut self) -> Result<(), DbError> {
        self.session.commit().await
    }

    async fn rollback(mut self) -> Result<(), DbError> {
        self.session.rollback().await
    }
}

impl UsageAuthorityReads<DbError> for Books {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, DbError> {
        let [slot] = query.bindings();
        let sql =
            format!("SELECT payload::text, folded_through FROM ({USAGE_AUTHORITY_SQL}) AS usage");
        let rows = self.session.query(&sql, &[text(&slot)]).await?;
        let row = rows.first().map(|row| {
            Ok(UsageAuthorityRow {
                payload: document(row, 0)?,
                folded_through: column(row, 1)?,
            })
        });
        row.transpose()
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, DbError> {
        let [slot, after] = query.bindings();
        let sql = format!(
            "SELECT history_position, payload::text,
                    to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
             FROM ({USAGE_HISTORY_SQL}) AS history ORDER BY history_position::bigint"
        );
        let rows = self
            .session
            .query(&sql, &[text(&slot), text(&after)])
            .await?;
        let rows = rows.iter().map(|row| {
            Ok(UsageHistoryRow {
                history_position: column(row, 0)?,
                payload: document(row, 1)?,
                recorded_at: column(row, 2)?,
            })
        });
        rows.collect()
    }
}

impl UsageLedgerTransaction<DbError> for Books {
    async fn write_usage_authority(
        &mut self,
        write: UsageAuthorityWrite<'_>,
    ) -> Result<(), DbError> {
        let binds = write.bindings();
        let binds: Vec<Param<'_>> = binds.iter().map(text).collect();
        self.session
            .execute(USAGE_AUTHORITY_UPSERT_SQL, &binds)
            .await?;
        Ok(())
    }
}

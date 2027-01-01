//! The counts of Scrydex's sets, for a request about them: how a set stands that is to be counted, and what
//! a quote of counts is told from. Everything is read from Catalog's own rows, and Scrydex is not asked.
pub use super::paid::{allocations, held, latest, period, totals, usage, usage_after};
use super::{
    paid::{self, ISO, number, raw, slot},
    start::at,
};
use catalog_scope_sync_count_quote::{
    CountClaimLatestDebit, HISTORICAL_RESULTS_SQL, HistoricalResult, LATEST_DEBIT_SQL,
    PREPARATION_DEBITS_SQL, PreparationDebitRow, QUOTE_STATE_SQL, QuoteStateRow, STORED_QUOTE_SQL,
    blocks_claim, count_fingerprint,
};
use chase_sets_catalog_integration_jobs_runner::postgres::Reads;
use chase_sets_catalog_sync_scope_planner::scrydex::Count;
use chase_sets_projection_runner::postgres::Error;
use serde_json::{
    Value,
    value::{RawValue, to_raw_value},
};
use std::sync::LazyLock;
use tokio_postgres::{Row, types::Type};

/// The shared statements, with their times and documents as text.
struct Statements {
    claimed: String,
    quote: String,
    results: String,
    state: String,
    debits: String,
}
static SQL: LazyLock<Statements> = LazyLock::new(|| {
    let recorded = format!("to_char(recorded_at AT TIME ZONE 'UTC', {ISO})");
    Statements {
        claimed: format!(
            "SELECT event_id, {recorded}, result::text FROM ({LATEST_DEBIT_SQL}) AS debit"
        ),
        quote: format!("SELECT payload::text FROM ({STORED_QUOTE_SQL}) AS quote"),
        results: format!(
            "SELECT query_key, debit_id, payload::text FROM ({HISTORICAL_RESULTS_SQL}) AS result"
        ),
        state: format!("SELECT approvals, outcomes::text FROM ({QUOTE_STATE_SQL}) AS state"),
        debits: format!(
            "SELECT event_id, scope_record_id, count_kind, query_key, payload::text, {recorded},
                    result::text FROM ({PREPARATION_DEBITS_SQL}) AS debit"
        ),
    }
});

/// A set that is to be counted, and what is known of it.
pub struct Standing {
    /// What is asked of Scrydex, as the ledger names it.
    pub query: Value,
    /// The newest count that is still current.
    pub source: Option<Value>,
    /// Whether it was asked for lately, or it is not known what came of it. It is not asked for again then.
    pub is_blocked: bool,
}

pub async fn standing(
    db: &impl Reads,
    environment: &str,
    count: &Count,
) -> Result<Standing, Error> {
    let query = paid::query(environment, count).ok_or(Error::State)?;
    let source = paid::current(db, environment, &query).await?;
    let is_blocked = source.is_none() && blocked(db, environment, &query).await?;
    Ok(Standing {
        query,
        source,
        is_blocked,
    })
}

/// `blocked` of `read-model/count-store.ts`.
async fn blocked(db: &impl Reads, environment: &str, query: &Value) -> Result<bool, Error> {
    let key = to_raw_value(query).and_then(|query| count_fingerprint(&query));
    let (slot, key) = (slot(environment), key.map_err(|_| Error::State)?);
    let latest = claimed(db, [slot.binding(), &key]).await?;
    Ok(latest.is_some_and(|latest| blocks_claim(&latest, paid::millis())))
}

/// The newest request for a count, and what came of it.
pub async fn claimed(
    db: &impl Reads,
    [slot, key]: [&str; 2],
) -> Result<Option<CountClaimLatestDebit>, Error> {
    let binds: [(&(dyn tokio_postgres::types::ToSql + Sync), Type); 2] =
        [(&slot, Type::TEXT), (&key, Type::TEXT)];
    let rows = db.read(&SQL.claimed, &binds).await?;
    let read = |row: &Row| {
        Ok(CountClaimLatestDebit {
            event_id: at(row, 0)?,
            recorded_at: at(row, 1)?,
            result: document(row, 2)?,
        })
    };
    rows.first().map(read).transpose()
}

fn document(row: &Row, column: usize) -> Result<Option<Box<RawValue>>, Error> {
    let text = at::<Option<String>>(row, column)?.map(RawValue::from_string);
    text.transpose().map_err(|_| Error::State)
}

pub async fn stored_quote(
    db: &impl Reads,
    [slot, quote]: [&str; 2],
) -> Result<Option<Box<RawValue>>, Error> {
    let binds: [(&(dyn tokio_postgres::types::ToSql + Sync), Type); 2] =
        [(&slot, Type::TEXT), (&quote, Type::TEXT)];
    let rows = db.read(&SQL.quote, &binds).await?;
    rows.first().map(|row| raw(row, 0)).transpose()
}

pub async fn results(
    db: &impl Reads,
    [slot, quote]: [&str; 2],
) -> Result<Vec<HistoricalResult>, Error> {
    let binds: [(&(dyn tokio_postgres::types::ToSql + Sync), Type); 2] =
        [(&slot, Type::TEXT), (&quote, Type::TEXT)];
    let rows = db.read(&SQL.results, &binds).await?;
    let read = |row: &Row| {
        Ok(HistoricalResult {
            query_key: at(row, 0)?,
            debit_id: at(row, 1)?,
            payload: raw(row, 2)?,
        })
    };
    rows.iter().map(read).collect()
}

pub async fn state(db: &impl Reads, quote: &str) -> Result<Option<QuoteStateRow>, Error> {
    let rows = db.read(&SQL.state, &[(&quote, Type::TEXT)]).await?;
    let read = |row: &Row| {
        let outcomes = at::<Option<String>>(row, 1)?;
        let outcomes = outcomes.map(|text| serde_json::from_str(&text));
        Ok(QuoteStateRow {
            approvals: number(row, 0)?,
            outcomes: outcomes
                .transpose()
                .map_err(|_| Error::State)?
                .unwrap_or_default(),
        })
    };
    rows.first().map(read).transpose()
}

pub async fn debits(
    db: &impl Reads,
    (slot, quote, most): (&str, &str, i64),
) -> Result<Vec<PreparationDebitRow>, Error> {
    let binds: [(&(dyn tokio_postgres::types::ToSql + Sync), Type); 3] = [
        (&slot, Type::TEXT),
        (&quote, Type::TEXT),
        (&most, Type::INT8),
    ];
    let rows = db.read(&SQL.debits, &binds).await?;
    let read = |row: &Row| {
        Ok(PreparationDebitRow {
            event_id: at(row, 0)?,
            scope_record_id: at(row, 1)?,
            count_kind: at(row, 2)?,
            query_key: at(row, 3)?,
            payload: raw(row, 4)?,
            recorded_at: at(row, 5)?,
            result: document(row, 6)?,
        })
    };
    rows.iter().map(read).collect()
}

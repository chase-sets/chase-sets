//! What Catalog knows of Scrydex, whose requests are paid for: how many cards or products it counted of
//! a set, and what the checks of the account said. All of it is read from Catalog's own rows.
use super::{Reads, at};
use catalog_scope_sync_count_quote::{
    CountAccountSlot, CurrentCount, LATEST_DEBIT_SQL, LatestDebit, LatestObservation,
    OPTION_CACHE_SQL, OptionCacheQuery, OptionCacheRow, ScrydexCountKind, ScrydexCountRequest,
    USAGE_AUTHORITY_SQL, USAGE_HISTORY_SQL, UsageAuthorityRow, UsageHistoryRow,
};
use chase_sets_catalog_sync_scope_planner::scrydex::{Count, Kind, PROVIDER};
use chase_sets_projection_runner::postgres::Error;
use serde_json::{Value, json, value::RawValue};
use std::{
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

/// Catalog's one revision of the account, `countAccountRevision`.
const REVISION: &str = "runtime";
pub const ISO: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

/// The shared statements, with their times and documents as text.
struct Statements {
    cache: String,
    debit: String,
    usage: String,
    history: String,
}
static SQL: LazyLock<Statements> = LazyLock::new(|| {
    let iso = |time: &str| format!("to_char({time} AT TIME ZONE 'UTC', {ISO})");
    Statements {
        cache: format!(
            "SELECT cache_key, provider_key, profile_key, profile_version, ingestion_unit_key,
                    query_kind, language_code, parent_value, items_json, item_count, total_count,
                    page_size, {}, {}, {} FROM ({OPTION_CACHE_SQL}) AS cache",
            iso("fetched_at"),
            iso("expires_at"),
            iso("stale_until"),
        ),
        debit: format!("SELECT event_id, result::text FROM ({LATEST_DEBIT_SQL}) AS debit"),
        usage: format!(
            "SELECT payload::text, folded_through FROM ({USAGE_AUTHORITY_SQL}) AS usage"
        ),
        history: format!(
            "SELECT history_position, payload::text, {}
             FROM ({USAGE_HISTORY_SQL}) AS history ORDER BY history_position::bigint",
            iso("recorded_at"),
        ),
    }
});

/// Whose account asks: that of the environment, as the counts are kept.
pub fn environment(variable: impl Fn(&str) -> Option<String>) -> String {
    let set = |name| {
        let value = variable(name)?;
        let value = chase_sets_projection_runner::js::trim(&value);
        (!value.is_empty()).then(|| value.to_owned())
    };
    set("DEPLOYMENT_ENVIRONMENT")
        .or_else(|| set("NODE_ENV"))
        .unwrap_or_else(|| "runtime".into())
}

pub fn slot(environment: &str) -> CountAccountSlot {
    CountAccountSlot::from_configuration(environment, REVISION)
}

/// The newest count of a set, where it is still current.
pub async fn current(
    db: &impl Reads,
    environment: &str,
    query: &Value,
) -> Result<Option<Value>, Error> {
    let slot = slot(environment);
    let wanted = CurrentCount::of(&slot, query).ok_or(Error::State)?;
    let started = millis();
    let cache = match wanted.cache() {
        Some(query) => cached(db, &query).await?.map(|row| (row, millis())),
        None => None,
    };
    let debit = latest(db, wanted.debit().bindings()).await?;
    Ok(wanted.answer(cache, &debit, started))
}

/// `scrydexCountQuery`
pub fn query(environment: &str, count: &Count) -> Option<Value> {
    let (kind, domain, what) = match count.kind {
        Kind::OnePieceCards => (ScrydexCountKind::OnePieceCards, "one-piece", "cards"),
        Kind::LorcanaCards => (ScrydexCountKind::LorcanaCards, "lorcana", "cards"),
        Kind::OnePieceSealed => (ScrydexCountKind::OnePieceSealed, "one-piece", "sealed"),
    };
    let request = ScrydexCountRequest::page_one(kind, &count.set)?;
    Some(json!({
        "environment": environment,
        "accountRevision": REVISION,
        "providerKey": PROVIDER,
        "productDomain": domain,
        "profileKey": count.profile_key,
        "profileVersion": count.profile_version,
        "unitKey": count.unit,
        "kind": what,
        "languageCode": count.language,
        "parentValue": count.set,
        "requestFingerprint": request.fingerprint().ok()?,
    }))
}

pub fn millis() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(0))
}

pub fn raw(row: &Row, column: usize) -> Result<Box<RawValue>, Error> {
    RawValue::from_string(at(row, column)?).map_err(|_| Error::State)
}

pub fn number(row: &Row, column: usize) -> Result<u64, Error> {
    at::<String>(row, column)?.parse().map_err(|_| Error::State)
}

async fn cached(
    db: &impl Reads,
    query: &OptionCacheQuery,
) -> Result<Option<OptionCacheRow>, Error> {
    let rows = db
        .read(&SQL.cache, &[(&query.binding(), Type::TEXT)])
        .await?;
    let read = |row: &Row| {
        Ok(OptionCacheRow {
            cache_key: at(row, 0)?,
            provider_key: at(row, 1)?,
            profile_key: at(row, 2)?,
            profile_version: at(row, 3)?,
            ingestion_unit_key: at(row, 4)?,
            query_kind: at(row, 5)?,
            language_code: at(row, 6)?,
            parent_value: at(row, 7)?,
            items: at(row, 8)?,
            item_count: at(row, 9)?,
            total_count: at(row, 10)?,
            page_size: at(row, 11)?,
            fetched_at: at(row, 12)?,
            expires_at: at(row, 13)?,
            stale_until: at(row, 14)?,
        })
    };
    rows.first().map(read).transpose()
}

pub async fn latest(db: &impl Reads, [slot, key]: [&str; 2]) -> Result<LatestObservation, Error> {
    let rows = db
        .read(&SQL.debit, &[(&slot, Type::TEXT), (&key, Type::TEXT)])
        .await?;
    let read = |row: &Row| -> Result<LatestDebit, Error> {
        let result = at::<Option<String>>(row, 1)?.map(RawValue::from_string);
        Ok(LatestDebit {
            event_id: at(row, 0)?,
            result: result.transpose().map_err(|_| Error::State)?,
        })
    };
    Ok(LatestObservation {
        read_at_ms: millis(),
        debit: rows.first().map(read).transpose()?,
    })
}

/// What was made of the checks of the account so far.
pub async fn usage(db: &impl Reads, slot: &str) -> Result<Option<UsageAuthorityRow>, Error> {
    let rows = db.read(&SQL.usage, &[(&slot, Type::TEXT)]).await?;
    let read = |row: &Row| {
        Ok(UsageAuthorityRow {
            payload: raw(row, 0)?,
            folded_through: at(row, 1)?,
        })
    };
    rows.first().map(read).transpose()
}

/// The checks that nothing was made of yet.
pub async fn usage_after(
    db: &impl Reads,
    slot: &str,
    after: &str,
) -> Result<Vec<UsageHistoryRow>, Error> {
    let after: i64 = after.parse().map_err(|_| Error::State)?;
    let binds: [(&(dyn ToSql + Sync), Type); 2] = [(&slot, Type::TEXT), (&after, Type::INT8)];
    let rows = db.read(&SQL.history, &binds).await?;
    let read = |row: &Row| {
        Ok(UsageHistoryRow {
            history_position: at(row, 0)?,
            payload: raw(row, 1)?,
            recorded_at: at(row, 2)?,
        })
    };
    rows.iter().map(read).collect()
}

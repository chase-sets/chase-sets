//! Fixed statements and transaction sequencing for the existing Catalog count
//! ledger. An admitted host still owns the pool, clock and event ID generator.

use std::future::Future;

use serde_json::{
    from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    AllocationRow, COUNT_FRESH_MS, CountAccountSlot, CountAttemptState, CountDebitBinding,
    CountOwnedQuote, NewCountQuote, QuoteOwner, QuoteRefused, count_fingerprint,
    fingerprint::Fields,
    preparation::valid_allocation_row,
    schema::{
        complete_evidence, count_query, instant_millis, one_of, shape, string, utc_millis_iso,
        valid_uuid,
    },
    verify_owned_quote,
};

pub const COUNT_LEDGER_LOCK_SQL: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub const COUNT_LEDGER_APPEND_SQL: &str = "INSERT INTO catalog_scope_sync_count_history (event_id, account_slot, event_kind, quote_id, query_key, debit_id, scope_record_id, count_kind, payload, recorded_at)
VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::timestamptz)";
pub const COUNT_LEDGER_OWNED_SQL: &str = crate::STORED_QUOTE_SQL;
pub const COUNT_LEDGER_APPROVAL_SQL: &str = "SELECT event_id FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND quote_id=$2 AND event_kind='approved' LIMIT 1";
pub const COUNT_LEDGER_DEBIT_ID_SQL: &str = "SELECT event_id FROM catalog_scope_sync_count_history
WHERE event_id=$1 AND account_slot=$2 AND quote_id=$3 AND query_key=$4 AND event_kind='debit'";
pub const COUNT_LEDGER_ALLOCATIONS_SQL: &str = crate::PREPARATION_ALLOCATIONS_SQL;

pub struct CountLedgerLock(String);

impl CountLedgerLock {
    pub fn binding(&self) -> &str {
        &self.0
    }
}

pub struct CountLedgerQuoteKey<'a>([&'a str; 2]);

impl CountLedgerQuoteKey<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        self.0
    }
    pub fn allocation_bindings(&self) -> (&str, Option<&str>, Option<i64>) {
        (self.0[0], Some(self.0[1]), None)
    }
}

pub struct CountResultDebitKey<'a>([&'a str; 4]);

impl CountResultDebitKey<'_> {
    pub fn bindings(&self) -> [&str; 4] {
        self.0
    }
}

pub struct CountLedgerAllocationRow {
    pub execution_id: String,
    pub allocation: AllocationRow,
}

pub struct CountLedgerEventStamp {
    pub event_id: String,
    pub now_unix_ms: i64,
}

pub struct CountLedgerAppend<'a> {
    event_id: String,
    slot: &'a str,
    kind: &'static str,
    quote_id: Option<&'a str>,
    query_key: Option<&'a str>,
    debit_id: Option<&'a str>,
    scope_id: Option<&'a str>,
    count_kind: Option<&'a str>,
    payload: &'a RawValue,
    recorded_at: String,
}

impl CountLedgerAppend<'_> {
    /// Values in SQL order. A typed driver must bind the last two as JSONB
    /// and timestamptz. Only debit events bind the target scope and count kind.
    pub fn bindings(&self) -> [Option<&str>; 10] {
        [
            Some(&self.event_id),
            Some(self.slot),
            Some(self.kind),
            self.quote_id,
            self.query_key,
            self.debit_id,
            self.scope_id,
            self.count_kind,
            Some(self.payload.get()),
            Some(&self.recorded_at),
        ]
    }
}

/// Methods are restricted to their named fixed SQL on one admitted session.
/// Dropping an unfinished transaction must roll back or discard the session.
pub trait CountLedgerTransaction<E> {
    fn lock_headroom(&mut self, statement: CountLedgerLock) -> impl Future<Output = Result<(), E>>;
    fn append_count_event(
        &mut self,
        event: CountLedgerAppend<'_>,
    ) -> impl Future<Output = Result<(), E>>;
    fn now_unix_ms(&self) -> i64;
    fn new_event_stamp(&mut self) -> Result<CountLedgerEventStamp, E>;
    /// An error is ambiguous; do not return success on the strength of SQL's reply.
    fn commit(self) -> impl Future<Output = Result<(), E>>;
    fn rollback(self) -> impl Future<Output = Result<(), E>>;
}

/// What a change of a quote reads besides.
pub trait CountLedgerWriteTransaction<E>: CountLedgerTransaction<E> {
    fn read_quote_payload(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, E>>;
    fn has_approval(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> impl Future<Output = Result<bool, E>>;
    fn has_result_debit(
        &mut self,
        key: CountResultDebitKey<'_>,
    ) -> impl Future<Output = Result<bool, E>>;
    fn read_allocations(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> impl Future<Output = Result<Vec<CountLedgerAllocationRow>, E>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountLedgerOperationError<E> {
    Refused,
    PeriodCap(Box<crate::CountPeriodDecision>),
    Storage(E),
}

impl<E> From<QuoteRefused> for CountLedgerOperationError<E> {
    fn from(_: QuoteRefused) -> Self {
        Self::Refused
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CountLedgerWriteError<E> {
    Operation(CountLedgerOperationError<E>),
    Commit(E),
    Rollback {
        operation: CountLedgerOperationError<E>,
        error: E,
    },
}

/// Store exactly the sealed issuance payload, with the same row shape as the
/// incumbent. No credit or approval is appended here.
pub async fn write_count_quote<E>(
    mut tx: impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    quote: NewCountQuote<'_>,
) -> Result<(), CountLedgerWriteError<E>> {
    let (id, payload) = quote.bindings();
    let result = append(&mut tx, slot, "quoted", id, None, None, payload).await;
    finish(tx, result).await
}

pub async fn write_count_approval<E>(
    mut tx: impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    quote: &CountOwnedQuote<'_>,
) -> Result<(), CountLedgerWriteError<E>> {
    let result = approval(&mut tx, slot, quote).await;
    finish(tx, result).await
}

async fn approval<E>(
    tx: &mut impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    quote: &CountOwnedQuote<'_>,
) -> Result<(), CountLedgerOperationError<E>> {
    lock(tx, slot).await?;
    let payload = load(tx, slot, quote.quote_id).await?;
    let stored = verify_owned_quote(payload.as_deref(), quote.quote_id, quote.owner)?;
    let fields: Fields<'_> = from_str(stored.get()).map_err(|_| QuoteRefused)?;
    let expires = string(fields["expiresAt"])
        .and_then(|value| instant_millis(&value))
        .ok_or(QuoteRefused)?;
    if expires < tx.now_unix_ms()
        || string(fields["fingerprint"]).as_deref() != Some(quote.request_fingerprint)
    {
        return Err(QuoteRefused.into());
    }
    if tx
        .has_approval(key(slot, quote.quote_id))
        .await
        .map_err(CountLedgerOperationError::Storage)?
    {
        return Ok(());
    }
    let approved = to_raw_value(
        &json!({"fingerprint":quote.request_fingerprint,"owner":quote.owner_fingerprint()}),
    )
    .map_err(|_| QuoteRefused)?;
    append(tx, slot, "approved", quote.quote_id, None, None, &approved).await
}

pub async fn write_count_result<E>(
    mut tx: impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    debit: &CountDebitBinding<'_>,
    debit_id: &str,
    result: &RawValue,
) -> Result<(), CountLedgerWriteError<E>> {
    let operation = record(&mut tx, slot, debit, debit_id, result).await;
    finish(tx, operation).await
}

async fn record<E>(
    tx: &mut impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    debit: &CountDebitBinding<'_>,
    debit_id: &str,
    result: &RawValue,
) -> Result<(), CountLedgerOperationError<E>> {
    if !valid_uuid(debit.quote_id)
        || !valid_uuid(debit_id)
        || !count_query(debit.query)
        || count_fingerprint(debit.query).ok().as_deref() != Some(debit.query_key)
        || !valid_result(result, debit.query_key, debit_id, tx.now_unix_ms())
    {
        return Err(QuoteRefused.into());
    }
    let bound = CountResultDebitKey([debit_id, slot.binding(), debit.quote_id, debit.query_key]);
    if !tx
        .has_result_debit(bound)
        .await
        .map_err(CountLedgerOperationError::Storage)?
    {
        return Err(QuoteRefused.into());
    }
    // Duplicate results still hit the existing one-result unique index; an
    // INSERT error cannot turn into an acknowledged result on retry.
    append(
        tx,
        slot,
        "result",
        debit.quote_id,
        Some(debit.query_key),
        Some(debit_id),
        result,
    )
    .await
}

pub(crate) fn valid_result(result: &RawValue, key: &str, debit_id: &str, now_ms: i64) -> bool {
    if let Some((_, evidence)) = complete_evidence(result) {
        let at = string(evidence["observedAt"]).and_then(|value| instant_millis(&value));
        let expires = string(evidence["expiresAt"]).and_then(|value| instant_millis(&value));
        return one_of(evidence["sourceId"], &[debit_id])
            && count_fingerprint(evidence["query"]).ok().as_deref() == Some(key)
            && at.zip(expires).is_some_and(|(at, expires)| {
                (at..=expires.min(at.saturating_add(COUNT_FRESH_MS))).contains(&now_ms)
            });
    }
    from_str::<Fields<'_>>(result.get()).is_ok_and(|fields| {
        shape(&fields, &["outcome", "evidence"], &[])
            && one_of(fields["outcome"], &["failed", "uncertain"])
            && fields["evidence"].get() == "null"
    })
}

pub async fn write_count_allocation_end<E>(
    mut tx: impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    quote_id: &str,
    owner: &QuoteOwner,
    execution_id: &str,
    state: CountAttemptState,
) -> Result<(), CountLedgerWriteError<E>> {
    let operation = close(&mut tx, slot, quote_id, owner, execution_id, state).await;
    finish(tx, operation).await
}

async fn close<E>(
    tx: &mut impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    quote_id: &str,
    owner: &QuoteOwner,
    execution_id: &str,
    state: CountAttemptState,
) -> Result<(), CountLedgerOperationError<E>> {
    lock(tx, slot).await?;
    let payload = load(tx, slot, quote_id).await?;
    verify_owned_quote(payload.as_deref(), quote_id, owner)?;
    let rows = tx
        .read_allocations(key(slot, quote_id))
        .await
        .map_err(CountLedgerOperationError::Storage)?;
    let [row] = rows.as_slice() else {
        return Err(QuoteRefused.into());
    };
    if row.execution_id != execution_id
        || !valid_uuid(execution_id)
        || row.allocation.quote_id.as_deref() != Some(quote_id)
        || !valid_allocation_row(&row.allocation)
    {
        return Err(QuoteRefused.into());
    }
    if row.allocation.ended_at.is_some() {
        return Ok(());
    }
    let state = match state {
        CountAttemptState::Complete => "complete",
        CountAttemptState::Failed => "failed",
        CountAttemptState::Uncertain => "uncertain",
    };
    let end = to_raw_value(&json!({
        "schemaVersion":"catalog-count-quote-allocation-end/v1", "executionId":execution_id, "state":state
    })).map_err(|_| QuoteRefused)?;
    append(tx, slot, "allocation-ended", quote_id, None, None, &end).await
}

pub(crate) fn key<'a>(slot: &'a CountAccountSlot, quote_id: &'a str) -> CountLedgerQuoteKey<'a> {
    CountLedgerQuoteKey([slot.binding(), quote_id])
}

pub(crate) async fn lock<E>(
    tx: &mut impl CountLedgerTransaction<E>,
    slot: &CountAccountSlot,
) -> Result<(), CountLedgerOperationError<E>> {
    tx.lock_headroom(CountLedgerLock(format!("catalog-count:{}", slot.binding())))
        .await
        .map_err(CountLedgerOperationError::Storage)
}

pub(crate) async fn load<E>(
    tx: &mut impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    quote_id: &str,
) -> Result<Option<Box<RawValue>>, CountLedgerOperationError<E>> {
    tx.read_quote_payload(key(slot, quote_id))
        .await
        .map_err(CountLedgerOperationError::Storage)
}

async fn append<E>(
    tx: &mut impl CountLedgerWriteTransaction<E>,
    slot: &CountAccountSlot,
    kind: &'static str,
    quote_id: &str,
    query_key: Option<&str>,
    debit_id: Option<&str>,
    payload: &RawValue,
) -> Result<(), CountLedgerOperationError<E>> {
    append_event(
        tx,
        slot,
        kind,
        Some(quote_id),
        EventKeys {
            query_key,
            debit_id,
            scope_id: None,
            count_kind: None,
        },
        payload,
    )
    .await
    .map(drop)
}

#[derive(Default)]
pub(crate) struct EventKeys<'a> {
    pub(crate) query_key: Option<&'a str>,
    pub(crate) debit_id: Option<&'a str>,
    pub(crate) scope_id: Option<&'a str>,
    pub(crate) count_kind: Option<&'a str>,
}

pub(crate) async fn append_event<E>(
    tx: &mut impl CountLedgerTransaction<E>,
    slot: &CountAccountSlot,
    kind: &'static str,
    quote_id: Option<&str>,
    keys: EventKeys<'_>,
    payload: &RawValue,
) -> Result<String, CountLedgerOperationError<E>> {
    let stamp = tx
        .new_event_stamp()
        .map_err(CountLedgerOperationError::Storage)?;
    if !valid_uuid(&stamp.event_id) || stamp.event_id.as_bytes()[14] != b'4' {
        return Err(QuoteRefused.into());
    }
    let recorded_at = utc_millis_iso(stamp.now_unix_ms).ok_or(QuoteRefused)?;
    let id = stamp.event_id.clone();
    tx.append_count_event(CountLedgerAppend {
        event_id: stamp.event_id,
        slot: slot.binding(),
        kind,
        quote_id,
        query_key: keys.query_key,
        debit_id: keys.debit_id,
        scope_id: keys.scope_id,
        count_kind: keys.count_kind,
        payload,
        recorded_at,
    })
    .await
    .map_err(CountLedgerOperationError::Storage)?;
    Ok(id)
}

pub(crate) async fn finish<T, E>(
    tx: impl CountLedgerTransaction<E>,
    result: Result<T, CountLedgerOperationError<E>>,
) -> Result<T, CountLedgerWriteError<E>> {
    match result {
        Ok(value) => {
            tx.commit().await.map_err(CountLedgerWriteError::Commit)?;
            Ok(value)
        }
        Err(operation) => match tx.rollback().await {
            Ok(()) => Err(CountLedgerWriteError::Operation(operation)),
            Err(error) => Err(CountLedgerWriteError::Rollback { operation, error }),
        },
    }
}

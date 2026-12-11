use std::future::Future;

use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CountAccountSlot, ObservedCountAuthority, QuoteId, QuoteOwner, ReadRetainedQuoteError,
    RetainedQuoteReads,
    billing_period::{BillingPeriod, PeriodSnapshot, billing_period},
    count_fingerprint,
    fingerprint::{Fields, canonical_object},
    read_retained_quote,
    schema::{
        complete_evidence, count_query, hex64, instant_millis, nonempty, one_of, shape, string,
        valid_uuid,
    },
};

pub const USAGE_SNAPSHOT_SQL: &str =
    "SELECT event_id,payload,recorded_at FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND event_kind='usage' ORDER BY position DESC LIMIT 1";

pub const USAGE_TOTALS_SQL: &str = "SELECT
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='debit'
  AND recorded_at > $2::timestamptz)::text AS debits,
COALESCE((SELECT sum(GREATEST(0,(budget->'creditedProviderRequestLimits'->>'scrydex')::bigint))
  FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
  OR updated_at > $2::timestamptz),0)::text AS reserved";

pub const PREPARATION_ALLOCATIONS_SQL: &str = "SELECT a.event_id,a.quote_id,a.payload,a.recorded_at,
(SELECT count(*) FROM catalog_scope_sync_count_history d
  WHERE d.account_slot=a.account_slot AND d.quote_id=a.quote_id AND d.event_kind='debit')::text AS converted,
(SELECT min(e.recorded_at) FROM catalog_scope_sync_count_history e
  WHERE e.account_slot=a.account_slot AND e.quote_id=a.quote_id AND e.event_kind='allocation-ended') AS ended_at
FROM catalog_scope_sync_count_history a
WHERE a.account_slot=$1 AND a.event_kind='allocated'
  AND ($2::text IS NULL OR a.quote_id=$2) AND ($3::timestamptz IS NULL OR a.recorded_at >= $3::timestamptz)
ORDER BY a.position";

pub const PREPARATION_DEBITS_SQL: &str = "SELECT d.event_id,d.scope_record_id,d.count_kind,d.query_key,d.payload,d.recorded_at,r.payload AS result
FROM catalog_scope_sync_count_history d
LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result' AND r.account_slot=d.account_slot
WHERE d.account_slot=$1 AND d.quote_id=$2 AND d.event_kind='debit' ORDER BY d.position LIMIT $3";

const MAX_DEBITS: usize = 10_000;
pub(crate) const SAFE_INTEGER: u64 = 9_007_199_254_740_991;
pub(crate) const USAGE_LAG_MS: i64 = 1_800_000;
pub(crate) const ALLOCATION_WINDOW_MS: i64 = 1_800_000;
const USAGE_FRESHNESS_MS: i64 = 900_000;

pub struct UsageSnapshotQuery<'a>(pub(crate) &'a str);
pub struct UsageTotalsQuery<'a>(pub(crate) &'a str, pub(crate) Option<i64>);
pub struct PreparationAllocationsQuery<'a>(pub(crate) &'a str, pub(crate) AllocationScope<'a>);
pub struct PreparationDebitsQuery<'a>(&'a str, QuoteId<'a>);

pub(crate) enum AllocationScope<'a> {
    Recent(i64),
    Quote(QuoteId<'a>),
}

impl UsageSnapshotQuery<'_> {
    pub fn bindings(&self) -> [&str; 1] {
        [self.0]
    }
}

impl UsageTotalsQuery<'_> {
    /// The second binding is a nullable timestamp in Unix milliseconds.
    pub fn bindings(&self) -> (&str, Option<i64>) {
        (self.0, self.1)
    }
}

impl PreparationAllocationsQuery<'_> {
    /// The third binding is a nullable timestamp in Unix milliseconds.
    pub fn bindings(&self) -> (&str, Option<&str>, Option<i64>) {
        match self.1 {
            AllocationScope::Recent(since) => (self.0, None, Some(since)),
            AllocationScope::Quote(id) => (self.0, Some(id.0), None),
        }
    }
}

impl PreparationDebitsQuery<'_> {
    pub fn bindings(&self) -> (&str, &str, i64) {
        (self.0, self.1.0, MAX_DEBITS as i64 + 1)
    }
}

pub struct UsageTotals {
    pub debits: u64,
    pub reserved: u64,
}

pub struct AllocationRow {
    pub quote_id: Option<String>,
    pub payload: Box<RawValue>,
    pub converted: u64,
    /// These database timestamps are decoded to the Date.toISOString wire.
    pub recorded_at: String,
    pub ended_at: Option<String>,
}

pub struct PreparationDebitRow {
    pub event_id: String,
    pub scope_record_id: Option<String>,
    pub count_kind: Option<String>,
    pub query_key: Option<String>,
    pub payload: Box<RawValue>,
    /// The database timestamp decoded to the Date.toISOString wire.
    pub recorded_at: String,
    pub result: Option<Box<RawValue>>,
}

/// Extends the ordinary read with only the fixed retained-ledger SELECTs.
pub trait PreparationReads: RetainedQuoteReads {
    fn usage_snapshot(
        &mut self,
        query: UsageSnapshotQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send;

    fn usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<UsageTotals>, Self::Error>> + Send;

    fn allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<AllocationRow>, Self::Error>> + Send;

    fn quote_debits(
        &mut self,
        query: PreparationDebitsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<PreparationDebitRow>, Self::Error>> + Send;
}

/// The three retained usage ledger reads, without quote or write authority.
pub trait CountUsageReads<E> {
    fn retained_usage_snapshot(
        &mut self,
        query: UsageSnapshotQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, E>> + Send;

    fn retained_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<UsageTotals>, E>> + Send;

    fn retained_recent_allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<AllocationRow>, E>> + Send;
}

impl<R: PreparationReads> CountUsageReads<R::Error> for R {
    fn retained_usage_snapshot(
        &mut self,
        query: UsageSnapshotQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, R::Error>> + Send {
        self.usage_snapshot(query)
    }

    fn retained_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<UsageTotals>, R::Error>> + Send {
        self.usage_totals(query)
    }

    fn retained_recent_allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<AllocationRow>, R::Error>> + Send {
        self.allocations(query)
    }
}

/// The incumbent authority result: missing or unusable evidence is unknown,
/// while known exhausted/overcommitted usage is allowed with zero headroom.
/// This read is not an admission; a future debit must recheck under its lock.
pub async fn read_retained_count_authority<E, R: CountUsageReads<E>>(
    reads: &mut R,
    slot: &CountAccountSlot,
    now_ms: impl FnOnce() -> i64,
) -> Result<ObservedCountAuthority, ReadRetainedQuoteError<E>> {
    let ledger = read_usage_ledger(reads, slot, || Some(now_ms())).await?;
    let usage = ledger.payload.as_deref().and_then(usage_snapshot);
    let nil = from_str("null")?;
    let headroom = usable_headroom(
        usage.as_ref(),
        ledger.totals.as_ref(),
        &ledger.recent,
        ledger.at_millis,
    )
    .map(|available| available as u32);
    Ok(ObservedCountAuthority {
        fingerprint: count_fingerprint(usage.as_ref().map_or(nil, |snapshot| snapshot.raw))?,
        headroom,
        allowed: headroom.is_some(),
    })
}

/// A staging-only read of an owned quote. The clock supplies the store's
/// current ISO timestamp at each boundary (after usage, then after debits).
pub async fn read_preparation_quote<R: PreparationReads>(
    reads: &mut R,
    slot: &CountAccountSlot,
    owner: &QuoteOwner,
    id: QuoteId<'_>,
    mut now: impl FnMut() -> String,
) -> Result<Box<RawValue>, ReadRetainedQuoteError<R::Error>> {
    if !slot.permits_preparation {
        return Err(ReadRetainedQuoteError::Refused);
    }
    let quote = read_retained_quote(reads, slot, owner, id).await?;
    let mut at = String::new();
    let current = read_usage_ledger(reads, slot, || {
        at = now();
        instant_millis(&at)
    })
    .await?;
    let at_millis = current.at_millis;
    let current = current.authority(&at)?;
    let slot = slot.fingerprint.as_str();
    let held = reads
        .allocations(PreparationAllocationsQuery(
            slot,
            AllocationScope::Quote(id),
        ))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let admission = admission(&held, at_millis);
    let rows = reads
        .quote_debits(PreparationDebitsQuery(slot, id))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let debits = debits(id, rows, now())?;
    let view = to_raw_value(&json!({
        "schemaVersion": "catalog-count-quote-preparation-view/v1",
        "currentAuthority": current,
        "admission": admission,
        "debits": debits,
    }))?;
    let mut view: Fields<'_> = from_str(view.get())?;
    // Keep the quote raw: going through serde_json::Value would parse numbers
    // in its open selection with Rust's representation instead of the original.
    view.insert("quote".to_owned(), &quote);
    Ok(RawValue::from_string(canonical_object(view)?)?)
}

struct UsageLedger {
    payload: Option<Box<RawValue>>,
    totals: Option<UsageTotals>,
    recent: Vec<AllocationRow>,
    at_millis: i64,
}

impl UsageLedger {
    fn authority(&self, read_at: &str) -> Result<Value, serde_json::Error> {
        let usage = self.payload.as_deref().and_then(usage_snapshot);
        let net = usable_headroom(
            usage.as_ref(),
            self.totals.as_ref(),
            &self.recent,
            self.at_millis,
        );
        let absent: &RawValue = from_str("null")?;
        Ok(json!({
            "readAt": read_at,
            "usageFingerprint": count_fingerprint(usage.as_ref().map_or(absent, |snap| snap.raw))?,
            "usageObservedAt": usage.as_ref().and_then(|snap| snap.observed_at.as_deref()),
            "state": if net.is_some() { "allowed" } else { "unknown" },
            "headroom": net,
        }))
    }
}

pub(crate) struct PlanningHeadroom {
    pub(crate) observed_at_ms: i64,
    pub(crate) expires_at_ms: i64,
    pub(crate) available: u64,
}

pub(crate) async fn read_planning_headroom<R: PreparationReads>(
    reads: &mut R,
    slot: &CountAccountSlot,
    now_ms: impl FnOnce() -> i64,
) -> Result<Option<PlanningHeadroom>, ReadRetainedQuoteError<R::Error>> {
    let ledger = read_usage_ledger(reads, slot, || Some(now_ms())).await?;
    let usage = ledger.payload.as_deref().and_then(usage_snapshot);
    Ok((|| {
        let available = usable_headroom(
            usage.as_ref(),
            ledger.totals.as_ref(),
            &ledger.recent,
            ledger.at_millis,
        )?;
        let observed_at_ms = usage?.observed_millis?;
        (available > 0).then_some(PlanningHeadroom {
            observed_at_ms,
            expires_at_ms: observed_at_ms.checked_add(USAGE_FRESHNESS_MS)?,
            available,
        })
    })())
}

async fn read_usage_ledger<E, R: CountUsageReads<E>>(
    reads: &mut R,
    slot: &CountAccountSlot,
    after_usage: impl FnOnce() -> Option<i64>,
) -> Result<UsageLedger, ReadRetainedQuoteError<E>> {
    let slot = slot.binding();
    let raw_usage = reads
        .retained_usage_snapshot(UsageSnapshotQuery(slot))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let at_millis = after_usage().ok_or(ReadRetainedQuoteError::InvalidProjection)?;
    let usage = raw_usage.as_deref().and_then(usage_snapshot);
    let totals = reads
        .retained_usage_totals(UsageTotalsQuery(
            slot,
            usage
                .as_ref()
                .and_then(|usage| usage.observed_millis)
                .and_then(|ms| ms.checked_sub(USAGE_LAG_MS)),
        ))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    let recent = reads
        .retained_recent_allocations(PreparationAllocationsQuery(
            slot,
            AllocationScope::Recent(
                at_millis
                    .checked_sub(ALLOCATION_WINDOW_MS)
                    .ok_or(ReadRetainedQuoteError::InvalidProjection)?,
            ),
        ))
        .await
        .map_err(ReadRetainedQuoteError::Store)?;
    Ok(UsageLedger {
        payload: raw_usage,
        totals,
        recent,
        at_millis,
    })
}

pub(crate) struct Usage<'a> {
    pub(crate) raw: &'a RawValue,
    observed_at: Option<String>,
    pub(crate) observed_millis: Option<i64>,
    remaining: Option<u64>,
    total: Option<u64>,
    checked: bool,
    period: Option<BillingPeriod>,
}

impl Usage<'_> {
    pub(crate) fn into_period_snapshot(self) -> PeriodSnapshot {
        PeriodSnapshot {
            allowance: self.total.filter(|_| self.checked),
            balance: self.remaining,
            observed_at: self.observed_at,
            period: self.period,
        }
    }
}

pub(crate) fn bounded_integer(raw: &RawValue, min: u64, max: u64) -> Option<u64> {
    let value: f64 = raw.get().parse().ok()?;
    (value.fract() == 0.0 && value >= min as f64 && value <= max as f64).then_some(value as u64)
}

fn nullable_credits(raw: &RawValue) -> Option<Option<u64>> {
    if raw.get() == "null" {
        Some(None)
    } else {
        bounded_integer(raw, 0, i32::MAX as u64).map(Some)
    }
}

pub(crate) fn usage_snapshot(raw: &RawValue) -> Option<Usage<'_>> {
    let fields: Fields<'_> = from_str(raw.get()).ok()?;
    if !shape(
        &fields,
        &[
            "remainingCredits",
            "totalCredits",
            "observedAt",
            "attemptState",
        ],
        &["billingPeriod"],
    ) || !one_of(
        fields["attemptState"],
        &["checked", "unavailable", "not-configured"],
    ) {
        return None;
    }
    let observed = fields["observedAt"];
    let (observed_at, observed_millis) = if observed.get() == "null" {
        (None, None)
    } else {
        let timestamp = string(observed)?;
        let millis = instant_millis(&timestamp)?;
        (Some(timestamp), Some(millis))
    };
    Some(Usage {
        raw,
        observed_at,
        observed_millis,
        remaining: nullable_credits(fields["remainingCredits"])?,
        total: nullable_credits(fields["totalCredits"])?,
        checked: one_of(fields["attemptState"], &["checked"]),
        period: match fields
            .get("billingPeriod")
            .filter(|raw| raw.get() != "null")
        {
            Some(raw) => Some(billing_period(raw)?),
            None => None,
        },
    })
}

pub(crate) struct Allocation<'a> {
    row: &'a AllocationRow,
    pub(crate) planned: u64,
    expiry: i64,
}

impl Allocation<'_> {
    pub(crate) fn active(&self, at: i64) -> bool {
        self.row.ended_at.is_none() && self.expiry >= at
    }
}

pub(crate) fn valid_allocation(row: &AllocationRow) -> Option<Allocation<'_>> {
    let fields: Fields<'_> = from_str(row.payload.get()).ok()?;
    if row.quote_id.as_deref().is_none_or(str::is_empty)
        || row.converted > SAFE_INTEGER
        || !shape(
            &fields,
            &[
                "schemaVersion",
                "admission",
                "plannedCredits",
                "quoteFingerprint",
                "authorityFingerprint",
                "expiresAt",
            ],
            &[],
        )
        || !one_of(
            fields["schemaVersion"],
            &["catalog-count-quote-allocation/v1"],
        )
        || !one_of(fields["admission"], &["whole-quote"])
        || !hex64(fields["quoteFingerprint"])
        || !nonempty(fields["authorityFingerprint"])
    {
        return None;
    }
    Some(Allocation {
        row,
        planned: bounded_integer(fields["plannedCredits"], 1, MAX_DEBITS as u64)?,
        expiry: instant_millis(&string(fields["expiresAt"])?)?,
    })
}

pub(crate) fn valid_allocation_row(row: &AllocationRow) -> bool {
    valid_allocation(row).is_some()
}

fn usable_headroom(
    usage: Option<&Usage<'_>>,
    totals: Option<&UsageTotals>,
    recent: &[AllocationRow],
    at_millis: i64,
) -> Option<u64> {
    signed_headroom(usage, totals, recent, at_millis).map(|net| net.max(0) as u64)
}

pub(crate) fn signed_headroom(
    usage: Option<&Usage<'_>>,
    totals: Option<&UsageTotals>,
    recent: &[AllocationRow],
    at_millis: i64,
) -> Option<i128> {
    let usage = usage?;
    let age = at_millis.checked_sub(usage.observed_millis?)?;
    let remaining = usage.remaining?;
    let total = usage.total?;
    let totals = totals?;
    if !(0..=USAGE_FRESHNESS_MS).contains(&age)
        || !usage.checked
        || remaining > total
        || totals.debits > SAFE_INTEGER
        || totals.reserved > SAFE_INTEGER
    {
        return None;
    }
    let held = recent.iter().try_fold(0_u128, |sum, row| {
        let allocation = valid_allocation(row)?;
        let remaining = if allocation.active(at_millis) {
            allocation.planned.saturating_sub(row.converted)
        } else {
            0
        };
        Some(sum + u128::from(remaining))
    })?;
    let committed = u128::from(totals.debits) + u128::from(totals.reserved) + held;
    Some(i128::from(remaining) - i128::try_from(committed).ok()?)
}

fn admission(rows: &[AllocationRow], at: i64) -> Value {
    let (state, allocation) = match rows {
        [] => ("none", None),
        [row] => match valid_allocation(row) {
            Some(alloc) if row.ended_at.is_some() => ("ended", Some(alloc)),
            Some(alloc) if alloc.active(at) => ("active", Some(alloc)),
            Some(alloc) => ("expired", Some(alloc)),
            None => ("active", None),
        },
        _ => ("active", None),
    };
    let allocation = allocation.as_ref();
    json!({
        "state": state,
        "plannedCredits": allocation.map(|a| a.planned),
        "admittedAt": allocation.map(|a| &a.row.recorded_at),
        "endedAt": allocation.and_then(|a| a.row.ended_at.as_deref()),
    })
}

fn project_debit(id: QuoteId<'_>, row: &PreparationDebitRow) -> Option<Value> {
    let debit: Fields<'_> = from_str(row.payload.get()).ok()?;
    let kind = row.count_kind.as_deref()?;
    let scope = row
        .scope_record_id
        .as_deref()
        .filter(|value| !value.is_empty())?;
    let key = row.query_key.as_deref()?;
    if !valid_uuid(&row.event_id)
        || !matches!(kind, "cards" | "sealed")
        || instant_millis(&row.recorded_at).is_none()
        || !shape(&debit, &["query", "credits"], &[])
        || bounded_integer(debit["credits"], 1, 1).is_none()
        || !count_query(debit["query"])
        || count_fingerprint(debit["query"]).ok()?.as_str() != key
    {
        return None;
    }
    let query: Fields<'_> = from_str(debit["query"].get()).ok()?;
    if !one_of(query["kind"], &[kind]) {
        return None;
    }
    let (outcome, observed_at, expires_at) =
        match row.result.as_deref().filter(|raw| raw.get() != "null") {
            None => ("acquiring", None, None),
            Some(raw) => {
                if let Some((_, evidence)) = complete_evidence(raw) {
                    if !one_of(evidence["sourceId"], &[row.event_id.as_str()]) {
                        return None;
                    }
                    (
                        "complete",
                        string(evidence["observedAt"]),
                        string(evidence["expiresAt"]),
                    )
                } else {
                    let fields: Fields<'_> = from_str(raw.get()).ok()?;
                    if !shape(&fields, &["outcome", "evidence"], &[])
                        || fields["evidence"].get() != "null"
                    {
                        return None;
                    }
                    let outcome = if one_of(fields["outcome"], &["failed"]) {
                        "failed"
                    } else if one_of(fields["outcome"], &["uncertain"]) {
                        "uncertain"
                    } else {
                        return None;
                    };
                    (outcome, None, None)
                }
            }
        };
    Some(json!({
        "quoteId": id.0, "scopeRecordId": scope, "kind": kind, "queryFingerprint": key,
        "debitId": row.event_id, "credits": 1, "debitedAt": row.recorded_at, "outcome": outcome,
        "observedAt": observed_at, "expiresAt": expires_at,
    }))
}

fn debits<E>(
    id: QuoteId<'_>,
    rows: Vec<PreparationDebitRow>,
    read_at: String,
) -> Result<Value, ReadRetainedQuoteError<E>> {
    if instant_millis(&read_at).is_none() {
        return Err(ReadRetainedQuoteError::InvalidProjection);
    }
    let mut reason = (rows.len() > MAX_DEBITS).then_some("overflow");
    let mut projected = Vec::with_capacity(rows.len().min(MAX_DEBITS));
    for row in rows.iter().take(MAX_DEBITS) {
        if let Some(debit) = project_debit(id, row) {
            projected.push(debit);
        } else {
            reason.get_or_insert("invalid-row");
        }
    }
    let fingerprint = if reason.is_some() {
        None
    } else {
        let projected_json = to_raw_value(&projected)?;
        Some(count_fingerprint(&projected_json)?)
    };
    Ok(json!({
        "status": if reason.is_some() { "unknown" } else { "complete" },
        "reason": reason,
        "readAt": read_at,
        "fingerprint": fingerprint,
        "rows": projected,
    }))
}

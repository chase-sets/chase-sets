//! Locked capacity admission and debit claim for the existing Catalog ledger.

use std::future::Future;

use serde_json::{
    from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    AllocationRow, COUNT_FRESH_MS, CountAccountSlot, CountDebitBinding, CountDebitClaim,
    CountDebitMode, CountLedgerQuoteKey, CountLedgerWriteTransaction, CountOwnedQuote,
    CountPeriodDecision, CountPeriodGate, CountWholeReservation, ObservedCountAuthority,
    PreparationAllocationsQuery, QuoteOwner, QuoteRefused, UsageSnapshotQuery, UsageTotals,
    UsageTotalsQuery,
    billing_period::{PeriodSnapshot, billing_period, decide_period},
    capture_journal::bootstrap_planned_credits,
    count_fingerprint,
    fingerprint::Fields,
    ledger_writes::{
        CountLedgerOperationError, CountLedgerWriteError, EventKeys, append_event, finish, key,
        load, lock, valid_result,
    },
    preparation::{
        ALLOCATION_WINDOW_MS, AllocationScope, SAFE_INTEGER, USAGE_LAG_MS, signed_headroom,
        usage_snapshot, valid_allocation,
    },
    schema::{complete_evidence, count_query, instant_millis, one_of, shape, string, valid_uuid},
    verify_owned_quote,
};

pub const COUNT_LEDGER_EXECUTIONS_SQL: &str =
    "SELECT count(*)::text AS events FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND quote_id=$2 AND event_kind IN ('approved','debit','allocated')";
pub const COUNT_LEDGER_ORDINARY_DEBITS_SQL: &str =
    "SELECT count(*)::text AS recorded FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND quote_id=$2 AND event_kind='debit'";
pub const COUNT_LEDGER_SEALED_APPROVAL_SQL: &str = "SELECT event_id FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND quote_id=$2 AND event_kind='approved' AND payload->>'fingerprint'=$3 LIMIT 1";
pub const COUNT_LEDGER_CLAIM_SPEND_SQL: &str = "SELECT count(*)::text AS aggregate,
count(*) FILTER (WHERE scope_record_id=$3)::text AS per_set,
count(*) FILTER (WHERE scope_record_id=$3 AND count_kind=$4)::text AS per_kind
FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND quote_id=$2 AND event_kind='debit'";
pub const COUNT_LEDGER_CLAIM_LATEST_SQL: &str = crate::LATEST_DEBIT_SQL;
pub const COUNT_LEDGER_PERIOD_CREDITS_SQL: &str = "SELECT count(*)::text AS credits,
  (SELECT count(*) FROM catalog_scope_sync_count_history d
    WHERE d.account_slot=$3 AND d.event_kind='debit' AND d.recorded_at <= $2::timestamptz
    AND d.recorded_at >= $4::timestamptz
    AND NOT EXISTS (SELECT 1 FROM catalog_scope_sync_count_history r
      WHERE r.debit_id=d.event_id AND r.event_kind='result' AND r.payload->>'outcome'='complete'))::text AS uncertain
FROM
  (SELECT DISTINCT ON (run_id) run_id,payload FROM catalog_scope_sync_count_capture_history ORDER BY run_id,position DESC) r,
  LATERAL jsonb_array_elements(r.payload->'sends') s
WHERE r.run_id<>$1 AND s->>'category'='usage'
AND ((s->>'debitedAt')::timestamptz > $2::timestamptz
  OR (s->>'status' IS NULL AND (s->>'debitedAt')::timestamptz >= $4::timestamptz))";

pub struct CountSealedApproval<'a>([&'a str; 3]);
pub struct CountClaimSpendKey<'a>([&'a str; 4]);
pub struct CountClaimLatestKey<'a>([&'a str; 2]);
pub struct CountPeriodCreditsKey<'a> {
    run_id: &'a str,
    unreflected_since: Option<i64>,
    slot: &'a str,
    period_start: Option<&'a str>,
}

impl CountSealedApproval<'_> {
    pub fn bindings(&self) -> [&str; 3] {
        self.0
    }
}
impl CountClaimSpendKey<'_> {
    pub fn bindings(&self) -> [&str; 4] {
        self.0
    }
}
impl CountClaimLatestKey<'_> {
    pub fn bindings(&self) -> [&str; 2] {
        self.0
    }
}
impl CountPeriodCreditsKey<'_> {
    /// The lag cutoff is in Unix milliseconds. Preserve the original ISO
    /// period start for SQL, which compares at PostgreSQL's precision.
    pub fn bindings(&self) -> (&str, Option<i64>, &str, Option<&str>) {
        (
            self.run_id,
            self.unreflected_since,
            self.slot,
            self.period_start,
        )
    }
}

pub struct CountClaimSpend {
    pub aggregate: u64,
    pub per_scope: u64,
    pub per_kind: u64,
}

pub struct CountClaimLatestDebit {
    pub event_id: String,
    pub recorded_at: String,
    pub result: Option<Box<RawValue>>,
}

pub struct CountPeriodCredits {
    pub credits: u64,
    pub uncertain: u64,
}

/// All reads use the one headroom-locked session. Execute only the fixed
/// statements and decode their named columns; no policy decisions in the port.
pub trait CountLedgerAdmissionTransaction<E>: CountLedgerWriteTransaction<E> {
    fn count_executions(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> impl Future<Output = Result<u64, E>>;
    fn count_ordinary_debits(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> impl Future<Output = Result<u64, E>>;
    fn has_sealed_approval(
        &mut self,
        key: CountSealedApproval<'_>,
    ) -> impl Future<Output = Result<bool, E>>;
    fn read_claim_spend(
        &mut self,
        key: CountClaimSpendKey<'_>,
    ) -> impl Future<Output = Result<Option<CountClaimSpend>, E>>;
    fn read_claim_latest(
        &mut self,
        key: CountClaimLatestKey<'_>,
    ) -> impl Future<Output = Result<Option<CountClaimLatestDebit>, E>>;

    fn read_usage_snapshot(
        &mut self,
        key: UsageSnapshotQuery<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, E>>;
    fn read_usage_totals(
        &mut self,
        key: UsageTotalsQuery<'_>,
    ) -> impl Future<Output = Result<Option<UsageTotals>, E>>;
    fn read_recent_allocations(
        &mut self,
        key: PreparationAllocationsQuery<'_>,
    ) -> impl Future<Output = Result<Vec<AllocationRow>, E>>;

    fn read_period_credits(
        &mut self,
        key: CountPeriodCreditsKey<'_>,
    ) -> impl Future<Output = Result<Option<CountPeriodCredits>, E>>;
}

pub async fn write_count_reservation<E, T: CountLedgerAdmissionTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    quote: &CountOwnedQuote<'_>,
    expected: &ObservedCountAuthority,
    period: Option<&CountPeriodGate<'_>>,
) -> Result<CountWholeReservation, CountLedgerWriteError<E>> {
    let operation = reserve(&mut tx, slot, quote, expected, period).await;
    finish(tx, operation).await
}

pub async fn check_count_ordinary_period<E, T: CountLedgerAdmissionTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    quote: &CountOwnedQuote<'_>,
    period: &CountPeriodGate<'_>,
) -> Result<Box<RawValue>, CountLedgerWriteError<E>> {
    let operation = async {
        lock(&mut tx, slot).await?;
        let payload = load(&mut tx, slot, quote.quote_id).await?;
        let fields = owned(&payload, quote.quote_id, quote.owner)?;
        let debits = tx
            .count_ordinary_debits(key(slot, quote.quote_id))
            .await
            .map_err(CountLedgerOperationError::Storage)?;
        if debits > SAFE_INTEGER || !one_of(fields["fingerprint"], &[quote.request_fingerprint]) {
            return Err(QuoteRefused.into());
        }
        let cap = number(fields["cap"])?;
        admit_period(
            &mut tx,
            slot,
            period,
            u64::from(cap).saturating_sub(debits) as u32,
        )
        .await
    }
    .await;
    finish(tx, operation).await
}

/// The caller can dispatch only on an acknowledged committed debit. A storage
/// or commit error must not be treated as a debit ID or retried automatically.
pub async fn write_count_claim<E, T: CountLedgerAdmissionTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    owner: &QuoteOwner,
    target: &CountDebitBinding<'_>,
    mode: CountDebitMode<'_, CountPeriodGate<'_>>,
) -> Result<CountDebitClaim, CountLedgerWriteError<E>> {
    let operation = claim(&mut tx, slot, owner, target, mode).await;
    finish(tx, operation).await
}

struct LockedUsage {
    at: i64,
    fingerprint: String,
    net: Option<i128>,
    unreflected_since: Option<i64>,
    period: PeriodSnapshot,
}

/// A redacted result from the admitted Scrydex usage producer. This does
/// not contain its transport payload or grant permission to make a request.
pub struct ScrydexCountUsageObservation<'a> {
    pub total_credits: Option<u64>,
    pub remaining_credits: Option<u64>,
    pub observed_at: Option<&'a str>,
    pub billing_period: Option<&'a RawValue>,
    pub attempt: CountUsageObservationAttempt,
}

#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CountUsageObservationAttempt {
    Checked,
    Unavailable,
    NotConfigured,
}

impl ScrydexCountUsageObservation<'_> {
    fn payload(&self) -> Result<Box<RawValue>, QuoteRefused> {
        let row = to_raw_value(&json!({
            "remainingCredits": self.remaining_credits,
            "totalCredits": self.total_credits,
            "observedAt": self.observed_at,
            "attemptState": self.attempt,
            "billingPeriod": self.billing_period,
        }))
        .map_err(|_| QuoteRefused)?;
        if self
            .billing_period
            .is_none_or(|raw| raw.get() == "null" || billing_period(raw).is_some())
            && usage_snapshot(&row).is_some()
        {
            return Ok(row);
        }
        // Invalid balances/timestamps/periods cannot preserve old authority.
        // Persist the incumbent's unavailable row, which omits billingPeriod.
        to_raw_value(&json!({
            "remainingCredits": null, "totalCredits": null,
            "observedAt": null, "attemptState": "unavailable",
        }))
        .map_err(|_| QuoteRefused)
    }
}

/// Persist the admitted staging observation before reading the period.
/// Identical retained snapshots do not append and unknown commits are not retried.
pub async fn retain_count_capture_usage_observation<E, T: CountLedgerAdmissionTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    observation: &ScrydexCountUsageObservation<'_>,
) -> Result<(), CountLedgerWriteError<E>> {
    use CountLedgerOperationError::Storage;
    let operation = async {
        if !slot.permits_preparation {
            return Err(QuoteRefused.into());
        }
        let payload = observation.payload()?;
        lock(&mut tx, slot).await?;
        let current = tx
            .read_usage_snapshot(UsageSnapshotQuery(slot.binding()))
            .await
            .map_err(Storage)?;
        let same = current.as_deref().is_some_and(|raw| {
            usage_snapshot(raw).is_some()
                && matches!((count_fingerprint(raw), count_fingerprint(&payload)),
                    (Ok(before), Ok(after)) if before == after)
        });
        if !same {
            append_event(&mut tx, slot, "usage", None, EventKeys::default(), &payload).await?;
        }
        Ok(())
    }
    .await;
    finish(tx, operation).await
}

pub struct CountCaptureBootstrapPeriod<'a> {
    /// The owned journal run UUID excluded from the usage-credit query.
    pub capture_run_id: &'a str,
    /// This gate's run ID is the distinct host dispatch ID in the reserve.
    pub gate: CountPeriodGate<'a>,
    pub observation: &'a ScrydexCountUsageObservation<'a>,
    pub preflight_sent: bool,
}

/// Compare the producer's actual result with the current retained snapshot
/// under the same Count lock. Return even a denied decision for the caller to
/// retain in the owned capture journal; this step authorizes no sends.
pub async fn check_count_capture_bootstrap_period<E, T: CountLedgerAdmissionTransaction<E>>(
    mut tx: T,
    slot: &CountAccountSlot,
    input: CountCaptureBootstrapPeriod<'_>,
) -> Result<CountPeriodDecision, CountLedgerWriteError<E>> {
    let operation = async {
        if !slot.permits_preparation || !valid_uuid(input.capture_run_id) {
            return Err(QuoteRefused.into());
        }
        lock(&mut tx, slot).await?;
        let current = ledger(&mut tx, slot).await?;
        let durable = durable_period_credits(&mut tx, slot, input.capture_run_id, &current).await?;
        let produced = input.observation.payload()?;
        let snapshot = usage_snapshot(&produced)
            .map(|value| value.into_period_snapshot())
            .filter(|value| {
                input.observation.attempt == CountUsageObservationAttempt::Checked
                    && value.allowance.is_some()
                    && value.balance.is_some()
                    && value.observed_at.is_some()
                    && value.period.is_some()
                    && *value == current.period
            })
            .map_or_else(PeriodSnapshot::default, |_| current.period);
        Ok(decide_period(
            snapshot,
            &input.gate,
            durable,
            bootstrap_planned_credits(input.preflight_sent),
            tx.now_unix_ms(),
        ))
    }
    .await;
    finish(tx, operation).await
}

async fn ledger<E>(
    tx: &mut impl CountLedgerAdmissionTransaction<E>,
    slot: &CountAccountSlot,
) -> Result<LockedUsage, CountLedgerOperationError<E>> {
    use CountLedgerOperationError::Storage;
    let payload = tx
        .read_usage_snapshot(UsageSnapshotQuery(slot.binding()))
        .await
        .map_err(Storage)?;
    let at = tx.now_unix_ms();
    let usage = payload.as_deref().and_then(usage_snapshot);
    let since = usage
        .as_ref()
        .and_then(|usage| usage.observed_millis)
        .and_then(|ms| ms.checked_sub(USAGE_LAG_MS));
    let totals = tx
        .read_usage_totals(UsageTotalsQuery(slot.binding(), since))
        .await
        .map_err(Storage)?;
    let recent = tx
        .read_recent_allocations(PreparationAllocationsQuery(
            slot.binding(),
            AllocationScope::Recent(at.checked_sub(ALLOCATION_WINDOW_MS).ok_or(QuoteRefused)?),
        ))
        .await
        .map_err(Storage)?;
    let nil = from_str("null").expect("fixed JSON null");
    let fingerprint = count_fingerprint(usage.as_ref().map_or(nil, |usage| usage.raw))
        .map_err(|_| QuoteRefused)?;
    let net = signed_headroom(usage.as_ref(), totals.as_ref(), &recent, at);
    Ok(LockedUsage {
        at,
        fingerprint,
        net,
        unreflected_since: since,
        period: usage.map_or_else(PeriodSnapshot::default, |usage| {
            usage.into_period_snapshot()
        }),
    })
}

pub async fn read_count_write_authority<E>(
    mut tx: impl CountLedgerAdmissionTransaction<E>,
    slot: &CountAccountSlot,
) -> Result<ObservedCountAuthority, CountLedgerWriteError<E>> {
    let operation = ledger(&mut tx, slot)
        .await
        .map(|usage| ObservedCountAuthority {
            allowed: usage.net.is_some(),
            headroom: usage.net.map(|value| value.max(0) as u32),
            fingerprint: usage.fingerprint,
        });
    finish(tx, operation).await
}

async fn reserve<E, T: CountLedgerAdmissionTransaction<E>>(
    tx: &mut T,
    slot: &CountAccountSlot,
    quote: &CountOwnedQuote<'_>,
    expected: &ObservedCountAuthority,
    period: Option<&CountPeriodGate<'_>>,
) -> Result<CountWholeReservation, CountLedgerOperationError<E>> {
    if !slot.permits_preparation {
        return Err(QuoteRefused.into());
    }
    lock(tx, slot).await?;
    let payload = load(tx, slot, quote.quote_id).await?;
    let fields = owned(&payload, quote.quote_id, quote.owner)?;
    let executions = tx
        .count_executions(key(slot, quote.quote_id))
        .await
        .map_err(CountLedgerOperationError::Storage)?;
    let current = ledger(tx, slot).await?;
    let planned = number(fields["plannedCredits"])?;
    let cap = number(fields["cap"])?;
    let expires = expiry(&fields)?;
    if !one_of(fields["fingerprint"], &[quote.request_fingerprint])
        || expires < current.at
        || planned == 0
        || cap < planned
        || executions != 0
    {
        return Err(QuoteRefused.into());
    }
    let period_decision = match period {
        Some(period) => Some(admit_period(tx, slot, period, planned).await?),
        None => None,
    };
    let original = raw_fields(fields["authority"])?;
    if !expected.allowed
        || original["allowed"].get() != "true"
        || !one_of(original["fingerprint"], &[&current.fingerprint])
        || current.fingerprint != expected.fingerprint
        || current.net.is_none_or(|net| net < i128::from(planned))
    {
        return Err(QuoteRefused.into());
    }
    let payload = to_raw_value(&json!({
        "schemaVersion": "catalog-count-quote-allocation/v1", "admission": "whole-quote",
        "plannedCredits": planned, "quoteFingerprint": fields["fingerprint"],
        "authorityFingerprint": original["fingerprint"], "expiresAt": fields["expiresAt"],
    }))
    .map_err(|_| QuoteRefused)?;
    let execution_id = append_event(
        tx,
        slot,
        "allocated",
        Some(quote.quote_id),
        EventKeys::default(),
        &payload,
    )
    .await?;
    Ok(CountWholeReservation {
        execution_id,
        period_decision,
    })
}

async fn claim<E, T: CountLedgerAdmissionTransaction<E>>(
    tx: &mut T,
    slot: &CountAccountSlot,
    owner: &QuoteOwner,
    target: &CountDebitBinding<'_>,
    mode: CountDebitMode<'_, CountPeriodGate<'_>>,
) -> Result<CountDebitClaim, CountLedgerOperationError<E>> {
    use CountLedgerOperationError::Storage;
    if owner.0 != target.owner_fingerprint
        || !count_query(target.query)
        || count_fingerprint(target.query).ok().as_deref() != Some(target.query_key)
        || (!slot.permits_preparation && matches!(mode, CountDebitMode::WholeQuote { .. }))
    {
        return Err(QuoteRefused.into());
    }
    lock(tx, slot).await?;
    let payload = load(tx, slot, target.quote_id).await?;
    let stored = owned(&payload, target.quote_id, owner)?;
    let held = tx
        .read_allocations(key(slot, target.quote_id))
        .await
        .map_err(Storage)?;
    let allocation = match (&mode, held.as_slice()) {
        (CountDebitMode::Ordinary { .. }, []) => None,
        (CountDebitMode::WholeQuote { execution_id }, [row])
            if row.execution_id == *execution_id
                && valid_uuid(execution_id)
                && row.allocation.quote_id.as_deref() == Some(target.quote_id) =>
        {
            Some(
                valid_allocation(&row.allocation)
                    .filter(|allocation| allocation.active(tx.now_unix_ms()))
                    .ok_or(QuoteRefused)?,
            )
        }
        _ => return Err(QuoteRefused.into()),
    };
    let original = raw_fields(target.quote)?;
    let seal = original
        .get("fingerprint")
        .and_then(|raw| string(raw))
        .ok_or(QuoteRefused)?;
    let approval = CountSealedApproval([slot.binding(), target.quote_id, &seal]);
    if !tx.has_sealed_approval(approval).await.map_err(Storage)?
        || !one_of(stored["fingerprint"], &[&seal])
        || !contains_target(stored["targets"], target)?
        || expiry(&stored)? < tx.now_unix_ms()
    {
        return Err(QuoteRefused.into());
    }
    let latest = || CountClaimLatestKey([slot.binding(), target.query_key]);
    if let Some(row) = tx.read_claim_latest(latest()).await.map_err(Storage)? {
        if row.result.as_deref().is_some_and(|result| {
            complete_evidence(result).is_some()
                && valid_result(result, target.query_key, &row.event_id, tx.now_unix_ms())
        }) {
            return Ok(CountDebitClaim::ReuseOnly);
        }
    }
    if tx
        .read_claim_latest(latest())
        .await
        .map_err(Storage)?
        .as_ref()
        .is_some_and(|row| blocks_claim(row, tx.now_unix_ms()))
    {
        return Err(QuoteRefused.into());
    }
    let current = ledger(tx, slot).await?;
    let query = raw_fields(target.query)?;
    let kind = string(query["kind"]).ok_or(QuoteRefused)?;
    let spend = tx
        .read_claim_spend(CountClaimSpendKey([
            slot.binding(),
            target.quote_id,
            target.scope_record_id,
            &kind,
        ]))
        .await
        .map_err(Storage)?
        .ok_or(QuoteRefused)?;
    let original_authority = raw_fields(stored["authority"])?;
    let cap = number(stored["cap"])?;
    if current.fingerprint != target.expected_authority_fingerprint
        || !one_of(original_authority["fingerprint"], &[&current.fingerprint])
        || spend.aggregate >= u64::from(cap)
        || spend.per_scope >= 2
        || spend.per_kind >= 1
        || current.net.is_none_or(|net| match allocation {
            Some(held) => net < 0 || spend.aggregate >= held.planned,
            None => net < 1,
        })
    {
        return Err(QuoteRefused.into());
    }
    if let CountDebitMode::Ordinary {
        period: Some(period),
    } = mode
    {
        admit_period(tx, slot, period, 1).await?;
    }
    let payload =
        to_raw_value(&json!({"query":target.query,"credits":1})).map_err(|_| QuoteRefused)?;
    let debit_id = append_event(
        tx,
        slot,
        "debit",
        Some(target.quote_id),
        EventKeys {
            query_key: Some(target.query_key),
            scope_id: Some(target.scope_record_id),
            count_kind: Some(&kind),
            ..EventKeys::default()
        },
        &payload,
    )
    .await?;
    Ok(CountDebitClaim::Committed { debit_id })
}

async fn admit_period<E, T: CountLedgerAdmissionTransaction<E>>(
    tx: &mut T,
    slot: &CountAccountSlot,
    period: &CountPeriodGate<'_>,
    planned: u32,
) -> Result<Box<RawValue>, CountLedgerOperationError<E>> {
    // Read again at the gate, after the surrounding transaction's own checks.
    let current = ledger(tx, slot).await?;
    let durable = durable_period_credits(tx, slot, period.run_id, &current).await?;
    let decision = decide_period(
        current.period,
        period,
        durable,
        u64::from(planned),
        tx.now_unix_ms(),
    );
    if !decision.admitted {
        return Err(CountLedgerOperationError::PeriodCap(Box::new(decision)));
    }
    to_raw_value(&decision).map_err(|_| QuoteRefused.into())
}

async fn durable_period_credits<E, T: CountLedgerAdmissionTransaction<E>>(
    tx: &mut T,
    slot: &CountAccountSlot,
    run_id: &str,
    current: &LockedUsage,
) -> Result<Option<u64>, CountLedgerOperationError<E>> {
    let captured = tx
        .read_period_credits(CountPeriodCreditsKey {
            run_id,
            unreflected_since: current.unreflected_since,
            slot: slot.binding(),
            period_start: current
                .period
                .period
                .as_ref()
                .map(|period| period.starts_at.as_str()),
        })
        .await
        .map_err(CountLedgerOperationError::Storage)?;
    Ok((|| {
        let captured = captured?;
        if captured.credits > SAFE_INTEGER || captured.uncertain > SAFE_INTEGER {
            return None;
        }
        // net is the balance minus all durable counts already considered by the
        // headroom ledger. It can be negative and must not be clamped here.
        let headroom_commitments = i128::from(current.period.balance?).checked_sub(current.net?)?;
        u64::try_from(headroom_commitments)
            .ok()?
            .checked_add(captured.credits)?
            .checked_add(captured.uncertain)
    })())
}

fn raw_fields(raw: &RawValue) -> Result<Fields<'_>, QuoteRefused> {
    from_str(raw.get()).map_err(|_| QuoteRefused)
}

fn owned<'a>(
    payload: &'a Option<Box<RawValue>>,
    id: &str,
    owner: &QuoteOwner,
) -> Result<Fields<'a>, QuoteRefused> {
    raw_fields(verify_owned_quote(payload.as_deref(), id, owner)?)
}

fn number(value: &RawValue) -> Result<u32, QuoteRefused> {
    let parsed: f64 = value.get().parse().map_err(|_| QuoteRefused)?;
    ((0.0..=10_000.0).contains(&parsed) && parsed.fract() == 0.0)
        .then_some(parsed as u32)
        .ok_or(QuoteRefused)
}

fn expiry(quote: &Fields<'_>) -> Result<i64, QuoteRefused> {
    string(quote["expiresAt"])
        .and_then(|expires| instant_millis(&expires))
        .ok_or(QuoteRefused)
}

fn contains_target(raw: &RawValue, target: &CountDebitBinding<'_>) -> Result<bool, QuoteRefused> {
    let candidates: Vec<&RawValue> = from_str(raw.get()).map_err(|_| QuoteRefused)?;
    for candidate in candidates {
        let row = raw_fields(candidate)?;
        if one_of(row["scopeRecordId"], &[target.scope_record_id])
            && count_fingerprint(row["query"]).ok().as_deref() == Some(target.query_key)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn blocks_claim(row: &CountClaimLatestDebit, now: i64) -> bool {
    let Some(result) = row.result.as_deref() else {
        return true;
    };
    let definitive = complete_evidence(result).is_some()
        || raw_fields(result).is_ok_and(|fields| {
            shape(&fields, &["outcome", "evidence"], &[])
                && one_of(fields["outcome"], &["failed"])
                && fields["evidence"].get() == "null"
        });
    !definitive
        || instant_millis(&row.recorded_at)
            .is_none_or(|at| now.saturating_sub(at) <= COUNT_FRESH_MS)
}
